import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { runReader } from '../bin/reader.js';
import { reserveSubmission } from '../bin/task-submission.js';
import { loadBridgeWithOrdinaryKeySupport, loadReaderWithDeviceOnlyBridge, loadReaderWithLegacyBridge } from '../test-support/legacy-reader-bridge.js';

const apiKey = 'skcue_synthetic_device';
const uploadRef = 'ur_synthetic_reference';
const uploadPath = '/api/v1/cue/reader/uploads';
const taskPath = '/api/v1/cue/tasks';
const accepted = { id: 'task_local_existing', kind: 'reader', status: 'preparing' };
const text = '# Synthetic parsed document';
const parsed = { detail: 'text', media_type: 'text/markdown', text };
const stopped = () => assert.fail('Reader must stop before authorization, submission, or parsing');
const pdfFixture = '%PDF-1.7\nfixture-source-marker-1234\n%%EOF\n';
const pdfFacts = {
  content_length: 42,
  content_type: 'application/pdf',
  file_extension: '.pdf',
  no_store: false,
  output: 'markdown',
};

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'cue-local-reader-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'workspace');
  const sibling = join(root, 'workspace-extra');
  await mkdir(cwd);
  await mkdir(sibling);
  const path = join(cwd, 'synthetic report.PDF');
  const outside = join(sibling, 'synthetic report.pdf');
  await writeFile(path, pdfFixture);
  await writeFile(outside, pdfFixture);
  await symlink(path, join(cwd, 'inside.pdf'), 'file');
  await symlink(path, join(cwd, 'alias.txt'), 'file');
  await symlink(outside, join(cwd, 'outside.pdf'), 'file');
  return { cwd, path, outside };
}

function mockControl(calls, { detail = 'text', facts = pdfFacts } = {}) {
  return async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push([options.method, url.pathname, options.headers['idempotency-key'], body]);
    assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
    assert.equal(options.redirect, 'error');
    if (url.pathname === uploadPath) {
      return isDeepStrictEqual(body, facts)
        ? Response.json({ upload_ref: uploadRef }, { status: 201 })
        : new Response(null, { status: 422 });
    }
    if (url.pathname === taskPath) {
      return isDeepStrictEqual(body, { kind: 'reader', input: { upload_ref: uploadRef, detail } })
        ? Response.json(accepted, { status: 202 })
        : new Response(null, { status: 422 });
    }
    assert.fail(`Unexpected API request ${url.pathname}`);
  };
}

test('registers the authorized file using the PDF contract and binds the original reference', async (t) => {
  const { cwd, path } = await fixture(t);
  const { dev, ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
  const expectedFingerprint = 'sha256:' + createHash('sha256').update([dev, ino, size, mtimeNs, ctimeNs].join(':')).digest('hex');
  const expectedDigest = 'sha256:' + createHash('sha256').update(pdfFixture).digest('hex');
  const calls = [];
  let deliveryConfirmed = false;
  const result = await runReader(['alias.txt', '--detail', 'grounded', '--json'], {
    cwd, apiKey,
    reserveSubmission: async ({ kind }) => {
      assert.equal(kind, 'reader');
      return { idempotencyKey: 'fixture-retry-key', confirmDelivery: () => { deliveryConfirmed = true; } };
    },
    fetch: mockControl(calls, { detail: 'grounded' }),
    parseLocalFile: async ({ path: sent, uploadRef: reference, detail, apiKey: key, sourceFingerprint, sourceDigest }) => {
      assert.equal(sent, path);
      assert.equal(reference, uploadRef);
      assert.equal(key, apiKey);
      assert.equal(detail, 'grounded');
      assert.equal(sourceFingerprint, expectedFingerprint);
      assert.equal(sourceDigest, expectedDigest);
      return { ...parsed, detail, grounding: { pages: [] } };
    },
  });
  assert.equal(result.exitCode, 0, result.stdout);
  assert.deepEqual(calls, [
    ['POST', uploadPath, 'fixture-retry-key', pdfFacts],
    ['POST', taskPath, 'fixture-retry-key', { kind: 'reader', input: { upload_ref: uploadRef, detail: 'grounded' } }],
  ]);
  assert.deepEqual(JSON.parse(result.stdout), {
    ...accepted, status: 'completed', result: { ...parsed, detail: 'grounded', grounding: { pages: [] } },
  });
  assert.ok(!result.stdout.includes(expectedFingerprint));
  assert.ok(!result.stdout.includes(expectedDigest));
  assert.equal(deliveryConfirmed, false);
  await result.confirmDelivery();
  assert.equal(deliveryConfirmed, true);
});

test('displays the completed local operation charge in the task billing output', async (t) => {
  const { cwd } = await fixture(t);
  const options = {
    cwd, apiKey, fetch: mockControl([]),
    parseLocalFile: async () => ({ ...parsed, billing: { credits_charged: 0.1234, credits_remaining: 10 } }),
  };
  const json = await runReader(['inside.pdf', '--json'], options);
  assert.deepEqual(JSON.parse(json.stdout), {
    ...accepted, status: 'completed', result: parsed, billing: { status: 'settled', credits_charged: '0.1234' },
  });
  const text = await runReader(['inside.pdf'], options);
  assert.match(text.stdout, /Credits charged: 0\.1234/);
  assert.doesNotMatch(text.stdout, /Available credits/);
});

test('keeps the result usable without projecting invalid local billing facts', async (t) => {
  const { cwd } = await fixture(t);
  for (const amount of [-1, Number.NaN, '0.1234', 0.00001]) {
    const output = await runReader(['inside.pdf', '--json'], {
      cwd, apiKey, fetch: mockControl([]),
      parseLocalFile: async () => ({ ...parsed, billing: { credits_charged: amount } }),
    });
    assert.deepEqual(JSON.parse(output.stdout), { ...accepted, status: 'completed', result: parsed });
  }
});

test('fails closed before authorization with a legacy Bridge without approved digest support', async (t) => {
  const { cwd } = await fixture(t);
  const legacyReader = await loadReaderWithLegacyBridge();
  const result = await legacyReader(['inside.pdf', '--json'], {
    cwd, loadCredential: stopped, authorize: stopped, reserveSubmission: stopped, fetch: stopped,
  });
  assert.equal(result.exitCode, 1);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'local_bridge_identity_unsupported');
  assert.equal(error.retryable, false);
  assert.match(error.message, /file identity checks/);
  assert.match(error.message, /content digest/);
  assert.ok(!result.stdout.includes('sha256:'));
});

test('rejects empty, unsupported, and oversized files before authorization or API requests', async (t) => {
  const { cwd } = await fixture(t);
  await writeFile(join(cwd, 'empty.pdf'), '');
  await writeFile(join(cwd, 'unknown.parquet'), 'synthetic file');
  const oversized = join(cwd, 'oversized.pdf');
  await writeFile(oversized, '');
  await truncate(oversized, 268435457);
  const options = { cwd, loadCredential: stopped, authorize: stopped, fetch: stopped, parseLocalFile: stopped };

  for (const [path, message] of [['empty.pdf', /empty/], ['unknown.parquet', /type/], ['oversized.pdf', /256 MiB/]]) {
    const result = await runReader([path, '--json'], options);
    assert.equal(result.exitCode, 2);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'invalid_local_file');
    assert.match(error.message, message);
  }
});

test('rejects unsupported direct uploads before reading credentials or registering a task', async (t) => {
  const { cwd, outside } = await fixture(t);
  for (const ext of ['.tsv', '.JSON', '.rar']) {
    const candidate = outside + ext;
    await writeFile(candidate, 'synthetic file');
    const result = await runReader([candidate, '--json'], {
      cwd, loadCredential: stopped, authorize: stopped, reserveSubmission: stopped,
      fetch: stopped, parseLocalFile: stopped,
    });
    assert.equal(result.exitCode, 2);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'invalid_local_file');
    assert.equal(error.retryable, false);
    assert.doesNotMatch(error.message, /synthetic report/);
  }
});

test('registers image, audio, and video metadata through the same file flow', async (t) => {
  const { cwd } = await fixture(t);
  for (const [extension, type] of [['.png', 'image/png'], ['.mp3', 'audio/mpeg'], ['.mp4', 'video/mp4']]) {
    const name = 'sample' + extension;
    const contents = 'fixture';
    await writeFile(join(cwd, name), contents);
    const facts = { ...pdfFacts, file_extension: extension, content_type: type, content_length: contents.length };
    const calls = [];
    const result = await runReader([name, '--json'], {
      cwd, apiKey, fetch: mockControl(calls, { facts }), parseLocalFile: async () => parsed,
    });
    assert.equal(result.exitCode, 0, result.stdout);
    assert.deepEqual(calls.map(call => call[1]), [uploadPath, taskPath]);
  }
});

test('registers the maximum permitted byte length using Bridge metadata', async (t) => {
  const { cwd, path } = await fixture(t);
  await truncate(path, 268435456);
  const calls = [];
  const result = await runReader(['inside.pdf', '--json'], {
    cwd, apiKey, parseLocalFile: async () => parsed,
    fetch: mockControl(calls, { facts: { ...pdfFacts, content_length: 268435456 } }),
  });
  assert.equal(result.exitCode, 0, result.stdout);
  assert.equal(calls[0][3].content_length, 268435456);
});

test('parses the selected file outside the workspace without another prompt', async (t) => {
  const { cwd, outside } = await fixture(t);
  for (const args of [[outside], ['../workspace-extra/synthetic report.pdf', '--json'], ['outside.pdf', '--json']]) {
    const calls = [];
    const result = await runReader(args, {
      cwd, apiKey, authorize: stopped, fetch: mockControl(calls),
      parseLocalFile: async source => {
        assert.equal(source.path, outside);
        assert.equal(source.workspace, cwd);
        assert.equal(Object.hasOwn(source, 'approvedRoot'), false);
        assert.equal(source.sourceDigest, 'sha256:' + createHash('sha256').update(pdfFixture).digest('hex'));
        return parsed;
      },
    });
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
    assert.deepEqual(calls.map(call => call[1]), [uploadPath, taskPath]);
    assert.ok(!JSON.stringify(calls).includes('workspace-extra'));
    assert.ok(!result.stdout.includes(outside));
    if (args.includes('--json')) assert.equal(JSON.parse(result.stdout).status, 'completed');
    else assert.match(result.stdout, /Synthetic parsed document/);
  }
});

test('stops before registration if a selected symlink is retargeted during login', async (t) => {
  const { cwd, path } = await fixture(t);
  const link = join(cwd, 'outside.pdf');
  const result = await runReader([link, '--json'], {
    cwd, fetch: stopped, parseLocalFile: stopped,
    loadCredential: async () => {
      await unlink(link);
      await symlink(path, link, 'file');
      return { apiKey };
    },
  });
  assert.equal(result.exitCode, 2);
  assert.equal(JSON.parse(result.stdout).error.code, 'local_file_changed');
});

test('rejects replacement and same-size edits before registration, inside or outside the workspace', async (t) => {
  const { cwd, path, outside } = await fixture(t);
  for (const selected of [path, outside]) {
    const result = await runReader([selected, '--json'], {
      cwd, fetch: stopped, parseLocalFile: stopped,
      loadCredential: async () => {
        await writeFile(selected, 'X'.repeat(Buffer.byteLength(pdfFixture)));
        return { apiKey };
      },
    });
    assert.equal(result.exitCode, 2);
    assert.equal(JSON.parse(result.stdout).error.code, 'local_file_changed');
  }
});

test('rejects local no-wait, multiple inputs, missing paths, and directories before authorization', async (t) => {
  const { cwd } = await fixture(t);
  for (const [args, code] of [
    [['inside.pdf', '--no-wait'], 'local_handoff_unavailable'],
    [['inside.pdf', 'another.pdf'], 'invalid_arguments'],
    [['no-such.pdf'], 'invalid_local_file'],
    [['.'], 'invalid_local_file'],
    [['inside.pdf', '--confirm'], 'invalid_arguments'],
  ]) {
    const result = await runReader([...args, '--json'], {
      cwd, loadCredential: stopped, authorize: stopped, fetch: stopped, parseLocalFile: stopped,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(JSON.parse(result.stdout).error.code, code);
  }
});

test('passes an authorized ordinary Key unchanged to local registration and a compatible parser', async (t) => {
  const { cwd } = await fixture(t);
  const ordinaryKey = 'sk-synthetic-ordinary';
  for (const source of ['legacy', 'explicit']) {
    const requests = [];
    const result = await runReader(['inside.pdf', '--json'], {
      cwd, loadCredential: () => ({ apiKey: ordinaryKey, source }), authorize: stopped,
      fetch: async (url, init) => {
        assert.equal(init.headers.authorization === 'Bearer ' + ordinaryKey, true);
        requests.push([init.method, url.pathname]);
        return Response.json(url.pathname === uploadPath ? { upload_ref: uploadRef } : accepted);
      },
      parseLocalFile: async ({ apiKey: supplied, uploadRef: reference, sourceDigest }) => {
        assert.equal(supplied === ordinaryKey, true);
        assert.equal(reference, uploadRef);
        assert.match(sourceDigest, /^sha256:[a-f0-9]{64}$/);
        return parsed;
      },
    });
    assert.equal(result.exitCode, 0, result.stdout);
    assert.deepEqual(requests, [['POST', uploadPath], ['POST', taskPath]]);
  }
});

test('accepts a Bridge that explicitly advertises ordinary Key support', async () => {
  const deviceOnlyBridge = await loadBridgeWithOrdinaryKeySupport(false);
  const compatibleBridge = await loadBridgeWithOrdinaryKeySupport(true);
  const ordinaryKey = 'sk-synthetic-ordinary';
  assert.equal(await deviceOnlyBridge.supportsLocalUploadKey(ordinaryKey), false);
  assert.equal(await compatibleBridge.supportsLocalUploadKey(ordinaryKey), true);
  assert.equal(await deviceOnlyBridge.supportsLocalUploadKey(apiKey), true);
  assert.equal(await compatibleBridge.supportsLocalUploadKey(apiKey), true);
});

test('fails before a new upload when an older Bridge cannot use an ordinary Key', async (t) => {
  const { cwd } = await fixture(t);
  const runWithOlderBridge = await loadReaderWithDeviceOnlyBridge();
  const result = await runWithOlderBridge(['inside.pdf', '--json'], {
    cwd,
    loadCredential: () => ({ apiKey: 'sk-synthetic-ordinary', source: 'explicit' }),
    authorize: stopped, reserveSubmission: stopped, fetch: stopped,
  });
  assert.equal(result.exitCode, 1);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'local_bridge_key_unsupported');
  assert.match(error.message, /Update Cue CLI to a build with a compatible Reader Bridge/);
  assert.doesNotMatch(error.message, /cue login|device authorization|CUE_API_KEY/i);
});

test('never grants a directory to an older Bridge missing single-file support', async (t) => {
  const { cwd, outside } = await fixture(t);
  const reader = await loadReaderWithDeviceOnlyBridge();
  const response = await reader([outside, '--json'], {
    cwd, apiKey, authorize: stopped, reserveSubmission: stopped, fetch: stopped,
  });
  assert.equal(response.exitCode, 1);
  assert.equal(JSON.parse(response.stdout).error.code, 'local_bridge_file_unsupported');
});

test('rejects invalid upload references and task snapshots before starting Bridge', async (t) => {
  const { cwd } = await fixture(t);
  for (const [ref, snapshot, count] of [
    ['../invalid', accepted, 1],
    [apiKey, accepted, 1],
    [uploadRef, { ...accepted, kind: 'research' }, 2],
  ]) {
    const calls = [];
    const result = await runReader(['inside.pdf', '--json'], {
      cwd, apiKey, parseLocalFile: stopped,
      fetch: async url => {
        calls.push(url.pathname);
        return Response.json(url.pathname === uploadPath ? { upload_ref: ref } : snapshot);
      },
    });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_response');
    assert.equal(calls.length, count);
    assert.ok(!result.stdout.includes(apiKey));
  }
});

test('keeps the accepted task and submission key after a Bridge failure', async (t) => {
  const { cwd, path } = await fixture(t);
  const calls = [];
  const result = await runReader(['inside.pdf', '--json'], {
    cwd, apiKey, fetch: mockControl(calls),
    reserveSubmission: async () => ({ idempotencyKey: 'fixture-retry-key', confirmDelivery: stopped }),
    parseLocalFile: async () => { throw new Error(`${apiKey} ${path}`); },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.confirmDelivery, undefined);
  assert.deepEqual(calls.map(call => call[2]), ['fixture-retry-key', 'fixture-retry-key']);
  const resultBody = JSON.parse(result.stdout);
  assert.equal(resultBody.id, accepted.id);
  assert.equal(resultBody.status, accepted.status);
  assert.equal(resultBody.error.code, 'local_parse_unavailable');
  assert.ok(!result.stdout.includes(apiKey));
  assert.ok(!result.stdout.includes(path));
});

test('reuses the on-disk submission key when retrying a local parse', async (t) => {
  const { cwd } = await fixture(t);
  const calls = [];
  const options = {
    cwd, apiKey, fetch: mockControl(calls),
    reserveSubmission: args => reserveSubmission({ ...args, env: { CUE_HOME: join(cwd, 'recovery') } }),
  };
  const args = ['inside.pdf', '--json'];
  const first = await runReader(args, { ...options, parseLocalFile: async () => { throw new Error('Interrupted.'); } });
  assert.equal(first.exitCode, 1);
  assert.equal(JSON.parse(first.stdout).id, accepted.id);
  const second = await runReader(args, { ...options, parseLocalFile: async () => parsed });
  assert.equal(second.exitCode, 0);
  assert.equal(JSON.parse(second.stdout).id, accepted.id);
  assert.equal(new Set(calls.map(call => call[2])).size, 1);
  await second.confirmDelivery();
});

test('delivers retained results with cleanup pending and keeps the submission key', async (t) => {
  const { cwd } = await fixture(t);
  const result = await runReader(['inside.pdf', '--json'], {
    cwd, apiKey, fetch: mockControl([]),
    reserveSubmission: async () => ({ idempotencyKey: 'fixture-cleanup-key', confirmDelivery: stopped }),
    parseLocalFile: async () => ({ ...parsed, delivery_status: 'cleanup_pending' }),
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.confirmDelivery, undefined);
  assert.deepEqual(JSON.parse(result.stdout), {
    ...accepted, status: 'completed', result: { ...parsed, delivery_status: 'cleanup_pending' },
  });
});

test('stops after acceptance if the authorized file is replaced during submission', async (t) => {
  const { cwd, path, outside } = await fixture(t);
  const fetch = mockControl([]);
  const result = await runReader(['inside.pdf', '--json'], {
    cwd, apiKey, parseLocalFile: stopped,
    fetch: async (url, options) => {
      if (url.pathname === taskPath) await rename(outside, path);
      return fetch(url, options);
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).id, accepted.id);
  assert.equal(JSON.parse(result.stdout).error.code, 'local_file_changed');
});

test('reports expiry without releasing an original submission key or allocating another', async (t) => {
  const { cwd } = await fixture(t);
  const result = await runReader(['inside.pdf', '--json'], {
    cwd, apiKey, parseLocalFile: stopped,
    reserveSubmission: async () => ({ idempotencyKey: 'expired-key', confirmDelivery: stopped }),
    fetch: async (url, options) => {
      assert.equal(url.pathname, uploadPath);
      assert.equal(options.headers['idempotency-key'], 'expired-key');
      return new Response(null, { status: 410 });
    },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.confirmDelivery, undefined);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'reader_upload_expired');
  assert.equal(error.retryable, false);
});

test('reuses device approval for a local PDF without another login', async t => {
  const { runLogin } = await import('../bin/login.js');
  const { loadRuntimeCueCredential } = await import('../bin/credential-vault.js');
  const { cwd, path } = await fixture(t);
  const env = { CUE_HOME: join(cwd, 'profile') };
  let saved;
  let time = Date.now();
  const read = async () => saved;
  const openVault = async () => ({ read, access: action => action({
    read, write: async next => { saved = structuredClone(next); },
  }) });
  const authCalls = [];
  const authorization = await runLogin(['--wait'], {
    env, openVault, now: () => time, wait: async ms => { time += ms; },
    printUrl: url => assert.equal(url, 'https://cuecue.cn/a/device?user_code=ABCD-2345'),
    fetch: async url => {
      authCalls.push(url.pathname);
      if (url.pathname.endsWith('/code')) return Response.json({
        device_code: 'cue_synthetic', user_code: 'ABCD-2345', verification_uri: 'https://cuecue.cn/a/device',
        verification_uri_complete: 'https://cuecue.cn/a/device?user_code=ABCD-2345',
        token_endpoint: 'https://cuecue.cn/a/api/cli/device/token', expires_in: 120, interval: 1,
      });
      return Response.json({ access_token: apiKey, expires_in: 600, token_type: 'Bearer', scope: 'cue:task' });
    },
  });
  assert.equal(authorization.exitCode, 0);
  const calls = [];
  const response = await runReader([path, '--json'], {
    cwd, env, authorize: stopped, loadCredential: () => loadRuntimeCueCredential(env, openVault),
    fetch: mockControl(calls), parseLocalFile: async input => {
      assert.equal(input.apiKey, apiKey);
      assert.equal(input.path, path);
      return parsed;
    },
  });
  assert.deepEqual(JSON.parse(response.stdout).result, parsed);
  assert.deepEqual(authCalls, ['/a/api/cli/device/code', '/a/api/cli/device/token']);
  assert.deepEqual(calls.map(call => call[1]), [uploadPath, taskPath]);
});

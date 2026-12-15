import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { runReader } from '../bin/reader.js';
import { reserveSubmission } from '../bin/task-submission.js';
import { loadReaderWithLegacyBridge } from '../test-support/legacy-reader-bridge.js';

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
    confirmLocalFile: stopped,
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

test('rejects replaced files before registration after terminal confirmation or device authorization', async (t) => {
  const { cwd, path, outside } = await fixture(t);
  const blocked = await runReader(['outside.pdf'], {
    cwd, loadCredential: stopped, fetch: stopped, parseLocalFile: stopped,
    confirmLocalFile: async () => {
      await unlink(outside);
      await symlink(path, outside, 'file');
      return true;
    },
  });
  assert.equal(blocked.exitCode, 2);
  assert.match(blocked.stderr, /approved file changed/i);

  const changed = await runReader(['inside.pdf', '--json'], {
    cwd, fetch: stopped, parseLocalFile: stopped,
    loadCredential: async () => { await writeFile(path, 'synthetic replacement'); return { apiKey }; },
  });
  assert.equal(changed.exitCode, 2);
  assert.equal(JSON.parse(changed.stdout).error.code, 'local_file_changed');
});

test('rejects a same-size content edit after approval with no registration or parse', async (t) => {
  const { cwd, outside } = await fixture(t);
  const result = await runReader(['outside.pdf'], {
    cwd, fetch: stopped, parseLocalFile: stopped,
    confirmLocalFile: async file => {
      assert.equal(file, outside);
      return true;
    },
    loadCredential: async () => {
      await writeFile(outside, 'X'.repeat(Buffer.byteLength(pdfFixture)));
      return { apiKey };
    },
  });
  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /approved file changed/i);
});

test('requires terminal confirmation for a symlink into a similarly named sibling directory', async (t) => {
  const { cwd, outside } = await fixture(t);
  const common = { cwd, loadCredential: stopped, authorize: stopped, fetch: stopped, parseLocalFile: stopped };
  const script = await runReader(['outside.pdf', '--json'], { ...common, confirmLocalFile: stopped });
  assert.equal(script.exitCode, 2);
  assert.equal(JSON.parse(script.stdout).error.code, 'local_confirmation_required');
  const denied = await runReader(['outside.pdf'], {
    ...common, confirmLocalFile: async file => { assert.equal(file, outside); return false; },
  });
  assert.equal(denied.exitCode, 2);
  assert.match(denied.stderr, /permission was declined/i);

  let confirmed = false;
  const allowed = await runReader(['outside.pdf'], {
    cwd,
    confirmLocalFile: async file => { assert.equal(file, outside); confirmed = true; return true; },
    loadCredential: async () => { assert.ok(confirmed); return { apiKey }; },
    fetch: mockControl([]),
    parseLocalFile: async ({ path }) => { assert.equal(path, outside); return parsed; },
  });
  assert.equal(allowed.exitCode, 0, allowed.stderr);
  assert.match(allowed.stdout, /task_local_existing/);
  assert.match(allowed.stdout, /Synthetic parsed document/);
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

test('requires a device Key for the local control requests', async (t) => {
  const { cwd } = await fixture(t);
  const options = { cwd, fetch: stopped, parseLocalFile: stopped };
  const invalid = await runReader(['inside.pdf', '--json'], { ...options, apiKey: 'synthetic-legacy-key' });
  assert.equal(invalid.exitCode, 3);
  assert.equal(JSON.parse(invalid.stdout).error.code, 'device_credentials_required');
  const pending = { exitCode: 0, stdout: '{"status":"authorization_pending"}' };
  const needsDevice = await runReader(['inside.pdf', '--json'], {
    ...options,
    loadCredential: async () => ({ apiKey: 'synthetic-legacy-key', source: 'legacy' }),
    authorize: async ({ deviceOnly, json }) => { assert.equal(deviceOnly, true); assert.equal(json, true); return { result: pending }; },
  });
  assert.deepEqual(needsDevice, pending);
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

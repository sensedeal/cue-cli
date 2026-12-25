import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { runReader } from '../bin/reader.js';
import { loadReaderWithLegacyBridge } from '../test-support/legacy-reader-bridge.js';

const owner = 'skcue_synthetic_resume_owner';
const other = 'skcue_synthetic_resume_other';
const source = 'synthetic original source';
const accepted = { id: 'task_reader_resumable', kind: 'reader', status: 'preparing' };
const uploadRef = 'ur_synthetic_resume_ref';
const operation = { operationId: 'op_synthetic_reader_resume', cacheMode: 'default', cacheId: 'a'.repeat(64) };
const result = { detail: 'text', media_type: 'text/markdown', text: '# Recovered result' };
const stopped = () => assert.fail('Unexpected parse, authorization, or Bridge recovery');

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'cue-reader-resume-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const path = join(cwd, 'resume.pdf');
  await writeFile(path, source);
  const env = { CUE_HOME: join(cwd, 'profile') };
  const options = { cwd, env, apiKey: owner, authorize: stopped, waitMs: 0 };
  return { path, env, options };
}

function mockFetch(calls, response = accepted, httpStatus = 200) {
  return async (url, options) => {
    calls.push([options.method, url.pathname, options.headers.authorization]);
    if (options.method === 'GET') return Response.json(response, { status: httpStatus });
    if (url.pathname.endsWith('/reader/uploads')) return Response.json({ upload_ref: uploadRef }, { status: 201 });
    return Response.json(accepted, { status: 202 });
  };
}

function interrupt(options, onSaved = () => {}) {
  return runReader(['./resume.pdf', '--json'], {
    ...options,
    fetch: mockFetch([]),
    parseLocalFile: async ({ onOperation }) => {
      await onOperation(operation);
      await onSaved();
      throw new Error('Synthetic interruption after the operation was received');
    },
  });
}

test('completed local snapshots support status checks and original Bridge delivery without another upload', async t => {
  const { options, path } = await fixture(t);
  await interrupt(options);
  await unlink(path);
  const snapshot = { ...accepted, status: 'completed', result: { availability: 'local' },
    billing: { status: 'settled', credits_charged: '0.0670' } };
  const calls = [];
  const read = (args, resumeLocalOperation = stopped, response = snapshot) =>
    runReader(['--task', accepted.id, ...args], {
      ...options, fetch: mockFetch(calls, response), parseLocalFile: stopped, resumeLocalOperation,
    });
  assert.deepEqual(JSON.parse((await read(['--no-wait', '--json'])).stdout), snapshot);
  assert.match((await read(['--no-wait'])).stdout, /original device/);
  const resumed = await read(['--json'], async binding => {
    assert.equal(binding.operationId, operation.operationId);
    return result;
  });
  assert.deepEqual(JSON.parse(resumed.stdout), { ...snapshot, result });
  const malformed = { ...snapshot, result: { availability: 'local', text: 'unexpected' } };
  assert.equal(JSON.parse((await read(['--json'], stopped, malformed)).stdout).error.code, 'invalid_response');
  assert.equal(calls.length, 4);
  assert.ok(calls.every(([method, url]) => method === 'GET' && url.endsWith('/' + accepted.id)));
});

test('expired cloud receipt still permits retrieval of a saved local result only', async t => {
  const { options, path } = await fixture(t);
  await interrupt(options);
  await unlink(path);
  const expired = { ...accepted, status: 'failed', billing: { status: 'unavailable' },
    error: { code: 'reader_expired', message: 'Cloud receipt expired.', retryable: false } };
  const calls = [];
  const read = (resumeLocalOperation, snapshot = expired, args = [], apiKey = owner) =>
    runReader(['--task', accepted.id, '--json', ...args], {
      ...options, apiKey, fetch: mockFetch(calls, snapshot), parseLocalFile: stopped, resumeLocalOperation,
    });
  const reply = await read(async binding => {
    assert.equal(binding.operationId, operation.operationId);
    return result;
  });
  assert.deepEqual(JSON.parse(reply.stdout), { ...accepted, status: 'completed', billing: expired.billing, result });
  assert.deepEqual(JSON.parse((await read(stopped, expired, ['--no-wait'])).stdout), expired);
  assert.deepEqual(JSON.parse((await read(stopped, expired, [], other)).stdout), expired);
  assert.deepEqual(JSON.parse((await read(async () => { throw new Error('cache missing'); })).stdout), expired);
  const failed = { ...expired, error: { ...expired.error, code: 'reader_failed' } };
  assert.deepEqual(JSON.parse((await read(stopped, failed)).stdout), failed);
  assert.equal(calls.length, 5);
  assert.ok(calls.every(([method]) => method === 'GET'));
});

test('a device without a local binding receives the completion notice only', async t => {
  const { options } = await fixture(t);
  const snapshot = { ...accepted, status: 'completed', result: { availability: 'local' } };
  const calls = [];
  const reply = await runReader(['--task', accepted.id], {
    ...options, fetch: mockFetch(calls, snapshot), parseLocalFile: stopped, resumeLocalOperation: stopped,
  });
  assert.equal(reply.exitCode, 0);
  assert.match(reply.stdout, /original device/);
  assert.equal(calls.length, 1);
});

test('records the operation before continuing the foreground parse and resumes after the source is removed', async (t) => {
  const { path, options, env } = await fixture(t);
  const calls = [];
  const events = [];
  let persisted;
  const interrupted = await interrupt(options, async () => {
    const dir = join(env.CUE_HOME, 'reader-operations');
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const record = join(dir, files[0]);
    if (process.platform !== 'win32') assert.equal((await stat(record)).mode & 0o777, 0o600);
    persisted = await readFile(record, 'utf8');
    assert.match(persisted, new RegExp(operation.operationId));
    assert.match(persisted, new RegExp(uploadRef));
    assert.match(persisted, new RegExp(accepted.id));
    for (const privateValue of [path, source, owner, 'operationToken']) assert.ok(!persisted.includes(privateValue));
  });
  assert.ok(persisted, interrupted.stdout);
  assert.equal(JSON.parse(interrupted.stdout).id, accepted.id);
  await unlink(path);

  const fetch = mockFetch(calls);
  const resume = () => runReader(['--task', accepted.id, '--json'], {
    ...options, parseLocalFile: stopped,
    fetch: async (...args) => { events.push('authorized task query'); return fetch(...args); },
    resumeLocalOperation: async ({ operationId, uploadRef: ref, detail, apiKey, path, sourceFingerprint, sourceDigest }) => {
      events.push('original Bridge operation');
      assert.equal(operationId, operation.operationId);
      assert.equal(ref, uploadRef);
      assert.equal(detail, 'text');
      assert.equal(apiKey, undefined);
      assert.equal(path, undefined);
      assert.equal(sourceFingerprint, undefined);
      assert.equal(sourceDigest, undefined);
      return { ...result, billing: { credits_charged: 0, credits_remaining: 10 } };
    },
  });
  const first = await resume();
  const second = await resume();
  assert.equal(first.exitCode, 0, first.stdout);
  assert.deepEqual(JSON.parse(first.stdout), {
    ...accepted, status: 'completed', result, billing: { status: 'settled', credits_charged: '0.0000' },
  });
  assert.deepEqual(second, first);
  assert.deepEqual(events, ['authorized task query', 'original Bridge operation', 'authorized task query', 'original Bridge operation']);
  assert.deepEqual(calls, Array(2).fill(['GET', '/api/v1/cue/tasks/' + accepted.id, 'Bearer ' + owner]));
});

test('resumes the accepted long operation for an ordinary Key without another submission', async (t) => {
  const { options } = await fixture(t);
  const apiKey = 'sk-synthetic-long-operation';
  const ordinary = { ...options, apiKey };
  const interrupted = await interrupt(ordinary);
  assert.equal(JSON.parse(interrupted.stdout).id, accepted.id);
  const calls = [];
  const output = await runReader(['--task', accepted.id, '--json'], {
    ...ordinary, fetch: mockFetch(calls), parseLocalFile: stopped,
    resumeLocalOperation: async binding => {
      assert.equal(binding.operationId, operation.operationId);
      assert.equal(binding.uploadRef, uploadRef);
      assert.equal(binding.apiKey, undefined);
      return result;
    },
  });
  assert.equal(output.exitCode, 0, output.stdout);
  assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/' + accepted.id, 'Bearer ' + apiKey]]);
});

test('keeps Bridge recovery gated by exact task ownership, original credential, and local profile', async (t) => {
  const { options, env } = await fixture(t);
  let saved = false;
  await interrupt(options, () => { saved = true; });
  assert.equal(saved, true);
  const args = ['--task', accepted.id, '--json'];
  for (const [queryArgs, response, status, patch, expected] of [
    [args, {}, 404, {}, 'task_not_found'],
    [args, {}, 403, {}, 'invalid_credentials'],
    [args, { ...accepted, id: 'task_different' }, 200, {}, 'invalid_response'],
    [args, { ...accepted, kind: 'search' }, 200, {}, 'invalid_response'],
    [args, accepted, 200, { apiKey: other }, accepted],
    [args, accepted, 200, { env: { CUE_HOME: env.CUE_HOME + '-other' } }, accepted],
    [[...args, '--no-wait'], accepted, 200, {}, accepted],
    [args, { ...accepted, status: 'expired' }, 200, {}, { ...accepted, status: 'expired' }],
  ]) {
    const calls = [];
    const output = await runReader(queryArgs, {
      ...options, ...patch, fetch: mockFetch(calls, response, status), parseLocalFile: stopped, resumeLocalOperation: stopped,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'GET');
    const body = JSON.parse(output.stdout);
    if (typeof expected === 'string') assert.equal(body.error.code, expected);
    else assert.deepEqual(body, expected);
  }
});

test('refuses a modified local binding and keeps URL and missing-record queries on the existing path', async (t) => {
  const { options, env } = await fixture(t);
  const calls = [];
  const withoutRecord = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped, resumeLocalOperation: stopped,
  });
  assert.deepEqual(JSON.parse(withoutRecord.stdout), accepted);
  const url = await runReader(['https://example.invalid/article', '--no-wait', '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped, resumeLocalOperation: stopped,
  });
  assert.deepEqual(JSON.parse(url.stdout), accepted);
  let saved = false;
  await interrupt(options, () => { saved = true; });
  assert.equal(saved, true);
  const dir = join(env.CUE_HOME, 'reader-operations');
  const [file] = await readdir(dir);
  const record = join(dir, file);
  const raw = await readFile(record, 'utf8');
  await writeFile(record, raw.replace(operation.operationId, 'op_changed_reader_operation'));
  const modified = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped, resumeLocalOperation: stopped,
  });
  assert.deepEqual(JSON.parse(modified.stdout), accepted);
  assert.deepEqual(calls.map(([method]) => method), ['GET', 'POST', 'GET']);
});

test('keeps an accepted task and reports a restart failure without starting another parse', async (t) => {
  const { options } = await fixture(t);
  let saved = false;
  await interrupt(options, () => { saved = true; });
  assert.equal(saved, true);
  const calls = [];
  const output = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
    resumeLocalOperation: async () => { throw new Error('synthetic Bridge failure'); },
  });
  const body = JSON.parse(output.stdout);
  assert.equal(output.exitCode, 1);
  assert.equal(body.id, accepted.id);
  assert.equal(body.status, 'preparing');
  assert.equal(body.error.code, 'local_resume_unavailable');
  assert.ok(!output.stdout.includes('synthetic Bridge failure'));
  assert.deepEqual(calls.map(([method]) => method), ['GET']);
});

test('a task query with no existing credential does not start device authorization', async () => {
  const output = await runReader(['--task', accepted.id, '--json'], {
    loadCredential: async () => ({ error: { code: 'missing_credentials', message: 'Cue credentials are required.' } }),
    authorize: stopped, fetch: stopped, parseLocalFile: stopped, resumeLocalOperation: stopped,
  });
  assert.equal(output.exitCode, 3);
  assert.equal(JSON.parse(output.stdout).error.code, 'missing_credentials');
});

test('reports the original Bridge operation expiring without suggesting another retry', async (t) => {
  const { options } = await fixture(t);
  let saved = false;
  await interrupt(options, () => { saved = true; });
  assert.equal(saved, true);
  const output = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch([]), parseLocalFile: stopped,
    resumeLocalOperation: async () => { throw Object.assign(new Error('Synthetic expired result'), { code: 'local_operation_expired' }); },
  });
  const body = JSON.parse(output.stdout);
  assert.equal(output.exitCode, 1);
  assert.equal(body.id, accepted.id);
  assert.equal(body.error.code, 'local_operation_expired');
  assert.equal(body.error.retryable, false);
});

async function interruptBeforeResponse(options, onBeforeDispatch = () => {}) {
  return runReader(['./resume.pdf', '--json'], {
    ...options, fetch: mockFetch([]),
    parseLocalFile: async ({ onOperation }) => {
      await onOperation({ ...operation, operationId: null });
      await onBeforeDispatch();
      throw new Error('Synthetic interruption before the first Bridge response');
    },
  });
}

test('persists a pending binding before dispatch and promotes it after the first recovered response', async (t) => {
  const { path, options, env } = await fixture(t);
  let checkpoint;
  const interrupted = await interruptBeforeResponse(options, async () => {
    const directory = join(env.CUE_HOME, 'reader-operations');
    const [file] = await readdir(directory);
    checkpoint = join(directory, file);
    const { binding } = JSON.parse(await readFile(checkpoint, 'utf8'));
    assert.deepEqual(binding, {
      taskId: accepted.id, uploadRef, detail: 'text', ...operation, operationId: null,
    });
  });
  assert.ok(checkpoint, interrupted.stdout);
  assert.match(JSON.parse(interrupted.stdout).error.message, /--task/);
  await unlink(path);
  const calls = [];
  const query = ['--task', accepted.id, '--json'];
  const recovery = { ...options, fetch: mockFetch(calls), parseLocalFile: stopped };
  const first = await runReader(query, {
    ...recovery,
    resumeLocalOperation: async ({ operationId, onDiscoveredOperation, uploadRef: ref, apiKey, path, sourceFingerprint, sourceDigest }) => {
      assert.equal(operationId, null);
      assert.equal(ref, uploadRef);
      assert.equal(apiKey, undefined);
      assert.equal(path, undefined);
      assert.equal(sourceFingerprint, undefined);
      assert.equal(sourceDigest, undefined);
      await onDiscoveredOperation(operation.operationId);
      return result;
    },
  });
  assert.equal(first.exitCode, 0, first.stdout);
  assert.deepEqual(JSON.parse(first.stdout), { ...accepted, status: 'completed', result });
  const retry = await runReader(query, {
    ...recovery,
    resumeLocalOperation: async ({ operationId }) => {
      assert.equal(operationId, operation.operationId);
      return result;
    },
  });
  assert.deepEqual(retry, first);
  assert.deepEqual(calls, Array(2).fill(['GET', '/api/v1/cue/tasks/' + accepted.id, 'Bearer ' + owner]));
  const { binding } = JSON.parse(await readFile(checkpoint, 'utf8'));
  assert.equal(binding.operationId, operation.operationId);
});

test('keeps unconfirmed operations pending and refuses recovery by another credential or an unknown task', async (t) => {
  const { path, options } = await fixture(t);
  await interruptBeforeResponse(options);
  await unlink(path);
  const args = ['--task', accepted.id, '--json'];
  const calls = [];
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pending = await runReader(args, {
      ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
      resumeLocalOperation: async ({ operationId, uploadRef: ref }) => {
        assert.equal(operationId, null);
        assert.equal(ref, uploadRef);
        throw Object.assign(new Error('Bridge found no operation'), { code: 'local_operation_not_confirmed' });
      },
    });
    assert.equal(pending.exitCode, 1);
    const { error, ...snapshot } = JSON.parse(pending.stdout);
    assert.deepEqual(snapshot, accepted);
    assert.equal(error.code, 'local_operation_not_confirmed');
    assert.equal(error.retryable, false);
    assert.match(error.message, /Do not resubmit/);
  }
  const foreign = await runReader(args, {
    ...options, apiKey: other, fetch: mockFetch(calls), resumeLocalOperation: stopped, parseLocalFile: stopped,
  });
  assert.deepEqual(JSON.parse(foreign.stdout), accepted);
  const unknown = { ...accepted, id: 'task_other_synthetic' };
  const missing = await runReader(['--task', unknown.id, '--json'], {
    ...options, fetch: mockFetch(calls, unknown), resumeLocalOperation: stopped, parseLocalFile: stopped,
  });
  assert.deepEqual(JSON.parse(missing.stdout), unknown);
  assert.deepEqual(calls.map(call => call[0]), ['GET', 'GET', 'GET', 'GET']);
});

test('a pending update never downgrades or changes an already confirmed operation', async (t) => {
  const { options, env } = await fixture(t);
  await interruptBeforeResponse(options);
  const args = ['--task', accepted.id, '--json'];
  const resume = updates => runReader(args, {
    ...options, fetch: mockFetch([]), parseLocalFile: stopped,
    resumeLocalOperation: async ({ onDiscoveredOperation }) => {
      for (const value of updates) await onDiscoveredOperation(value);
      return result;
    },
  });
  const conflict = await resume([operation.operationId, 'op_conflicting_original_id']);
  assert.equal(conflict.exitCode, 1);
  await interruptBeforeResponse(options);
  const dir = join(env.CUE_HOME, 'reader-operations');
  const [file] = await readdir(dir);
  const { binding } = JSON.parse(await readFile(join(dir, file), 'utf8'));
  assert.equal(binding.operationId, operation.operationId);
});

test('a legacy Bridge gives actionable version feedback for a pending operation', async (t) => {
  const { options } = await fixture(t);
  await interruptBeforeResponse(options);
  const calls = [];
  const legacyReader = await loadReaderWithLegacyBridge();
  const output = await legacyReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
  });
  assert.equal(output.exitCode, 1);
  const { error, ...snapshot } = JSON.parse(output.stdout);
  assert.deepEqual(snapshot, accepted);
  assert.equal(error.code, 'local_resume_bridge_unsupported');
  assert.equal(error.retryable, true);
  assert.match(error.message, /release/);
  assert.deepEqual(calls.map(call => call[0]), ['GET']);
});

test('announces the accepted local task only once after saving its pending recovery binding', async (t) => {
  const { options, env } = await fixture(t);
  const events = [];
  const directory = join(env.CUE_HOME, 'reader-operations');
  const output = await runReader(['./resume.pdf'], {
    ...options,
    fetch: mockFetch([]),
    onProgress: progress => events.push(progress),
    onLocalReaderAccepted: taskId => {
      const [filename] = readdirSync(directory);
      const { binding } = JSON.parse(readFileSync(join(directory, filename), 'utf8'));
      assert.equal(taskId, accepted.id);
      assert.equal(binding.taskId, taskId);
      assert.equal(binding.uploadRef, uploadRef);
      assert.equal(binding.operationId, null);
      events.push(taskId);
    },
    parseLocalFile: async ({ onOperation }) => {
      await onOperation({ ...operation, operationId: null });
      await onOperation(operation);
      await onOperation(operation);
      return result;
    },
  });
  assert.deepEqual(events, [{ kind: 'reader', status: 'preparing' }, accepted.id]);
  assert.deepEqual(output, {
    exitCode: 0, stdout: 'Reader task ' + accepted.id + ' completed.\n\n' + result.text,
    confirmDelivery: undefined,
  });
});

test('the early accepted notice does not appear on unaccepted or unsaved local tasks', async (t) => {
  const { options } = await fixture(t);
  const notices = [];
  const onLocalReaderAccepted = taskId => notices.push(taskId);
  const failed = { kind: 'reader', id: accepted.id, status: 'failed',
    error: { code: 'fixture_error', message: 'Task failed.', retryable: false } };
  const unavailable = await runReader(['./resume.pdf'], {
    ...options, onLocalReaderAccepted, parseLocalFile: stopped,
    fetch: async url => url.pathname.endsWith('/reader/uploads')
      ? Response.json({ upload_ref: uploadRef }, { status: 201 }) : Response.json(failed),
  });
  assert.deepEqual(unavailable, { exitCode: 1, stderr: failed.error.message, confirmDelivery: undefined });
  const unsaved = await runReader(['./resume.pdf'], {
    ...options, fetch: mockFetch([]), onLocalReaderAccepted,
    parseLocalFile: async ({ onOperation }) => {
      try {
        await onOperation({ ...operation, cacheId: 'invalid' });
      } catch {
        throw Object.assign(new Error('Could not save binding'), { code: 'local_recovery_unavailable' });
      }
      return result;
    },
  });
  assert.equal(unsaved.exitCode, 1);
  assert.match(unsaved.stderr, /recovery record could not be saved/);
  assert.deepEqual(notices, []);
});

test('JSON local Reader output remains exact on success and interruption even with a notice callback', async (t) => {
  const { options } = await fixture(t);
  const output = await runReader(['./resume.pdf', '--json'], {
    ...options, fetch: mockFetch([]), onLocalReaderAccepted: stopped, onProgress: stopped,
    parseLocalFile: async ({ onOperation }) => {
      await onOperation({ ...operation, operationId: null });
      await onOperation(operation);
      return result;
    },
  });
  assert.equal(output.exitCode, 0);
  assert.equal(output.stderr, undefined);
  assert.equal(output.stdout, JSON.stringify({ ...accepted, status: 'completed', result }));

  const interrupted = await interruptBeforeResponse({ ...options, onLocalReaderAccepted: stopped, onProgress: stopped });
  assert.equal(interrupted.exitCode, 1);
  assert.equal(interrupted.stderr, undefined);
  assert.equal(interrupted.stdout, JSON.stringify({ ...accepted, error: {
    code: 'local_parse_unavailable',
    message: 'Reader task ' + accepted.id + ' was accepted. The local Bridge did not deliver a result. Run cue reader --task ' + accepted.id + ' to resume.',
    retryable: true,
  } }));
});

for (const status of ['expired', 'canceled']) {
  test('keeps the original receipt and stops on ' + status + ' during parse and recovery', async t => {
    const { options } = await fixture(t);
    const calls = [];
    const stop = async () => {
      throw Object.assign(new Error('private Bridge message'), {
        code: 'local_operation_' + status, billing: { credits_charged: 0 },
      });
    };
    const local = {
      ...options, fetch: mockFetch(calls),
      parseLocalFile: async ({ onOperation }) => { await onOperation(operation); return stop(); },
      resumeLocalOperation: stop,
    };
    for (const args of [['./resume.pdf'], ['--task', accepted.id]]) {
      const response = await runReader([...args, '--json'], local);
      const body = JSON.parse(response.stdout);
      assert.equal(response.exitCode, 1);
      assert.equal(body.id, accepted.id);
      assert.equal(body.status, status);
      assert.equal(body.error.code, 'local_operation_' + status);
      assert.equal(body.error.retryable, false);
      assert.equal(body.billing.credits_charged, '0.0000');
      assert.doesNotMatch(body.error.message, /private Bridge|retry|resume\.|Repeat the same/);
    }
    assert.deepEqual(calls.map(([method]) => method), ['POST', 'POST', 'GET']);
  });
}

test('a local detail refusal keeps the server state without advising a second upload', async t => {
  const { options } = await fixture(t);
  const calls = [];
  const response = await runReader(['./resume.pdf', '--detail', 'layout', '--json'], {
    ...options, fetch: mockFetch(calls),
    parseLocalFile: async () => { throw Object.assign(new Error('private'), { code: 'local_detail_unavailable' }); },
  });
  const body = JSON.parse(response.stdout);
  assert.equal(response.exitCode, 1);
  assert.equal(body.status, accepted.status);
  assert.equal(body.id, accepted.id);
  assert.equal(body.error.code, 'local_detail_unavailable');
  assert.equal(body.error.retryable, false);
  assert.equal(body.billing, undefined);
  assert.doesNotMatch(body.error.message, /retry|private|Repeat/);
  assert.equal(calls.length, 2);
});

test('late confirmation remains recoverable after an unconfirmed read', async t => {
  const { options } = await fixture(t);
  await interruptBeforeResponse(options);
  const calls = [];
  const read = resumeLocalOperation => runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped, resumeLocalOperation,
  });
  const pending = await read(async () => {
    throw Object.assign(new Error(), { code: 'local_operation_not_confirmed' });
  });
  assert.equal(JSON.parse(pending.stdout).error.retryable, false);
  const recovered = await read(async ({ onDiscoveredOperation }) => {
    await onDiscoveredOperation(operation.operationId);
    return result;
  });
  assert.deepEqual(JSON.parse(recovered.stdout).result, result);
  assert.deepEqual(calls.map(call => call[0]), ['GET', 'GET']);
});

test('a local delivery failure keeps the receipt and points to read-only recovery', async t => {
  const { options } = await fixture(t);
  const billing = { credits_charged: 1.25 };
  const first = await runReader(['./resume.pdf', '--json'], {
    ...options, fetch: mockFetch([]),
    parseLocalFile: async ({ onOperation }) => {
      await onOperation(operation);
      throw Object.assign(new Error(), { code: 'local_bridge_failed', billing });
    },
  });
  const failed = JSON.parse(first.stdout);
  assert.equal(failed.billing.credits_charged, '1.2500');
  assert.ok(failed.error.message.includes('cue reader --task ' + accepted.id));
  const calls = [];
  const retry = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
    resumeLocalOperation: async () => {
      throw Object.assign(new Error(), { code: 'local_bridge_failed', billing });
    },
  });
  const repeated = JSON.parse(retry.stdout);
  assert.equal(repeated.error.code, 'local_bridge_failed');
  assert.equal(repeated.billing.credits_charged, '1.2500');
  assert.ok(repeated.error.message.includes('cue reader --task ' + accepted.id));
  const next = await runReader(['--task', accepted.id, '--json'], {
    ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
    resumeLocalOperation: async ({ operationId }) => {
      assert.equal(operationId, operation.operationId);
      return { ...result, billing };
    },
  });
  assert.deepEqual(JSON.parse(next.stdout).result, result);
  assert.deepEqual(calls.map(call => call[0]), ['GET', 'GET']);
});

test('managed PDF submission and recovery need no disposable locks or local deletes', {
  skip: !process.getBuiltinModule?.('node:sqlite'),
}, async t => {
  const { default: fs } = await import('node:fs');
  const { default: fsp } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { reserveSubmission } = await import('../bin/task-submission.js');
  const { options, path, env } = await fixture(t);
  env.CUE_STATE_STORE = 'sqlite';
  let deletions = 0;
  const blocked = () => { deletions++; throw new Error('Host denied delete'); };
  for (const api of [fs, fsp]) {
    for (const method of ['rmdir', 'unlink', 'rm']) t.mock.method(api, method, blocked);
  }
  syncBuiltinESMExports();
  try {
    const calls = [];
    const delivered = await runReader([path, '--json'], {
      ...options, fetch: mockFetch(calls),
      reserveSubmission: args => reserveSubmission({ ...args, env }),
      parseLocalFile: async ({ onOperation }) => {
        await onOperation({ ...operation, operationId: null });
        await onOperation(operation);
        return result;
      },
    });
    assert.equal(delivered.exitCode, 0, delivered.stdout);
    await delivered.confirmDelivery();
    const resumed = await runReader(['--task', accepted.id, '--json'], {
      ...options, fetch: mockFetch(calls), parseLocalFile: stopped,
      resumeLocalOperation: async binding => {
        assert.equal(binding.operationId, operation.operationId);
        return result;
      },
    });
    assert.equal(resumed.exitCode, 0, resumed.stdout);
    assert.deepEqual(JSON.parse(resumed.stdout).result, result);
    assert.deepEqual(calls.map(([method]) => method), ['POST', 'POST', 'GET']);
    assert.equal(deletions, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

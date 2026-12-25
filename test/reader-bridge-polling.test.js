import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { bridgeEnvironment, deliverOperation, operationStatusReader, requestWithSignal, runBridgeSession, withResumeDirectory } from '../bin/reader-bridge.js';

const operationId = 'op_original_reader';
const processing = { status: 'processing', operation_id: operationId };
const complete = { status: 'completed', operation_id: operationId };
const lockBusy = { status: 'failed', error: { code: 'JOURNAL_LOCK_TIMEOUT', retryable: true } };

test('starts immediately and backs off rapid processing at 1, 2, and at most 4 seconds', async () => {
  const starts = [];
  const readStatus = operationStatusReader(async (tool, args) => {
    // Measure dispatch itself, before any time spent initializing assertions.
    starts.push(performance.now());
    assert.equal(tool, 'get_parse_status');
    assert.deepEqual(args, { operation_id: operationId, wait_ms: 10000 });
    return starts.length < 5 ? processing : complete;
  }, new AbortController().signal);

  const first = readStatus(operationId);
  assert.equal(starts.length, 1);
  assert.equal(await first, processing);
  for (let index = 0; index < 3; index++) assert.equal(await readStatus(operationId), processing);
  assert.equal(await readStatus(operationId), complete);
  const gaps = starts.slice(1).map((start, index) => start - starts[index]);
  for (const [index, interval] of [1000, 2000, 4000, 4000].entries()) {
    assert.ok(gaps[index] >= interval - 10 && gaps[index] < interval + 2000,
      `poll ${index + 2} started after ${gaps[index]} ms`);
  }
});

test('uses time spent in a slow long poll without adding a full interval', async () => {
  let calls = 0;
  const readStatus = operationStatusReader(async () => {
    if (++calls === 1) {
      await delay(1050);
      return processing;
    }
    return complete;
  }, new AbortController().signal);
  assert.equal(await readStatus(operationId), processing);
  const next = readStatus(operationId);
  assert.equal(calls, 2);
  assert.equal(await next, complete);
});

test('keeps a retryable journal lock timeout on its original short wait', async () => {
  const starts = [];
  const readStatus = operationStatusReader(async () => {
    starts.push(performance.now());
    return starts.length === 1 ? lockBusy : complete;
  }, new AbortController().signal);
  assert.equal(await readStatus(operationId), complete);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 240 && starts[1] - starts[0] < 950);
});

test('a completed status returns on the first request without another poll', async () => {
  let calls = 0;
  const readStatus = operationStatusReader(async (tool, args) => {
    calls++;
    assert.equal(tool, 'get_parse_status');
    assert.deepEqual(args, { wait_ms: 10000 });
    return complete;
  }, new AbortController().signal);
  const ready = readStatus(null);
  assert.equal(calls, 1);
  assert.equal(await ready, complete);
  assert.equal(calls, 1);
});

test('aborting a status wait does not start another request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const readStatus = operationStatusReader(async () => {
    calls++;
    return processing;
  }, controller.signal);

  await readStatus(operationId);
  const pending = readStatus(operationId);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(calls, 1);
});

test('completed RPC signals are not retained by the shared deadline and only an active RPC is canceled', async () => {
  const controller = new AbortController();
  const completed = new Set();
  let cancellations = 0;
  for (let index = 0; index < 15; index++) {
    await requestWithSignal(controller.signal, async signal => {
      completed.add(signal);
      // The SDK holds an abort listener after the request settles.
      signal.addEventListener('abort', () => { cancellations++; });
    });
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  }
  assert.equal(completed.size, 15);
  assert.ok(!completed.has(controller.signal));
  const failure = new Error('synthetic RPC failure');
  await assert.rejects(requestWithSignal(controller.signal, () => { throw failure; }), failure);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const reason = new Error('original deadline reached');
  const active = requestWithSignal(controller.signal, signal => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      cancellations++;
      reject(signal.reason);
    }, { once: true });
  }));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort(reason);
  await assert.rejects(active, reason);
  assert.equal(cancellations, 1);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await assert.rejects(requestWithSignal(controller.signal, () => assert.fail('RPC started after deadline')), reason);
});

test('reads a complete Markdown artifact from byte zero even while cleanup is pending', async () => {
  const chunks = ['# 标题\n\n', '<table><tr><td>甲</td></tr></table>'];
  const result = { kind: 'artifact', result_id: 'original', result_bytes: Buffer.byteLength(chunks.join('')),
    preview: '# 标题', next_cursor: 'after-preview' };
  const calls = [];
  const output = await deliverOperation(async (tool, args) => {
    calls.push([tool, args.result_id, args.cursor]);
    return { status: 'completed', result: { result_id: result.result_id, result_bytes: result.result_bytes,
      text: chunks[calls.length - 1], ...(calls.length === 1 ? { next_cursor: 'next' } : {}) } };
  }, assert.fail, { ...complete, status: 'cleanup_pending', result }, operationId, 'text');
  assert.deepEqual(calls, [['read_result', 'original', undefined], ['read_result', 'original', 'next']]);
  assert.equal(output.text, chunks.join(''));
  assert.equal(output.delivery_status, 'cleanup_pending');
});

test('rejects cursor cycles even if the final byte count would match', async () => {
  const result = { kind: 'artifact', result_id: 'original', result_bytes: 4 };
  let i = 0;
  const read = async () => ({ status: 'completed', result: {
    result_id: result.result_id, result_bytes: 4, text: 'x', next_cursor: ['a', 'b', 'a'][i++],
  } });
  await assert.rejects(deliverOperation(read, assert.fail, { ...complete, result }, operationId, 'text'), /cursor/);
  assert.equal(i, 3);
});

test('keeps terminal billing only for the matching operation', async () => {
  const ended = { status: 'expired', operation_id: operationId, billing: { credits_charged: 1.25 } };
  await assert.rejects(deliverOperation(assert.fail, assert.fail, ended, operationId, 'text'),
    { code: 'local_operation_expired', billing: ended.billing });
  await assert.rejects(deliverOperation(assert.fail, assert.fail, ended, 'other', 'text'), /different operation/);
});

test('stops on detail refusal and nonretryable failures without an operation id', async () => {
  for (const [code, expected] of [['UNSUPPORTED_DETAIL', 'local_detail_unavailable'],
    ['DETAIL_CAPABILITIES_UNAVAILABLE', 'local_detail_unavailable'], ['OTHER', 'local_bridge_failed']]) {
    const failed = { status: 'failed', error: { code, retryable: false } };
    await assert.rejects(deliverOperation(assert.fail, assert.fail, failed, operationId, 'layout'), { code: expected });
  }
});

test('a failed artifact read preserves a charge and never delivers preview text', async () => {
  const result = { kind: 'artifact', result_id: 'original', result_bytes: 100, preview: 'partial' };
  const billing = { credits_charged: 1.25 };
  const read = async () => ({ status: 'failed', error: { code: 'RESULT_EXPIRED', retryable: false } });
  await assert.rejects(deliverOperation(read, assert.fail, { ...complete, billing, result }, operationId, 'text'),
    { code: 'local_bridge_failed', billing });
});

test('checks UTF-8 byte offsets and sizes before combining text with grounding', async () => {
  const text = '甲';
  const evidence = { pages: [{ page: 1 }] };
  const result = { kind: 'bundle', detail: 'grounded', result_id: 'original', parts: {
    content: { part: 'content', result_bytes: 3, storage: { kind: 'artifact', next_cursor: 'start' } },
    grounding: { part: 'grounding', storage: { kind: 'inline', value: evidence } },
  } };
  const read = change => async () => ({ status: 'completed', result: {
    result_id: 'original', result_bytes: 3, part: 'content', offset: 0, decoded_bytes: 3, text, ...change,
  } });
  const deliver = change => deliverOperation(read(change), assert.fail, { ...complete, result }, operationId, 'grounded');
  assert.deepEqual(await deliver(), { text, grounding: evidence, detail: 'grounded', media_type: 'text/markdown' });
  for (const change of [{ decoded_bytes: 1 }, { offset: 1 }, { part: 'grounding' }, { result_id: 'other' }]) {
    await assert.rejects(deliver(change), /chunk/);
  }
});

test('Bridge progress and repeated processing replies renew idle time across a long parse', async () => {
  let calls = 0;
  let closed = false;
  const client = {
    async connect() {},
    async close() { closed = true; },
    async callTool({ name }, schema, { signal, onprogress, resetTimeoutOnProgress }) {
      assert.equal(resetTimeoutOnProgress, true);
      if (name === 'parse') {
        for (let i = 1; i <= 6; i++) {
          await delay(50, undefined, { signal });
          onprogress({ progress: i });
        }
      } else {
        assert.equal(name, 'get_parse_status');
        await delay(80, undefined, { signal });
      }
      return { structuredContent: ++calls === 6 ? complete : processing };
    },
  };
  const result = await runBridgeSession(client, {}, 250, false, async call => {
    let state = await call('parse', {});
    while (state.status === 'processing') state = await call('get_parse_status', { operation_id: operationId });
    return state;
  });
  assert.equal(result, complete);
  assert.equal(closed, true);
});

test('a silent Bridge ends the wait without calling cancel_parse or submitting again', async () => {
  const calls = [];
  const client = {
    async connect() {},
    async close() { calls.push('close'); },
    async callTool({ name }, schema, { signal }) {
      calls.push(name);
      await delay(1000, undefined, { signal });
    },
  };
  await assert.rejects(runBridgeSession(client, {}, 30, false,
    call => call('get_parse_status', { operation_id: operationId })), { name: 'AbortError' });
  assert.deepEqual(calls, ['get_parse_status', 'close']);
});

test('uses the Bridge text and bundle size limits before reading an artifact', async () => {
  const MiB = 1024 * 1024;
  const read = async () => { throw new Error('started artifact read'); };
  for (const detail of ['text', 'grounded', 'layout']) {
    const max = (detail === 'text' ? 256 : 64) * MiB;
    const deliver = result_bytes => {
      const result = detail === 'text'
        ? { kind: 'artifact', result_id: 'original', result_bytes }
        : { kind: 'bundle', detail, result_id: 'original', parts: {
            content: { part: 'content', result_bytes, storage: { kind: 'artifact', next_cursor: 'start' } },
          } };
      return deliverOperation(read, assert.fail, { ...complete, result }, operationId, detail);
    };
    await assert.rejects(deliver(max), /started artifact read/);
    await assert.rejects(deliver(max + 1), /Invalid Bridge result reference/);
  }
});

test('preserves explicit Electron Node mode for both parse and resume without copying the parent environment', () => {
  const parent = { ELECTRON_RUN_AS_NODE: '1', EXTRA_SETTING: 'parent-only' };
  for (const env of [
    { OMNI_CACHE_DIR: 'cache', CUE_LOCAL_SOURCE_PATH: 'sample.pdf', CUE_API_KEY: 'fixture' },
    { OMNI_CACHE_DIR: 'cache' },
  ]) {
    const expected = { ...env };
    assert.deepEqual(bridgeEnvironment(env, parent), { ...expected, ELECTRON_RUN_AS_NODE: '1' });
    assert.deepEqual(env, expected);
    for (const value of [undefined, '', '0']) {
      assert.deepEqual(bridgeEnvironment(env, { ...parent, ELECTRON_RUN_AS_NODE: value }), expected);
    }
  }
});

test('keeps the receipt if the transport drops during result delivery', async () => {
  const result = { kind: 'artifact', result_id: 'original', result_bytes: 100 };
  const billing = { credits_charged: 1.25 };
  const read = async () => { throw new Error('interrupted'); };
  await assert.rejects(deliverOperation(read, assert.fail, { ...complete, result, billing }, operationId, 'text'),
    { code: 'local_bridge_failed', billing });
  const failure = { operation_id: operationId, status: 'failed', error: { retryable: false }, billing };
  await assert.rejects(deliverOperation(assert.fail, assert.fail, failure, operationId, 'text'),
    { code: 'local_bridge_failed', billing });
});

test('an unconfirmed upload yields without blindly polling or losing the operation', async () => {
  const pending = { ...processing, stage: 'upload_unconfirmed' };
  await assert.rejects(deliverOperation(assert.fail, assert.fail, pending, operationId, 'layout'),
    { code: 'local_upload_unconfirmed' });
  const ready = { ...complete, result: { kind: 'inline', text: 'ok' } };
  const recovered = await deliverOperation(assert.fail, async () => ready, { ...processing, stage: 'parsing' }, operationId, 'text');
  assert.equal(recovered.text, 'ok');
});

test('resume directory cleanup preserves both results and original Bridge failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'reader-cleanup-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  assert.equal(await withResumeDirectory(root, () => complete), complete);
  assert.deepEqual(await readdir(root), []);
  const denied = () => { throw new Error('host denied deletion'); };
  const original = new Error('original Bridge error');
  for (const remove of [denied, async () => denied()]) {
    assert.equal(await withResumeDirectory(root, async () => complete, remove), complete);
    await assert.rejects(withResumeDirectory(root, async () => { throw original; }, remove),
      error => error === original);
  }
  assert.equal((await readdir(root)).length, 4);
});

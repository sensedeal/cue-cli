import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';

import { operationStatusReader, requestWithSignal } from '../bin/reader-bridge.js';

const operationId = 'op_original_reader';
const processing = { status: 'processing', operation_id: operationId };
const complete = { status: 'completed', operation_id: operationId };
const lockBusy = { status: 'failed', error: { code: 'JOURNAL_LOCK_TIMEOUT', retryable: true } };

test('starts immediately and backs off rapid processing at 1, 2, and at most 4 seconds', async () => {
  const starts = [];
  const readStatus = operationStatusReader(async (tool, args) => {
    assert.equal(tool, 'get_parse_status');
    assert.deepEqual(args, { operation_id: operationId, wait_ms: 10000 });
    starts.push(performance.now());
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

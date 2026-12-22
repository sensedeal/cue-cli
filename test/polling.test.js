import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollTaskSnapshot, requestTaskSnapshot } from '../bin/api.js';
import { runSearch } from '../bin/search.js';

const snapshot = { id: 'task_example', kind: 'search', status: 'running' };
const apiKey = 'synthetic-test-credential';

for (const [status, retryAfter] of [[429, '120'], [503, new Date(Date.now() + 120000).toUTCString()], [429, 'invalid']]) {
  test('Search preserves accepted task when polling is throttled ' + retryAfter, async () => {
    const methods = [];
    const result = await runSearch(['Market close?', '--json'], {
      apiKey, waitMs: retryAfter === 'invalid' ? 1000 : 30000, pollIntervalMs: 1,
      fetch: async (_, { method }) => {
        methods.push(method);
        if (methods.length === 1) return Response.json(snapshot);
        if (methods.length > 2) return new Response(null, { status: 404 });
        return new Response(null, { status, headers: { 'Retry-After': retryAfter } });
      },
    });
    assert.deepEqual(methods, ['POST', 'GET']);
    assert.deepEqual(JSON.parse(result.stdout), snapshot);
  });
}

test('shared polling respects Retry-After beyond the remaining wait budget', async () => {
  let calls = 0;
  const fetch = async () => new Response(null, {
    status: ++calls === 1 ? 429 : 404, headers: { 'Retry-After': '120' },
  });
  const query = options => requestTaskSnapshot(fetch, apiKey, () => true, options);
  const result = await pollTaskSnapshot(query, snapshot, { waitMs: 30000, pollIntervalMs: 1 });
  assert.equal(calls, 1);
  assert.deepEqual(result.snapshot, snapshot);
});

test('throttled Search submission is not automatically resubmitted', async () => {
  let calls = 0;
  const result = await runSearch(['Market close?', '--json'], {
    apiKey, fetch: async () => {
      calls++;
      return new Response(null, { status: 429 });
    },
  });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.stdout).error.retryable, true);
});

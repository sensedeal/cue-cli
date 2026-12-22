import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runQuestion } from '../bin/question.js';
import { runReader } from '../bin/reader.js';
import { runResearch } from '../bin/research.js';
import { runSearch } from '../bin/search.js';

for (const [kind, run] of [['search', runSearch], ['research', runResearch], ['reader', runReader],
  ['search', runQuestion], ['research', runQuestion]]) {
  for (const json of [true, false]) {
    test(`accepted ${run.name}/${kind} keeps its recovery reference after a failed read (json=${json})`, async () => {
      const id = 'task_accepted';
      const accepted = { id, kind, status: 'running', ...(run === runQuestion && { resolved_kind: kind }) };
      const calls = [];
      const args = [kind === 'reader' ? 'https://example.org/file' : 'Annual revenue?'];
      if (json) args.push('--json');
      let deliveries = 0;
      const result = await run(args, {
        reserveSubmission: async () => ({ idempotencyKey: 'original', confirmDelivery: () => { deliveries++; } }),
        apiKey: 'synthetic-credential', pollIntervalMs: 1, waitMs: 1000,
        fetch: async (url, { method }) => {
          calls.push([method, url.pathname]);
          return method === 'POST' ? Response.json(accepted) : new Response(null, { status: 403 });
        },
      });
      assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks'], ['GET', '/api/v1/cue/tasks/' + id]]);
      assert.equal(result.exitCode, 3);
      assert.equal(deliveries, 0);
      await result.confirmDelivery();
      assert.equal(deliveries, 1);
      if (json) {
        const reply = JSON.parse(result.stdout);
        assert.equal(reply.error.code, 'invalid_credentials');
        assert.equal(reply.id, id);
        assert.equal(reply.kind, kind);
        assert.equal(reply.resolved_kind, accepted.resolved_kind);
        assert.equal(reply.status, undefined);
      } else {
        assert.ok(result.stderr.includes('cue ' + kind + ' --task ' + id));
      }
    });
  }
}

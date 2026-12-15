import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runReader } from '../bin/reader.js';
import { runResearch } from '../bin/research.js';
import { runSearch } from '../bin/search.js';

const commands = [
  {
    kind: 'search', run: runSearch, input: 'How many example units?',
    result: { answer: 'Two units.', outcome: 'answered', sources: [] },
  },
  {
    kind: 'research', run: runResearch, input: 'Compare two example observatories.',
    result: {
      report: {
        schema_version: 1, title: 'Example report',
        content: { media_type: 'text/markdown', markdown: 'Example report text.' }, sources: [],
      },
    },
  },
  {
    kind: 'reader', run: runReader, input: 'https://example.org/report',
    result: { text: '# Example document', media_type: 'text/markdown', detail: 'text' },
  },
];

const apiKey = 'sk-synthetic-progress';
const taskId = 'task_progress';

for (const { kind, run, input, result } of commands) {
  test(kind + ' reports each active status once while waiting on the same task', async () => {
    const statuses = ['preparing', 'running', 'running', 'completed'];
    const progress = [];
    const response = await run([input], {
      apiKey,
      pollIntervalMs: 0,
      onProgress: update => progress.push(update),
      fetch: async (url, options) => {
        if (statuses.length === 4) {
          assert.equal(options.method, 'POST');
          assert.equal(url.pathname, '/api/v1/cue/tasks');
        } else if (statuses.length) {
          assert.equal(options.method, 'GET');
          assert.equal(url.pathname, '/api/v1/cue/tasks/' + taskId);
        } else {
          assert.match(url.pathname, /billing$|credits\/balance$/);
          return new Response(null, { status: 503 });
        }
        const status = statuses.shift();
        return Response.json({ id: taskId, kind, status, ...(status === 'completed' ? { result } : {}) });
      },
    });
    assert.equal(response.exitCode, 0);
    assert.deepEqual(statuses, []);
    assert.deepEqual(progress, [{ kind, status: 'preparing' }, { kind, status: 'running' }]);
  });
}

test('task progress callbacks stay quiet in JSON and no-wait modes', async () => {
  for (const args of [['--json'], ['--no-wait']]) {
    const pending = { id: taskId, kind: 'search', status: 'running' };
    const result = await runSearch(['An example question', ...args], {
      apiKey, waitMs: 0,
      onProgress: () => assert.fail('unexpected live progress'),
      fetch: async () => Response.json(pending),
    });
    assert.equal(result.exitCode, 0);
    if (args.includes('--json')) assert.deepEqual(JSON.parse(result.stdout), pending);
  }
});

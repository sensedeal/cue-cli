import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQuestion } from '../bin/question.js';
import { runSearch } from '../bin/search.js';
import { runResearch } from '../bin/research.js';

const query = 'Compare annual earnings for Example Co.';
const id = 'task_document';
const apiKey = 'synthetic-credential';
const sources = [{ id: 's1', type: 'web', title: 'Annual report' }];

for (const [kind, run] of [['search', runSearch], ['research', runResearch]]) {
  const document = {
    schema_version: 1, mode: kind === 'search' ? 'quick_answer' : 'deep_research',
    status: 'PARTIAL_COMPLETED', materials: { summary: 'Earnings', groups: [] },
    citations: { s1: { title: 'Annual report' } }, gaps: ['No prior year'],
  };
  const result = kind === 'search'
    ? { type: 'answer', answer: 'Earnings', outcome: 'partial', sources, document,
      data: [{ entity: 'Example Co.', metric: 'eps', value: 0, source_ids: ['s1'] }] }
    : { type: 'report', report: { schema_version: 1, title: 'Annual', content: 'Earnings', sources }, document };

  for (const submit of [run, runQuestion]) {
    test(submit.name + ' preserves the original ' + kind + ' document across resume', async () => {
      const task = { id, kind, ...(submit === runQuestion && { resolved_kind: kind }) };
      const calls = [];
      const fetch = async (url, request) => {
        calls.push([url.pathname, request.method, request.body && JSON.parse(request.body)]);
        return Response.json(calls.length === 1 ? { ...task, status: 'running' }
          : { ...task, status: 'completed', result });
      };
      const start = await submit([query, '--json', '--no-wait'], { apiKey, fetch });
      assert.equal(JSON.parse(start.stdout).id, id);
      const resumed = await run(['--task', id, '--json', '--no-wait'], { apiKey, fetch });
      assert.deepEqual(JSON.parse(resumed.stdout).result, result);
      assert.deepEqual(calls, [
        ['/api/v1/cue/tasks', 'POST', { ...(run === submit && { kind }), input: { query }, output_format: 'json' }],
        ['/api/v1/cue/tasks/' + id, 'GET', undefined],
      ]);
    });
  }
}

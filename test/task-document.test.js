import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQuestion } from '../bin/question.js';
import { runSearch, isSnapshot } from '../bin/search.js';
import { runResearch, validSnapshot } from '../bin/research.js';

const query = 'Compare annual earnings for Example Co.';
const id = 'task_document';
const apiKey = 'synthetic-credential';
const sources = [{ id: 's1', type: 'web', title: 'Annual report' }];

for (const [kind, run] of [['search', runSearch], ['research', runResearch]]) {
  const document = {
    schema_version: 1, mode: kind === 'search' ? 'quick_answer' : 'deep_research',
    status: 'PARTIAL_COMPLETED', materials: { summary: 'Earnings', groups: [] },
    citations: { s1: { title: 'Annual report' } }, gaps: [{ message: 'No prior year' }], error: null,
  };
  const result = kind === 'search'
    ? { type: 'answer', answer: 'Earnings', outcome: 'partial', sources, document,
      data: [{ entity: 'Example Co.', metric: 'eps', value: 0, source_ids: ['s1'] }] }
    : { type: 'report', report: { schema_version: 1, title: 'Annual', content: 'Earnings', sources }, document };

  test(kind + ' accepts older results but rejects mismatched task documents', () => {
    const validate = kind === 'search' ? isSnapshot : validSnapshot;
    const snapshot = { id, kind, status: 'completed', result };
    const { document: ignored, type, ...legacy } = result;
    assert.ok(validate({ ...snapshot, result: legacy }));
    assert.ok(validate({ ...snapshot, result: { ...legacy, type } }));
    assert.equal(validate({ ...snapshot, status: 'running' }), false);
    assert.equal(validate({ ...snapshot, result: { ...legacy, document } }), false);
    for (const patch of [
      { mode: kind === 'search' ? 'deep_research' : 'quick_answer' },
      { status: 'FAILED' }, { schema_version: 2 }, { materials: null }, { citations: [] },
    ]) {
      assert.equal(validate({ ...snapshot, result: { ...result, document: { ...document, ...patch } } }), false);
    }
  });

  test(kind + ' rejects a malformed document but keeps a validated task reference', async () => {
    for (const taskId of [id, 'bad id']) {
      let calls = 0;
      const fetch = async () => {
        calls++;
        return Response.json({ id: taskId, kind, status: 'completed', result: { ...result, document: null } });
      };
      const response = await run([query, '--json'], { apiKey, fetch });
      assert.equal(calls, 1);
      assert.equal(response.exitCode, 1);
      const message = response.stdout + response.stderr;
      assert.ok(message.includes('invalid_response'));
      assert.equal(message.includes('cue ' + kind + ' --task ' + taskId), taskId === id);
    }
  });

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

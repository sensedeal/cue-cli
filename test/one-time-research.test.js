import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQuestion } from '../bin/question.js';
import { runResearch } from '../bin/research.js';
import { runSearch } from '../bin/search.js';

const queries = [
  '每天早上生成一份投顾早报', '批量调研稳健和科技', '暂停计划「投顾早报」',
  '查看定时计划', '查看计划经济的历史', '查询美的集团最新股票回购计划',
  '每年研发支出占营收多少？', 'List research schedules', 'Every trading day, generate a report',
];

for (const [run, kind] of [[runQuestion, undefined], [runResearch, 'research'], [runSearch, 'search']]) {
  test(run.name + ' forwards the original question as one task without interpreting schedules', async () => {
    for (const query of queries) {
      const calls = [];
      const result = await run([query, '--json', '--no-wait'], {
        apiKey: 'synthetic',
        fetch: async (url, req) => {
          calls.push([req.method, url.pathname, JSON.parse(req.body)]);
          return Response.json({ id: 'task_original', status: 'running', kind: kind ?? 'search',
            ...(!kind && { resolved_kind: 'search' }) });
        },
      });
      const body = { output_format: 'json', input: { query } };
      if (kind) body.kind = kind;
      assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks', body]], query);
      assert.equal(result.exitCode, 0, query);
    }
  });
}

test('unsupported structured actions never authorize or submit a new task', async () => {
  for (const action of ['select_schedule', 'confirm_schedule', 'unknown']) {
    const result = await runResearch(['--json'], { readInput: async () => JSON.stringify({ action }),
      authorize: assert.fail, fetch: assert.fail });
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_interaction');
  }
});

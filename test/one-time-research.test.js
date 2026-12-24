import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQuestion } from '../bin/question.js';
import { runResearch } from '../bin/research.js';

const apiKey = 'synthetic';
const retired = [
  '暂停科技早报计划', '每天发送一份简报', '查看定时计划', '查看搭子「投顾」的计划「投顾早报」', '查看计划「投顾早报」今天的历史',
  '暂停计划「投顾早报」', '恢复计划「投顾早报」', '请帮我暂停科技早报的定时计划',
  '为搭子「投顾」创建定时计划「科技早报」：每个工作日 08:30，研究「科技股有哪些重要变化？」',
  '用投顾早报搭子，每个交易日北京时间 8 点跑早报', '每个工作日北京时间早上8点，用投顾早报搭子跑两份',
  '请每个工作日，跑两份', '每天早上8点生成早报', '每月第一天生成两份报告', '批量调研稳健和科技',
  '帮我在每个 A 股交易日早上八点生成投顾早报', '查一下 投顾早报 定时计划 历史 2026-12-03',
  '暂停「分组投顾早报」计划的客群「稳健型」', '请让搭子「投顾」每个工作日帮我研究科技',
  'List research schedules', 'Pause schedule "Morning"', 'Every trading day, generate a morning report',
  'Run two reports every weekday', 'Schedule a morning report at 08:30 every A-share trading day',
];

for (const run of [runQuestion, runResearch]) {
  test(run.name + ' never converts former plan requests to a paid task', async () => {
    for (const query of retired) {
      const calls = [];
      const result = await run([query, '--json', '--no-wait'], {
        apiKey, reserveSubmission: async () => calls.push('reserve'), fetch: async () => calls.push('request'),
      });
      assert.deepEqual(calls, [], query);
      assert.equal(result.exitCode, 2);
      assert.equal(JSON.parse(result.stdout).error.code, 'schedule_not_supported');
    }
  });
}

test('research about schedules and daily data remains a single ordinary research task', async () => {
  for (const query of ['查看计划经济的历史', '研究 2026 年 A 股交易日历和休市安排', '分析每个交易日的成交量',
    '用投顾早报搭子，每个交易日早上8点生成的早报，面向谁？', '查看政府排期的演变',
    '请调研创建定时计划的方法和对比', 'Show schedule for upcoming Formula 1 races']) {
    const calls = [];
    const result = await runResearch([query, '--no-wait'], { apiKey, fetch: async (url, req) => {
      calls.push([req.method, url.pathname, JSON.parse(req.body)]);
      return Response.json({ id: 'task_example', kind: 'research', status: 'running' });
    } });
    assert.equal(result.exitCode, 0, query);
    assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks', { kind: 'research', input: { query } }]]);
  }
});

test('old schedule responses stop without submitting or authorizing', async () => {
  for (const action of ['select_schedule', 'confirm_schedule']) {
    const result = await runResearch(['--json'], { readInput: async () => JSON.stringify({ action }),
      authorize: assert.fail, fetch: assert.fail });
    assert.equal(JSON.parse(result.stdout).error.code, 'schedule_not_supported');
  }
});

for (const run of [runQuestion, runResearch]) {
  test(run.name + ' accepts financial plans and questions about daily data', async () => {
    for (const query of ['查询美的集团最新股票回购计划', '查看宁德时代股权激励计划',
      '每天发行多少只新基金？', '每年研发支出占营收多少？', '每周发生了哪些股权变动？']) {
      let calls = 0;
      const result = await run([query, '--no-wait'], { apiKey, fetch: async (url, req) => {
        calls++;
        assert.equal(JSON.parse(req.body).input.query, query);
        return Response.json({ id: 'task_original', kind: 'research', resolved_kind: 'research', status: 'running' });
      } });
      assert.equal(calls, 1, query);
      assert.equal(result.exitCode, 0, query);
    }
  });
}

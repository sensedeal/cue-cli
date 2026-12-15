import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const api = '/api/v1/cue';
const research = api + '/tasks';
const plans = api + '/research/schedules';
const preview = {
  id: 'task_fixture', kind: 'research', status: 'needs_confirmation',
  confirmation: { plan_revision: 'research-v1', choices: [{ id: 'direct', label: 'Direct', scope: 'Fixture' }] },
};
const ordinary = '分析投顾早报为什么每个工作日发布及市场反馈';
const transport = String.raw`
import { appendFileSync, readFileSync } from 'node:fs';

const routes = JSON.parse(readFileSync('routes.json', 'utf8'));
let count = 0;
globalThis.fetch = async (url, options) => {
  const path = url.pathname;
  appendFileSync('requests.jsonl', JSON.stringify({
    method: options.method, path, query: Object.fromEntries(url.searchParams), body: options.body && JSON.parse(options.body),
  }) + '\n');
  if (url.origin !== 'https://cuecue.cn' || options.headers.authorization !== 'Bearer skcue_fixture'
      || options.redirect !== 'error') throw new Error('Unexpected transport');
  const route = routes[count++];
  if (!route || route.path !== path || route.method !== options.method) return new Response(null, { status: 404 });
  return route.data === undefined ? new Response(null, { status: route.status })
    : Response.json(route.data, { status: route.status ?? 200 });
};
`;

async function run(args, routes, { apiKey = 'skcue_fixture' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'cue-schedule-intent-'));
  try {
    const preload = join(dir, 'transport.mjs');
    await Promise.all([
      writeFile(preload, transport), writeFile(join(dir, 'routes.json'), JSON.stringify(routes)),
      writeFile(join(dir, 'requests.jsonl'), ''),
    ]);
    const output = await open(join(dir, 'stdout'), 'w');
    const errors = await open(join(dir, 'stderr'), 'w');
    let completion;
    try {
      const child = spawn(process.execPath, ['--import', preload, entrypoint, 'research', ...args], {
        cwd: dir, env: { HOME: dir, CUE_HOME: dir, CUE_API_KEY: apiKey },
        stdio: ['ignore', output.fd, errors.fd], timeout: 5000,
      });
      completion = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (...status) => resolve(status));
      });
    } finally {
      await Promise.all([output.close(), errors.close()]);
    }
    const [code, signal] = await completion;
    assert.equal(signal, null);
    const [stdout, stderr, requests] = await Promise.all(
      ['stdout', 'stderr', 'requests.jsonl'].map(file => readFile(join(dir, file), 'utf8')),
    );
    return { code, stdout, stderr, requests: requests.split('\n').filter(Boolean).map(line => JSON.parse(line)) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const allRequests = [{ path: research, method: 'POST', data: preview }];
const weekdayPlan = '为搭子「投顾早报」创建定时计划「科技早报」：每个工作日 08:30，研究「科技股有哪些重要变化？」';
const tradingDayPrompts = [
  '用投顾早报搭子，每个交易日北京时间 8 点跑早报',
  '每个交易日北京时间 8 点跑投顾早报',
  weekdayPlan.replace('每个工作日', '每个交易日'),
  'Run a morning report every A-share trading day at 08:30',
  '帮我在每个 A 股交易日早上八点生成投顾早报',
  '用投顾早报搭子，每个交易日早上8点生成早报',
  'Every trading day, generate a morning report',
  '每个交易日北京时间 8 点运行投顾早报',
  'Every A-share trading day at 08:30, run a morning report',
  'Schedule a morning report at 08:30 every A-share trading day',
  'Run a morning research report every A-share trading day at 08:30',
  'Schedule a morning market report on every trading day at 08:30',
];
for (const query of tradingDayPrompts) {
  test('trading-day schedule is rejected locally: ' + query, async () => {
    const result = await run([query, '--json'], allRequests);
    assert.deepEqual(result.requests, []);
    assert.equal(result.code, 2);
    assert.equal(result.stderr, '');
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'trading_calendar_unsupported');
    assert.match(error.message, /Monday through Friday, Beijing time/);
    assert.match(error.message, /including weekdays when the exchange is closed/);
    assert.match(error.message, /explicitly.*workdays/i);
  });
}

test('the trading-day schedule error also appears without credentials in terminal text', async () => {
  const args = [tradingDayPrompts[0]];
  const credentials = { apiKey: '' };
  const result = await run(args, [], credentials);
  const json = await run([...args, '--json'], [], credentials);
  assert.deepEqual(result.requests, []);
  assert.deepEqual(json.requests, []);
  assert.equal(result.code, 2);
  assert.equal(json.code, 2);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), JSON.parse(json.stdout).error.message);
});

test('weekday schedule previews keep the original cadence when the question mentions trading days', async () => {
  for (const question of ['科技股有哪些重要变化？', '每个交易日的科技股有哪些重要变化？']) {
    const query = weekdayPlan.replace('科技股有哪些重要变化？', question);
    const body = { buddy: '投顾早报', name: '科技早报', query: question,
      schedule: { type: 'weekly', time: '08:30', dates: ['1', '2', '3', '4', '5'], timezone: 'Asia/Shanghai' } };
    const draft = { ...body, draft_id: 'draft_0123456789abcdef0123456789abcdef', status: 'needs_confirmation',
      plan_revision: 'v1', plan: { choices: [{ id: 'fixture_buddy', label: body.buddy }] } };
    const result = await run([query, '--json'], [{ path: plans, method: 'POST', data: draft }]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.deepEqual(result.requests, [{ path: plans, method: 'POST', query: {}, body }]);
    assert.match(JSON.parse(result.stdout).interaction_id, /^schedule_interaction_/);
  }
});

for (const phrase of [
  '用投顾早报搭子，每个工作日北京时间 8 点跑稳健型早报，关注宏观、利率和政策。',
  '用投顾早报搭子，每个工作日北京时间 8 点跑科技主题早报，关注 AI、半导体和隔夜美股。',
]) {
  test('design sentence requires schedule details without any HTTP: ' + phrase, async () => {
    const result = await run([phrase, '--json'], allRequests);
    assert.deepEqual(result.requests, []);
    assert.equal(result.code, 2);
    assert.equal(result.stderr, '');
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'schedule_input_required');
    const usage = (await run(['--help'], [])).stdout;
    const command = usage.split('\n').find(line => line.includes('创建定时计划')).trim();
    assert.ok(error.message.includes(command), error.message);
  });
}

test('the two-plan design sentence requests separate plans without any HTTP', async () => {
  const phrase = '每个工作日北京时间早上8点，用投顾早报搭子跑两份：稳健型看利率，科技主题看半导体。';
  const result = await run([phrase, '--json'], allRequests);
  assert.deepEqual(result.requests, []);
  assert.equal(result.code, 2);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'schedule_input_required');
  assert.match(error.message, /Create each plan separately/u);
  assert.match(error.message, /cue research ".*" --json/u);
});

test('factual questions about the daily report still request the existing Research preview', async () => {
  for (const query of [
    ordinary,
    '研究 2026 年 A 股交易日历和休市安排',
    '分析上周每个交易日的成交量和沪深市场走势',
    'Research the 2026 A-share trading calendar and market holidays',
    'Generate a report analyzing who receives the morning report every A-share trading day.',
    '用投顾早报搭子，每个交易日北京时间8点跑出来的早报面向谁？',
    '用投顾早报搭子，每个交易日早上8点生成的早报，面向谁？',
    '用投顾早报搭子，每个工作日北京时间8点发布的早报面向谁？',
    '用投顾早报搭子，每个工作日北京时间8点跑出来的早报面向谁？',
    '用投顾早报搭子，每个工作日北京时间8点跑稳健型早报的用户是谁？',
  ]) {
    const result = await run([query, '--json', '--no-wait'], allRequests);
    assert.deepEqual(result.requests, [{ path: research, method: 'POST', query: {}, body: {
      kind: 'research', input: { query },
    } }]);
    assert.equal(result.code, 0);
    const { interaction_id: id, ...snapshot } = JSON.parse(result.stdout);
    assert.match(id, /^interaction_/);
    assert.deepEqual(snapshot, preview);
  }
});

test('schedule history trusts synthetic billing and cannot bypass denied plan reads', async () => {
  const plan = { kind: 'single', schedule_id: 'scheduler_fixture', name: '投顾早报', timezone: 'Asia/Shanghai', revision: 'v1', is_active: true };
  const path = plans + '/' + plan.schedule_id;
  const billing = [{ status: 'pending' }, { status: 'unavailable' }, { status: 'reported', credits_charged: '1.1250' }];
  const history = { items: billing.map((bill, index) => ({
    status: 'completed', scheduled_for: '2026-12-03T00:00:00Z', reports: [{ format: 'link', url: '/c/fixture_' + index }],
    billing: bill,
  })), next_cursor: null };
  const lookup = { method: 'GET', path: plans, data: { items: [plan], next_cursor: null } };
  const query = ['查看计划「投顾早报」的历史 2026-12-03', '--json'];
  const result = await run(query, [
    lookup, { method: 'GET', path, data: plan }, { method: 'GET', path: path + '/runs', data: history },
  ]);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout).items, history.items);
  assert.deepEqual(result.requests.map(request => [request.method, request.path]),
    [['GET', plans], ['GET', path], ['GET', path + '/runs']]);

  const denied = await run(query, [lookup, { method: 'GET', path, status: 403 }]);
  assert.equal(denied.code, 3);
  assert.equal(JSON.parse(denied.stdout).error.code, 'invalid_credentials');
  assert.deepEqual(denied.requests.map(request => request.path), [plans, path]);
});

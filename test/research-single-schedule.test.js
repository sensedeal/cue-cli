import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { scheduleInteraction, scheduleResponse } from '../bin/research-interaction.js';
import { runResearch } from '../bin/research.js';

const api = '/api/v1/cue/';
const plans = api + 'research/schedules';
const key = 'skcue_fixture_single_schedule';
const previewKey = '4de330d7-e975-4104-b041-6ce89999f121';
const draftId = 'draft_0123456789abcdef0123456789abcdef';
const scheduleId = 'scheduler_technology';
const settings = { type: 'weekly', time: '08:30', dates: ['1', '2', '3', '4', '5'], timezone: 'Asia/Shanghai' };
const input = { buddy: '投顾', query: '科技股有哪些重要变化？', name: '科技早报', schedule: settings };
const phrase = '为搭子「投顾」创建定时计划「科技早报」：每个工作日 08:30，研究「科技股有哪些重要变化？」';
const choiceId = 'choice_buddy';
const draft = { draft_id: draftId, status: 'needs_confirmation', plan_revision: 'draft-v1',
  plan: { choices: [{ id: choiceId, label: input.buddy }] }, ...input };
const schedule = { schedule_id: scheduleId, kind: 'single', name: input.name, timezone: settings.timezone, is_active: true, revision: 'new-v1' };
const receipt = { status: 'confirmed', schedule_id: scheduleId };
const confirmPath = plans + '/' + draftId + '/confirm';
const planPath = plans + '/' + scheduleId;

test('schedule approval uses the server deadline and accepts drafts without a deadline', t => {
  const started = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => started);
  const expiry = started + 60 * 60_000;
  const expected = { draftId, revision: draft.plan_revision, name: draft.name, choiceId };
  const approve = preview => JSON.stringify({
    action: 'confirm_schedule', interaction_id: scheduleInteraction(preview, key), choice_id: choiceId,
  });
  const bounded = approve({ ...draft, expires_at: new Date(expiry).toISOString() });

  assert.deepEqual(scheduleResponse(bounded, key, started + 16 * 60_000), expected);
  assert.deepEqual(scheduleResponse(bounded, key, expiry), {});
  assert.deepEqual(scheduleResponse(approve(draft), key, expiry), expected);
  assert.deepEqual(scheduleResponse(approve({ ...draft, expires_at: 'invalid' }), key, started), {});
});

function mock(routes) {
  const requests = [];
  async function fetch(url, options) {
    requests.push({
      method: options.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
      body: options.body && JSON.parse(options.body), idempotency: options.headers['idempotency-key'],
      authorization: options.headers.authorization,
    });
    const route = routes[requests.length - 1];
    if (!route || route[0] !== options.method || route[1] !== url.pathname) return new Response(null, { status: 404 });
    return route[2] === undefined ? new Response(null, { status: route[3] ?? 204 })
      : Response.json(route[2], { status: route[3] ?? 200 });
  }
  return { fetch, requests };
}

async function schedulePick(query = '暂停计划「科技早报」', active = true) {
  const first = { ...schedule, schedule_id: 'other_plan' };
  const second = { ...schedule, is_active: active };
  const lookup = mock([['GET', plans, { items: [first, second], next_cursor: null }]]);
  const result = await runResearch([query, '--json'], {
    apiKey: key, fetch: lookup.fetch, now: () => Date.parse('2026-12-15T16:01:00Z'),
  });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(lookup.requests.map(r => r.method), ['GET']);
  const { error, choices } = JSON.parse(result.stdout);
  assert.equal(error.code, 'schedule_ambiguous');
  assert.deepEqual(choices.map(c => c.schedule_id), [first.schedule_id, second.schedule_id]);
  assert.ok(choices[1].interaction_id);
  assert.notEqual(choices[0].interaction_id, choices[1].interaction_id);
  return { action: 'select_schedule', interaction_id: choices[1].interaction_id };
}

function followPick(pick, transport, apiKey = key) {
  return runResearch(['--json'], {
    apiKey, fetch: transport.fetch, readInput: async () => JSON.stringify(pick),
    reserveSubmission: () => assert.fail('no new research'),
    now: () => Date.parse('2026-12-16T16:01:00Z'),
  });
}

test('an agent can select the second same-name schedule without entering an ID or starting research', async () => {
  for (const [verb, active] of [['暂停', false], ['恢复', true]]) {
    const pick = await schedulePick(verb + '计划「科技早报」', !active);
    const updated = { ...schedule, is_active: active, revision: 'after' };
    const io = mock([['GET', planPath, { ...schedule, is_active: !active }], ['PATCH', planPath, updated]]);
    const result = await followPick(pick, io);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout), updated);
    assert.deepEqual(io.requests.map(r => [r.method, r.path]), [['GET', planPath], ['PATCH', planPath]]);
    assert.deepEqual(io.requests[1].body, { expected_revision: schedule.revision, is_active: active });
  }
});

test('a changed or removed schedule cannot redirect a pending selection to another plan', async () => {
  const pick = await schedulePick();
  for (const row of [{ ...schedule, revision: 'later' }, { ...schedule, name: '已改名' },
    { ...schedule, schedule_id: 'other_plan' }, { ...schedule, kind: 'group' }, undefined]) {
    const io = mock([['GET', planPath, row, 404]]);
    const result = await followPick(pick, io);
    assert.notEqual(result.exitCode, 0);
    assert.deepEqual(io.requests.map(r => [r.method, r.path]), [['GET', planPath]]);
  }
});

test('wrong credentials, tampered selections and mixed confirmations stop before any request', async () => {
  const pick = await schedulePick();
  for (const [input, credential] of [[pick, 'other'], [{ ...pick, interaction_id: pick.interaction_id + 'x' }, key],
    [{ ...pick, action: 'confirm_schedule' }, key], [{ ...pick, schedule_id: 'other_plan' }, key]]) {
    const io = mock([]);
    assert.equal((await followPick(input, io, credential)).exitCode, 2);
    assert.equal(io.requests.length, 0);
  }
});

test('selecting history keeps the original local date across midnight and only reads', async () => {
  const pick = await schedulePick('查看计划「科技早报」今天的历史');
  const io = mock([['GET', planPath, schedule], ['GET', planPath + '/runs', { items: [], next_cursor: null }]]);
  const result = await followPick(pick, io);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(io.requests.map(r => r.method), ['GET', 'GET']);
  assert.deepEqual(io.requests[1].query, { date: '2026-12-16', timezone: 'Asia/Shanghai' });
});

test('a schedule detail selection stays read-only and a write conflict never retries the update', async () => {
  const detail = mock([['GET', planPath, schedule]]);
  assert.equal((await followPick(await schedulePick('查看计划「科技早报」'), detail)).exitCode, 0);
  assert.deepEqual(detail.requests.map(r => r.method), ['GET']);
  const latest = { ...schedule, revision: 'changed' };
  const io = mock([['GET', planPath, schedule], ['PATCH', planPath, {}, 409], ['GET', planPath, latest]]);
  const result = await followPick(await schedulePick(), io);
  assert.equal(JSON.parse(result.stdout).error.code, 'schedule_revision_conflict');
  assert.deepEqual(io.requests.map(r => r.method), ['GET', 'PATCH', 'GET']);
});

async function preview(fetch, args = [phrase, '--json'], extras = {}) {
  return runResearch(args, {
    apiKey: key, fetch,
    reserveSubmission: ({ kind, query }) => {
      assert.equal(kind, 'research-schedule');
      assert.deepEqual(JSON.parse(query), input);
      return { idempotencyKey: previewKey };
    },
    ...extras,
  });
}

test('a natural language schedule uses the independent preview endpoint and no Research task', async () => {
  const { fetch, requests } = mock([['POST', plans, draft]]);
  const result = await preview(fetch);
  assert.equal(result.exitCode, 0);
  const { interaction_id: interactionId, ...output } = JSON.parse(result.stdout);
  assert.match(interactionId, /^schedule_interaction_/);
  assert.deepEqual(output, draft);
  assert.deepEqual(requests.map(({ method, path, body, idempotency }) => [method, path, body, idempotency]),
    [['POST', plans, input, previewKey]]);
});

test('a terminal may approve exactly one preview; declining never confirms', async () => {
  const declined = mock([['POST', plans, draft]]);
  const shown = await preview(declined.fetch, [phrase], { confirmSchedule: () => false });
  assert.equal(shown.exitCode, 0);
  assert.match(shown.stdout, /科技股有哪些重要变化/);
  assert.deepEqual(declined.requests.map(({ path }) => path), [plans]);

  const approved = mock([['POST', plans, draft], ['POST', confirmPath, receipt], ['GET', planPath, schedule]]);
  const result = await preview(approved.fetch, [phrase], { confirmSchedule: value => {
    assert.equal(value.draft_id, draftId);
    assert.equal(value.query, input.query);
    return choiceId;
  } });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /scheduler_technology/);
  assert.deepEqual(approved.requests.map(({ method, path, body }) => [method, path, body]), [
    ['POST', plans, input], ['POST', confirmPath, { choice_id: choiceId, plan_revision: draft.plan_revision }], ['GET', planPath, undefined],
  ]);
});

test('a JSON confirmation reuses the original draft and repeat key after a lost response', async () => {
  const prepared = mock([['POST', plans, draft]]);
  const token = JSON.parse((await preview(prepared.fetch)).stdout).interaction_id;
  for (const device of ['skcue_wrong_fixture', key]) {
    const transport = mock([['POST', confirmPath, undefined, 503], ['POST', confirmPath, receipt], ['GET', planPath, schedule]]);
    const result = await runResearch(['--json'], {
      apiKey: device, fetch: transport.fetch,
      readInput: () => JSON.stringify({ action: 'confirm_schedule', interaction_id: token }),
    });
    if (device !== key) {
      assert.equal(JSON.parse(result.stdout).error.code, 'invalid_schedule_interaction');
      assert.deepEqual(transport.requests, []);
    } else {
      assert.equal(result.exitCode, 0);
      assert.deepEqual(JSON.parse(result.stdout), schedule);
      const [first, repeat, read] = transport.requests;
      assert.deepEqual(first, repeat);
      assert.ok(first.idempotency);
      assert.equal(read.path, planPath);
      assert.equal(transport.requests.length, 3);
    }
  }
});

test('prepare retries the same request key, confirmation conflicts stop and never read another plan', async () => {
  const transport = mock([['POST', plans, undefined, 503], ['POST', plans, draft], ['POST', confirmPath, undefined, 409]]);
  const result = await preview(transport.fetch, [phrase], { confirmSchedule: () => choiceId });
  assert.equal(result.exitCode, 1);
  assert.ok(result.stderr.includes(draftId));
  const [first, repeat, conflict] = transport.requests;
  assert.deepEqual(first, repeat);
  assert.equal(conflict.path, confirmPath);
  assert.equal(transport.requests.length, 3);
});

test('a valid receipt with missing detail leaves the original Scheduler ID for recovery', async () => {
  const prepared = mock([['POST', plans, draft]]);
  const token = JSON.parse((await preview(prepared.fetch)).stdout).interaction_id;
  const after = mock([['POST', confirmPath, receipt], ['GET', planPath, { ...schedule, schedule_id: 'wrong_id' }]]);
  const result = await runResearch(['--json'], {
    apiKey: key, fetch: after.fetch,
    readInput: () => JSON.stringify({ action: 'confirm_schedule', interaction_id: token }),
  });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).schedule_id, scheduleId);
  assert.deepEqual(after.requests.map(({ path }) => path), [confirmPath, planPath]);
});

test('recognized multiple or incomplete schedule instructions never fall back to paid Research', async () => {
  for (const [query, error] of [
    ['每个工作日跑两份', 'multiple_schedules_required'],
    ['请每个工作日跑两份，稳健和科技各一份', 'multiple_schedules_required'],
    ['创建定时计划', 'schedule_input_required'],
    [phrase.replace('科技股有哪些重要变化？', '科技股有哪些重要变化？下一周怎么看？'), 'multiple_schedules_required'],
    [phrase.replace('科技股有哪些重要变化？', '请分别生成稳健与科技各一份'), 'multiple_schedules_required'],
  ]) {
    const { fetch, requests } = mock([]);
    const result = await runResearch([query, '--json'], { apiKey: key, fetch });
    assert.equal(result.exitCode, 2);
    assert.equal(JSON.parse(result.stdout).error.code, error);
    assert.deepEqual(requests, []);
  }
});

test('a Research question about schedules remains on the existing preview endpoint', async () => {
  const query = '研究工作日交易策略与每周定时计划的区别';
  const task = { id: 'task_research', kind: 'research', status: 'needs_confirmation', confirmation: {
    plan_revision: 'research-rev', choices: [{ id: 'direct', label: 'Research', scope: query }],
  } };
  const { fetch, requests } = mock([['POST', api + 'tasks', task]]);
  const result = await runResearch([query, '--json'], { apiKey: key, fetch });
  assert.equal(result.exitCode, 0);
  assert.equal(requests[0].path, api + 'tasks');
  assert.deepEqual(requests[0].body, { kind: 'research', input: { query } });
  assert.match(JSON.parse(result.stdout).interaction_id, /^interaction_/);
});

test('launch list and help expose only independent plans and reject explicit grouped controls', async () => {
  const group = { ...schedule, kind: 'group', schedule_id: 'group_fixture', name: '旧分组' };
  const routes = mock([['GET', plans, { items: [schedule, group], next_cursor: null }]]);
  const result = await runResearch(['查看定时计划', '--json'], { apiKey: key, fetch: routes.fetch });
  assert.deepEqual(JSON.parse(result.stdout).items, [schedule]);
  for (const query of ['暂停计划「旧分组」的客群「稳健」', '创建分组计划', '为搭子「投顾」创建分组计划']) {
    const offline = mock([]);
    const blocked = await runResearch([query, '--json'], { apiKey: key, fetch: offline.fetch });
    assert.equal(blocked.exitCode, 2);
    assert.equal(JSON.parse(blocked.stdout).error.code, 'independent_schedules_only');
    assert.deepEqual(offline.requests, []);
  }
  const help = (await runResearch(['--help'])).stdout;
  assert.match(help, /一个计划一个问题|One question per schedule/);
  assert.doesNotMatch(help, /Schedule item management|客群「/);
});

test('plans on the same buddy read separate histories and only the named plan is paused', async () => {
  const steady = { ...schedule, name: '稳健早报', schedule_id: 'scheduler_steady' };
  const techPaused = { ...schedule, is_active: false, revision: 'new-v2' };
  const listed = value => ({ items: [value], next_cursor: null });
  const steadyPath = plans + '/' + steady.schedule_id;
  const run = value => ({ status: 'completed', scheduled_for: '2026-12-03T00:00:00Z',
    reports: [{ format: 'link', title: value.name, url: '/report/' + value.schedule_id }],
    billing: value === steady ? { status: 'reported', credits_charged: '3.50' } : { status: 'pending' },
  });
  const transport = mock([
    ['GET', plans, listed(schedule)], ['GET', planPath, schedule], ['PATCH', planPath, techPaused],
    ['GET', plans, listed(steady)], ['GET', steadyPath, steady], ['GET', steadyPath + '/runs', listed(run(steady))],
    ['GET', plans, listed(techPaused)], ['GET', planPath, techPaused], ['GET', planPath + '/runs', listed(run(techPaused))],
  ]);
  const options = { apiKey: key, fetch: transport.fetch, now: () => Date.parse('2026-12-02T18:00:00Z') };
  const paused = await runResearch(['暂停搭子「投顾」的计划「科技早报」', '--json'], options);
  assert.deepEqual(JSON.parse(paused.stdout), techPaused);
  const stable = await runResearch(['查看搭子「投顾」的计划「稳健早报」今天的历史'], options);
  const tech = await runResearch(['查看搭子「投顾」的计划「科技早报」今天的历史'], options);
  assert.match(stable.stdout, /\/report\/scheduler_steady/);
  assert.match(stable.stdout, /Credits charged: 3.50/);
  assert.match(tech.stdout, /\/report\/scheduler_technology/);
  assert.match(tech.stdout, /Credits: pending/);
  const writes = transport.requests.filter(({ method }) => method === 'PATCH');
  assert.deepEqual(writes.map(({ path, body }) => [path, body]), [[planPath, { is_active: false, expected_revision: schedule.revision }]]);
  assert.deepEqual(transport.requests.filter(({ path }) => path.endsWith('/runs')).map(({ query }) => query),
    [{ timezone: 'Asia/Shanghai', date: '2026-12-03' }, { timezone: 'Asia/Shanghai', date: '2026-12-03' }]);
  for (const lookup of transport.requests.filter(({ path }) => path === plans)) assert.equal(lookup.query.buddy, '投顾');
});

test('other explicit recurrence and batch wording stays away from ordinary paid Research', async () => {
  for (const query of [
    '帮我安排每个工作日跑两份',
    '每个工作日帮我跑两份',
    '稳健和科技每个工作日各跑一份',
    'Run two reports every weekday',
    '批量调研稳健和科技',
    '批量生成两份报告',
    '每周定期跑两份',
    '每月第一天生成两份报告',
    '请每个工作日，跑两份',
    'Create two recurring research schedules',
    'Every weekday, generate two reports',
  ]) {
    const { fetch, requests } = mock([]);
    const result = await runResearch([query, '--json'], { apiKey: key, fetch });
    assert.equal(result.exitCode, 2, query);
    assert.match(JSON.parse(result.stdout).error.code, /^(?:multiple_schedules_required|independent_schedules_only)$/);
    assert.deepEqual(requests, [], query);
  }
});

test('discussion of how to create a schedule remains an ordinary Research question', async () => {
  const query = '请调研创建定时计划的方法和对比';
  const snapshot = { id: 'task_research', kind: 'research', status: 'running' };
  const { fetch, requests } = mock([['POST', api + 'tasks', snapshot]]);
  const result = await runResearch([query, '--json', '--no-wait'], { apiKey: key, fetch });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), snapshot);
  assert.deepEqual(requests[0].body, { kind: 'research', input: { query } });
});

test('previews, confirms and reads the exact Scheduler ID from the shared T12 example', async () => {
  const shared = JSON.parse(readFileSync(new URL('./fixtures/t12-single-schedule-launch.example.json', import.meta.url), 'utf8'));
  const command = '为搭子「投顾早报」创建定时计划「稳健早报」：每个工作日 08:00，研究「关注宏观、利率和政策」';
  const confirm = shared.base_path + '/' + shared.preview.draft_id + '/confirm';
  const detail = shared.base_path + '/' + shared.confirmed.schedule_id;
  const transport = mock([
    ['POST', shared.base_path, shared.preview, 202], ['POST', confirm, shared.confirmed, 202], ['GET', detail, shared.detail],
  ]);
  const options = { apiKey: key, fetch: transport.fetch };
  const prepared = await runResearch([command, '--json'], options);
  const { interaction_id: interactionId, ...shown } = JSON.parse(prepared.stdout);
  assert.deepEqual(shown, shared.preview);
  const committed = await runResearch(['--json'], {
    ...options, readInput: () => JSON.stringify({ action: 'confirm_schedule', interaction_id: interactionId }),
  });
  assert.equal(committed.exitCode, 0);
  assert.deepEqual(JSON.parse(committed.stdout), shared.detail);
  assert.deepEqual(transport.requests.map(({ method, path, body }) => [method, path, body]), [
    ['POST', shared.base_path, shared.prepare], ['POST', confirm, shared.confirm], ['GET', detail, undefined],
  ]);
});

test('a preview with several buddy matches requires an offered choice', async () => {
  const alternative = { id: 'other_choice', label: '同名搭子' };
  const several = { ...draft, plan: { choices: [...draft.plan.choices, alternative] } };
  const prepared = mock([['POST', plans, several]]);
  const token = JSON.parse((await preview(prepared.fetch)).stdout).interaction_id;
  for (const selection of [undefined, 'unoffered', alternative.id]) {
    const transport = mock([['POST', confirmPath, receipt, 202], ['GET', planPath, schedule]]);
    const outcome = await runResearch(['--json'], {
      apiKey: key, fetch: transport.fetch,
      readInput: () => JSON.stringify({ action: 'confirm_schedule', interaction_id: token, choice_id: selection }),
    });
    if (selection === alternative.id) {
      assert.equal(outcome.exitCode, 0);
      assert.equal(transport.requests[0].body.choice_id, alternative.id);
    } else {
      assert.equal(JSON.parse(outcome.stdout).error.code, 'invalid_schedule_interaction');
      assert.deepEqual(transport.requests, []);
    }
  }
});

test('incomplete but clearly scheduled requests stay in schedule intake', async () => {
  for (const query of [
    '请安排定时调研，工作日早上8点', '帮我每天早上8点研究科技', '请每个工作日安排稳健早报',
    '  请让搭子「投顾」每个工作日帮我研究科技', 'Schedule a daily report',
    'Create a research schedule for market risks', '工作日早上8点帮我研究科技',
  ]) {
    const { fetch, requests } = mock([]);
    const result = await runResearch([query, '--json'], { apiKey: key, fetch });
    assert.equal(JSON.parse(result.stdout).error.code, 'schedule_input_required');
    assert.deepEqual(requests, []);
  }
});

test('terminal --no-wait shows the schedule preview without invoking approval', async () => {
  const transport = mock([['POST', plans, draft, 202]]);
  const result = await preview(transport.fetch, [phrase, '--no-wait'], {
    confirmSchedule() { assert.fail('no-wait must not invoke approval'); },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Schedule preview/);
  assert.equal(transport.requests.length, 1);
});

test('a factual business-day Research question never becomes a plan preview', async () => {
  const query = '工作日研究报告的受众是谁？';
  const snapshot = { id: 'task_audiences', kind: 'research', status: 'running' };
  const { fetch, requests } = mock([['POST', api + 'tasks', snapshot]]);
  const result = await runResearch([query, '--json', '--no-wait'], { apiKey: key, fetch });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(requests[0].body, { kind: 'research', input: { query } });
});

test('a grouped draft ID returned for single creation cannot be confirmed', async () => {
  const groupDraft = { ...draft, draft_id: 'schedule_0123456789abcdef0123456789abcdef' };
  const transport = mock([['POST', plans, groupDraft, 202]]);
  const result = await preview(transport.fetch, [phrase], { confirmSchedule: () => choiceId });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(transport.requests.map(({ path }) => path), [plans]);
});

test('exact named writes ignore same-buddy substring matches and never write a partial match', async () => {
  const longer = { ...schedule, name: input.name + '扩展', schedule_id: 'scheduler_other' };
  const paused = { ...schedule, is_active: false, revision: 'new-v2' };
  for (const items of [[longer, schedule], [longer]]) {
    const { fetch, requests } = mock([
      ['GET', plans, { items, next_cursor: null }],
      ['GET', planPath, schedule], ['PATCH', planPath, paused],
    ]);
    const result = await runResearch(['暂停搭子「投顾」的计划「科技早报」', '--json'], { apiKey: key, fetch });
    if (items.length === 2) {
      assert.equal(result.exitCode, 0);
      assert.deepEqual(requests.map(({ path }) => path), [plans, planPath, planPath]);
    } else {
      assert.equal(result.exitCode, 1);
      assert.deepEqual(requests.map(({ path }) => path), [plans]);
    }
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { runResearch } from '../bin/research.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/t12-schedule-management-v1.json', import.meta.url), 'utf8'));
const [legacy, group] = fixture.list.items;
const base = fixture.base_path;
const legacyPath = base + '/' + legacy.schedule_id;
const groupPath = base + '/' + group.schedule_id;
const key = 'schedule-fixture';
const task = {
  id: fixture.group_runs.items[0].reports[0].task_id,
  kind: 'research',
  status: 'completed',
  result: {
    type: 'report',
    report: {
      schema_version: 1, title: '稳健型早报', content: { media_type: 'text/markdown', markdown: '# Original' }, sources: [],
    },
  },
};

function call(method, path, response, query = {}, body, status = 200) {
  return { method, path, response, query, body, status };
}

function listed(...items) {
  return { items, next_cursor: null };
}

async function invoke(query, routes, options = {}) {
  const requests = [];
  let reserve = 0;
  let reportChoice = 0;
  const result = await runResearch([query, ...(options.text ? [] : ['--json'])], {
    loadCredential: async () => ({ apiKey: key }),
    independentSchedules: false,
    reserveSubmission() { reserve++; },
    choose() { reportChoice++; },
    now: () => Date.parse('2026-12-02T18:00:00Z'),
    ...options,
    fetch: async (url, request) => {
      requests.push({
        method: request.method, path: url.pathname, query: Object.fromEntries(url.searchParams),
        body: request.body && JSON.parse(request.body), key: request.headers.authorization, redirect: request.redirect,
      });
      const route = routes[requests.length - 1];
      if (!route || route.path !== url.pathname || route.method !== request.method) return new Response(null, { status: 500 });
      return route.response === undefined
        ? new Response(null, { status: route.status }) : Response.json(route.response, { status: route.status });
    },
  });
  assert.deepEqual(requests, routes.map(({ method, path, query, body }) =>
    ({ method, path, query, body, key: 'Bearer ' + key, redirect: 'error' })));
  assert.equal(reserve, 0, 'management must not reserve a paid Research submission');
  assert.equal(reportChoice, 0, 'management must not use the Research approval chooser');
  return options.text ? result : { ...result, output: JSON.parse(result.stdout) };
}

test('lists old and grouped schedules through the management facade', async () => {
  const result = await invoke('查看定时计划', [call('GET', base, fixture.list)]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, fixture.list);
});

test('sends schedule name and buddy to the server, then reads the original ID', async () => {
  const result = await invoke('查看搭子「投顾」的计划「早报」', [
    call('GET', base, listed(legacy), { name: '早报', buddy: '投顾' }),
    call('GET', legacyPath, legacy),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, legacy);
});

test('reports an absent schedule inside management without submitting Research', async () => {
  const result = await invoke('暂停计划「不存在」', [call('GET', base, listed(), { name: '不存在' })]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'schedule_not_found');
});

test('checks all matching pages and prompts for same-name schedules without writing in JSON mode', async () => {
  const sameName = { ...group, name: legacy.name };
  const filters = { name: legacy.name };
  const result = await invoke('暂停计划「投顾早报」', [
    call('GET', base, { items: [legacy], next_cursor: 'page_two' }, filters),
    call('GET', base, listed(sameName), { ...filters, cursor: 'page_two' }),
  ], { chooseSchedule: () => assert.fail('JSON must return candidates without prompting') });
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'schedule_ambiguous');
  assert.deepEqual(result.output.choices.map(choice => choice.schedule_id), [legacy.schedule_id, group.schedule_id]);
});

test('terminal selection keeps the picked ID across detail and mutation', async () => {
  const sameName = { ...group, name: legacy.name };
  const paused = { ...sameName, is_active: false, revision: 'group-v2' };
  const result = await invoke('暂停计划「投顾早报」', [
    call('GET', base, listed(legacy, sameName), { name: legacy.name }),
    call('GET', groupPath, sameName),
    call('PATCH', groupPath, paused, {}, fixture.pause_group),
  ], { text: true, chooseSchedule: choices => choices[1].schedule_id });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Paused/);
});

test('keeps a legacy report link and asks for today in the plan time zone', async () => {
  const result = await invoke('查看计划「投顾早报」今天的历史', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', fixture.legacy_runs, { timezone: 'Asia/Shanghai', date: '2026-12-03' }),
  ]);
  assert.equal(result.exitCode, 0);
  assert.equal(result.output.schedule.schedule_id, legacy.schedule_id);
  assert.deepEqual(result.output.items, fixture.legacy_runs.items);
  assert.equal(result.output.items[0].reports[0].url, '/report/conversation_legacy_fixture');
});

test('distinguishes an unverified run from pending credits while preserving history JSON', async () => {
  const original = fixture.legacy_runs.items[0];
  const run = { ...original, status: 'pending_confirmation', billing: { status: 'pending' } };
  const runs = listed(run, original);
  const routes = [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', runs, { timezone: legacy.timezone }),
  ];
  const query = '查看计划「投顾早报」的历史';
  const json = await invoke(query, routes);
  assert.equal(json.exitCode, 0);
  assert.equal(json.stdout, JSON.stringify({ schedule: legacy, ...runs }));

  const terminal = await invoke(query, routes, { text: true });
  assert.equal(terminal.exitCode, 0);
  const [, runLine, reportLine, creditsLine, originalLine] = terminal.stdout.split('\n');
  assert.match(runLine, / · Run status awaiting verification$/);
  assert.equal(reportLine, '投顾早报: /report/conversation_legacy_fixture');
  assert.equal(creditsLine, 'Credits: pending');
  assert.match(originalLine, / · completed$/);
});

test('reads a grouped report through its original validated task snapshot', async () => {
  const result = await invoke('查看计划「分组投顾早报」的历史', [
    call('GET', base, listed(group), { name: group.name }),
    call('GET', groupPath, group),
    call('GET', groupPath + '/runs', fixture.group_runs, { timezone: 'Asia/Shanghai' }),
    call('GET', '/api/v1/cue/tasks/' + task.id, task),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output.items[0].reports[0], { ...fixture.group_runs.items[0].reports[0], task });
});

test('rejects a contradictory unified report type through the existing Research validator', async () => {
  const wrongType = { ...task, result: { ...task.result, type: 'answer' } };
  const result = await invoke('show schedule history for "分组投顾早报"', [
    call('GET', base, listed(group), { name: group.name }),
    call('GET', groupPath, group),
    call('GET', groupPath + '/runs', fixture.group_runs, { timezone: 'Asia/Shanghai' }),
    call('GET', '/api/v1/cue/tasks/' + task.id, wrongType),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'invalid_response');
});

test('pauses and resumes the original resource with only state and current revision', async () => {
  const paused = { ...legacy, is_active: false, revision: 'existing-v2', next_run_at: null };
  const resumed = { ...legacy, revision: 'existing-v3' };
  const lookup = call('GET', base, listed(legacy), { name: legacy.name });
  const pause = await invoke('暂停计划「投顾早报」', [
    lookup,
    call('GET', legacyPath, legacy),
    call('PATCH', legacyPath, paused, {}, fixture.pause_legacy),
  ]);
  assert.equal(pause.exitCode, 0);
  assert.deepEqual(pause.output, paused);
  const resume = await invoke('恢复计划「投顾早报」', [
    lookup,
    call('GET', legacyPath, paused),
    call('PATCH', legacyPath, undefined, {}, fixture.resume_legacy, 204),
    call('GET', legacyPath, resumed),
  ]);
  assert.equal(resume.exitCode, 0);
  assert.deepEqual(resume.output, resumed);
});

test('409 reads authoritative state once and keeps the conflict without another write', async () => {
  const newer = { ...legacy, is_active: false, revision: 'existing-v2' };
  const result = await invoke('pause schedule "投顾早报"', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('PATCH', legacyPath, fixture.conflict, {}, fixture.pause_legacy, 409),
    call('GET', legacyPath, newer),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, fixture.conflict.error.code);
  assert.equal(result.output.error.retryable, false);
  assert.deepEqual(result.output.schedule, newer);
});

test('a Research question mentioning a schedule still follows the existing preview flow', async () => {
  const question = 'Compare how to pause a schedule in two scheduling platforms';
  const preview = {
    id: 'task_baseline', kind: 'research', status: 'needs_confirmation',
    confirmation: { plan_revision: 'v1', choices: [{ id: 'direct', label: 'Direct', scope: question }] },
  };
  const requests = [];
  const result = await runResearch([question, '--json'], {
    apiKey: key,
    fetch: async (url, options) => {
      requests.push([options.method, url.pathname, JSON.parse(options.body)]);
      return Response.json(preview);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).id, preview.id);
  assert.deepEqual(requests, [['POST', '/api/v1/cue/tasks', { kind: 'research', input: { query: question } }]]);
});

test('accepts an explicit date after an unquoted schedule history request', async () => {
  const result = await invoke('查一下 投顾早报 定时计划 历史 2026-12-03', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', listed(), { timezone: 'Asia/Shanghai', date: '2026-12-03' }),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output.items, []);
});

test('the default Chinese list phrase keeps both schedule kinds', async () => {
  const result = await invoke('列出我的所有定时计划', [call('GET', base, fixture.list)]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, fixture.list);
});

test('does not interpret a Chinese Research topic beginning with 计划经济 as management', async () => {
  const question = '查看计划经济的发展历史';
  const requests = [];
  const result = await runResearch([question, '--json'], {
    apiKey: key,
    fetch: async (url, options) => {
      requests.push([options.method, url.pathname]);
      return Response.json(task);
    },
    waitMs: 0,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).id, task.id);
  assert.deepEqual(requests[0], ['POST', '/api/v1/cue/tasks']);
});

test('declining the terminal choice leaves the schedule untouched', async () => {
  const result = await invoke('暂停计划「投顾早报」', [
    call('GET', base, listed(legacy, { ...group, name: legacy.name }), { name: legacy.name }),
  ], { text: true, chooseSchedule() {} });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /Several schedules match/);
});

test('aborts when plan detail identifies a different resource', async () => {
  const result = await invoke('暂停计划「投顾早报」', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, group),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'invalid_response');
});

test('renders a legacy report link in text without reading a task', async () => {
  const result = await invoke('查看计划「投顾早报」的历史', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', fixture.legacy_runs, { timezone: 'Asia/Shanghai' }),
  ], { text: true });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /投顾早报: \/report\/conversation_legacy_fixture/);
  assert.match(result.stdout, /8:00/);
});

test('uses a quoted plan name containing the English buddy delimiter verbatim', async () => {
  const name = 'Review for buddy Alice';
  const schedule = { ...legacy, name };
  const result = await invoke('show schedule "' + name + '"', [
    call('GET', base, listed(schedule), { name }),
    call('GET', legacyPath, schedule),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, schedule);
});

test('separates an English buddy filter from the history date after it', async () => {
  const result = await invoke('show schedule "投顾早报" history for buddy "Alice" on yesterday', [
    call('GET', base, listed(legacy), { name: legacy.name, buddy: 'Alice' }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', listed(), { timezone: 'Asia/Shanghai', date: '2026-12-02' }),
  ]);
  assert.equal(result.exitCode, 0);
});

test('plain text schedule detail includes the next run and grouped status', async () => {
  const result = await invoke('查看计划「分组投顾早报」', [
    call('GET', base, listed(group), { name: group.name }),
    call('GET', groupPath, group),
  ], { text: true });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Next run:.*8:00/);
  assert.match(result.stdout, /科技主题.*Paused/);
});

test('questions about an external schedule or scheduling history still use Research', async () => {
  for (const question of ['show schedule for upcoming Formula 1 races', '查看政府排期的演变']) {
    const requests = [];
    const result = await runResearch([question, '--json', '--no-wait'], {
      apiKey: key,
      fetch: async (url, options) => {
        requests.push([options.method, url.pathname]);
        return Response.json(task);
      },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(requests, [['POST', '/api/v1/cue/tasks']]);
  }
});

test('rejects a history-qualified pause or resume inside schedule management', async () => {
  for (const question of ['暂停计划「投顾早报」的历史', 'resume schedule "投顾早报" history yesterday']) {
    const result = await invoke(question, []);
    assert.equal(result.exitCode, 2);
    assert.equal(result.output.error.code, 'invalid_schedule_intent');
  }
});

test('keeps an original link when another history report task cannot be read', async () => {
  const mixed = { items: [...fixture.legacy_runs.items, ...fixture.group_runs.items], next_cursor: null };
  const result = await invoke('查看计划「投顾早报」的历史', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', mixed, { timezone: 'Asia/Shanghai' }),
    call('GET', '/api/v1/cue/tasks/' + task.id, undefined, {}, undefined, 404),
  ]);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.output.items[0].reports, fixture.legacy_runs.items[0].reports);
  assert.equal(result.output.items[1].reports[0].error.code, 'task_not_found');
  assert.equal(result.output.error.code, 'task_not_found');
});

test('reads the same resource after an uncertain write without replaying it', async () => {
  const paused = { ...legacy, is_active: false, revision: 'existing-v2' };
  const result = await invoke('暂停计划「投顾早报」', [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('PATCH', legacyPath, undefined, {}, fixture.pause_legacy, 503),
    call('GET', legacyPath, paused),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'schedule_update_unconfirmed');
  assert.equal(result.output.error.retryable, false);
  assert.deepEqual(result.output.schedule, paused);
});

test('preserves unavailable reports, usable siblings and missing legacy times in one history', async () => {
  const unavailable = { format: 'unavailable', title: '已过期报告', reason: 'expired' };
  const link = fixture.legacy_runs.items[0].reports[0];
  const unified = fixture.group_runs.items[0].reports[0];
  const runs = listed(
    { status: 'completed', reports: [unavailable, link, unified] },
    { status: 'completed', scheduled_for: null, reports: [] },
    { status: 'completed' },
  );
  const routes = [
    call('GET', base, listed(legacy), { name: legacy.name }),
    call('GET', legacyPath, legacy),
    call('GET', legacyPath + '/runs', runs, { timezone: 'Asia/Shanghai' }),
    call('GET', '/api/v1/cue/tasks/' + task.id, task),
  ];
  const query = '查看计划「投顾早报」的历史';
  const result = await invoke(query, routes);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output.items, [
    { status: 'completed', reports: [unavailable, link, { ...unified, task }] },
    runs.items[1], runs.items[2],
  ]);
  const text = await invoke(query, routes, { text: true });
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /Unknown run time/);
  assert.match(text.stdout, /已过期报告: Report unavailable\./);
  assert.match(text.stdout, /\/report\/conversation_legacy_fixture/);
  assert.match(text.stdout, /# Original/);
});

const groupLookup = call('GET', base, listed(group), { name: group.name });

function withItemState(schedule, ref, isActive, revision) {
  return {
    ...schedule, revision,
    items: schedule.items.map(item => item.ref === ref
      ? { ...item, is_active: isActive, effective_is_active: schedule.is_active && isActive } : item),
  };
}

test('pauses a uniquely named audience item by ref without pausing its group', async () => {
  const paused = withItemState(group, 'steady', false, 'group-v2');
  const result = await invoke('暂停计划「分组投顾早报」的客群「稳健型」', [
    groupLookup, call('GET', groupPath, group),
    call('PATCH', groupPath + '/items/steady', paused, {}, fixture.pause_group),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, paused);
  assert.equal(result.output.is_active, true);
});

test('resumes the selected ref using its own state even while the group is paused', async () => {
  const paused = { ...group, is_active: false };
  const resumed = withItemState(paused, 'tech', true, 'group-v2');
  const result = await invoke('resume schedule "分组投顾早报" item "tech"', [
    groupLookup, call('GET', groupPath, paused),
    call('PATCH', groupPath + '/items/tech', resumed, {}, { is_active: true, expected_revision: paused.revision }),
  ], { text: true });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /科技主题.*Active/);
  assert.match(result.stdout, /分组投顾早报.*Paused/);
});

test('an ambiguous or unknown audience item cannot write the group or an item', async () => {
  const duplicateLabel = { ...group, items: [...group.items, { ...group.items[0], ref: 'steady_other' }] };
  const labelMatchesRef = { ...group, items: [...group.items, { ...group.items[0], ref: 'other', label: 'tech' }] };
  for (const [current, name, code] of [
    [duplicateLabel, '稳健型', 'schedule_item_ambiguous'],
    [labelMatchesRef, 'tech', 'schedule_item_ambiguous'],
    [group, '不存在', 'schedule_item_not_found'],
  ]) {
    const result = await invoke('暂停计划「分组投顾早报」的客群「' + name + '」', [
      groupLookup, call('GET', groupPath, current),
    ]);
    assert.equal(result.exitCode, 1);
    assert.equal(result.output.error.code, code);
  }
});

test('an incomplete audience selector stays inside management without writing', async () => {
  const result = await invoke('暂停计划「分组投顾早报」的客群', []);
  assert.equal(result.exitCode, 2);
  assert.equal(result.output.error.code, 'schedule_item_required');
});

test('uses the group revision for item conflicts and reads back without rewriting', async () => {
  const refreshed = withItemState(group, 'steady', false, 'group-v2');
  const result = await invoke('暂停计划「分组投顾早报」的客群「steady」', [
    groupLookup, call('GET', groupPath, group),
    call('PATCH', groupPath + '/items/steady', fixture.conflict, {}, fixture.pause_group, 409),
    call('GET', groupPath, refreshed),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'schedule_revision_conflict');
  assert.deepEqual(result.output.schedule, refreshed);
});

test('item write with an incomplete receipt uses one GET and confirms the exact ref', async () => {
  const paused = withItemState(group, 'steady', false, 'group-v2');
  const result = await invoke('暂停计划「分组投顾早报」的客群「steady」', [
    groupLookup, call('GET', groupPath, group),
    call('PATCH', groupPath + '/items/steady', { schedule_id: group.schedule_id, ref: 'steady' }, {}, fixture.pause_group),
    call('GET', groupPath, paused),
  ]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.output, paused);
});

test('a wrong parent or item state after an acknowledged write remains unconfirmed', async () => {
  const wrongPlan = { ...legacy, is_active: false, revision: 'legacy-v2' };
  const wrongTarget = withItemState(group, 'tech', false, 'group-v2');
  const result = await invoke('暂停计划「分组投顾早报」的客群「steady」', [
    groupLookup, call('GET', groupPath, group),
    call('PATCH', groupPath + '/items/steady', wrongPlan, {}, fixture.pause_group),
    call('GET', groupPath, wrongTarget),
  ]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.output.error.code, 'schedule_update_unconfirmed');
  assert.deepEqual(result.output.schedule, wrongTarget);
});

test('a matching group ID with the opposite state triggers one read before declaring the result', async () => {
  const stillActive = { ...group, revision: 'group-v2' };
  const paused = { ...group, is_active: false, revision: 'group-v3' };
  for (const [authoritative, exitCode] of [[paused, 0], [stillActive, 1]]) {
    const result = await invoke('暂停计划「分组投顾早报」', [
      groupLookup, call('GET', groupPath, group),
      call('PATCH', groupPath, stillActive, {}, fixture.pause_group),
      call('GET', groupPath, authoritative),
    ]);
    assert.equal(result.exitCode, exitCode);
    if (exitCode) {
      assert.deepEqual(result.output.schedule, stillActive);
      assert.equal(result.output.error.code, 'schedule_update_unconfirmed');
      assert.equal(result.output.error.retryable, false);
    } else {
      assert.deepEqual(result.output, paused);
    }
  }
});

test('documents only launch schedule commands on the offline Research help', async () => {
  const result = await runResearch(['--help'], {
    loadCredential: () => assert.fail('help must not request credentials'),
    fetch: () => assert.fail('help must not access the API'),
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Schedule management examples:/);
  assert.match(result.stdout, /暂停计划「投顾早报」/);
  assert.match(result.stdout, /恢复计划「投顾早报」/);
  assert.doesNotMatch(result.stdout, /客群「/);
});

test('compact and suffixed group phrases keep an explicit audience target', async () => {
  const ref = 'steady.v2 午后';
  const current = { ...group, items: [{ ...group.items[0], ref }, group.items[1]] };
  const paused = withItemState(current, ref, false, 'group-v2');
  for (const query of [
    '暂停分组计划「分组投顾早报」客群「稳健型」',
    '暂停「分组投顾早报」计划的客群「稳健型」',
  ]) {
    const result = await invoke(query, [
      groupLookup, call('GET', groupPath, current),
      call('PATCH', groupPath + '/items/' + encodeURIComponent(ref), paused, {}, fixture.pause_group),
    ]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.output, paused);
  }
});

test('a same-ref collision after a label match and an empty quoted item both fail closed', async () => {
  const duplicateRef = { ...group, items: [...group.items, { ...group.items[0], label: '别名' }] };
  const collision = await invoke('暂停计划「分组投顾早报」的客群「稳健型」', [
    groupLookup, call('GET', groupPath, duplicateRef),
  ]);
  assert.equal(collision.output.error.code, 'schedule_item_ambiguous');
  const empty = await invoke('暂停计划「分组投顾早报」的客群「」', []);
  assert.equal(empty.output.error.code, 'schedule_item_required');
});

test('an undelimited item word remains part of an existing plan name', async () => {
  for (const [phrase, name] of [
    ['pause schedule Marketing audience insights', 'Marketing audience insights'],
    ['暂停计划 市场 客群早报', '市场 客群早报'],
    ['pause schedule audience growth', 'audience growth'],
    ['暂停计划客群分析', '客群分析'],
    ['暂停分组计划', '分组'],
  ]) {
    const schedule = { ...group, name };
    const paused = { ...schedule, is_active: false, revision: 'group-v2' };
    const result = await invoke(phrase, [
      call('GET', base, listed(schedule), { name }),
      call('GET', groupPath, schedule),
      call('PATCH', groupPath, paused, {}, fixture.pause_group),
    ]);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.output, paused);
  }
});

test('new group vocabulary does not absorb ordinary Research questions', async () => {
  for (const query of ['查询分组计划生成策略', 'check group schedule compliance policies', '暂停洛杉矶计划的客群调查']) {
    const requests = [];
    const result = await runResearch([query, '--json', '--no-wait'], {
      apiKey: key,
      fetch: async (url, options) => {
        requests.push([options.method, url.pathname]);
        return Response.json(task);
      },
    });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(requests, [['POST', '/api/v1/cue/tasks']]);
  }
});

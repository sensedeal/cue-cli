import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runQuestion, isQuestion } from '../bin/question.js';
import { runSearch } from '../bin/search.js';
import { runResearch } from '../bin/research.js';

const apiKey = 'synthetic-test-credential';
const query = '宁德时代最近一期营收和同比增速是多少？';
const id = 'task_00000000000000000000000000000001';
const lookup = { id, kind: 'search', resolved_kind: 'search', status: 'running', billing: { status: 'pending' } };
const plan = { id, kind: 'research', resolved_kind: 'research', status: 'needs_confirmation',
  confirmation: { plan_revision: 'rev_1', choices: [{ id: 'start', label: '开始深度调研', scope: '年度业绩' }] } };

test('automatic lookup submits the original question once, omitting kind', async () => {
  const calls = [];
  const result = await runQuestion([query, '--json', '--no-wait'], { apiKey,
    fetch: async (url, request) => {
      calls.push([url.pathname, request.method, JSON.parse(request.body)]);
      return Response.json(lookup, { status: 202 });
    } });
  assert.deepEqual(calls, [['/api/v1/cue/tasks', 'POST', { input: { query } }]]);
  assert.deepEqual(JSON.parse(result.stdout), lookup);
});

test('automatic research JSON returns the plan and never starts paid research', async () => {
  let calls = 0;
  const result = await runQuestion([query, '--json'], { apiKey, choose: () => assert.fail(),
    fetch: async () => { calls++; return Response.json(plan); } });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.stdout).status, 'needs_confirmation');
  assert.ok(JSON.parse(result.stdout).interaction_id);
});

test('terminal confirmation uses only the original plan and task', async () => {
  const calls = [];
  await runQuestion([query], { apiKey, waitMs: 0, choose: async () => 'start',
    fetch: async (url, r) => {
      calls.push([url.pathname, JSON.parse(r.body)]);
      return Response.json(calls.length === 1 ? plan : { ...plan, status: 'running' });
    } });
  assert.deepEqual(calls, [['/api/v1/cue/tasks', { input: { query } }],
    ['/api/v1/cue/tasks/' + id + '/confirm', { choice_id: 'start', plan_revision: 'rev_1' }]]);
});

test('disabled routing never falls back to explicit execution', async () => {
  let calls = 0;
  const result = await runQuestion([query, '--json'], { apiKey, fetch: async () => {
    calls++;
    return Response.json({ error: { code: 'auto_route_disabled' } }, { status: 404 });
  } });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'auto_route_disabled');
});

test('missing or inconsistent route cannot trigger additional requests', async () => {
  for (const resolved_kind of [undefined, 'reader', 'research', null]) {
    let calls = 0;
    const result = await runQuestion([query, '--json'], { apiKey,
      fetch: async () => { calls++; return Response.json({ ...lookup, resolved_kind }); } });
    assert.equal(calls, 1);
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_response');
  }
});

test('reject a route change on follow-up without another POST', async () => {
  const methods = [];
  const result = await runQuestion([query, '--json'], { apiKey, pollIntervalMs: 1,
    fetch: async (_, r) => { methods.push(r.method); return Response.json(methods.length === 1 ? lookup : plan); } });
  assert.deepEqual(methods, ['POST', 'GET']);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_response');
});

test('explicit commands keep kind and accept older responses', async () => {
  for (const [command, snapshot] of [[runResearch, plan], [runSearch, lookup]]) {
    const result = await command([query, '--json', '--no-wait'], { apiKey, fetch: async (_, r) => {
      assert.equal(JSON.parse(r.body).kind, snapshot.kind);
      return Response.json({ ...snapshot, resolved_kind: undefined });
    } });
    assert.equal(JSON.parse(result.stdout).kind, snapshot.kind);
  }
});

test('unknown flags and command typos do not start questions', () => {
  for (const value of ['serach', '--bad', '/path to/file', 'https://example.org/?id=3']) assert.equal(isQuestion(value), false);
});

test('lost first reply reuses the saved key without sharing it with explicit search', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { reserveSubmission } = await import('../bin/task-submission.js');
  const env = { CUE_HOME: await mkdtemp(join(tmpdir(), 'cue-question-')) };
  t.after(() => rm(env.CUE_HOME, { recursive: true, force: true }));
  const keys = [];
  const options = { apiKey, reserveSubmission: args => reserveSubmission({ ...args, env }),
    fetch: async (_, r) => {
      keys.push(r.headers['idempotency-key']);
      if (keys.length === 1) throw new Error('lost reply');
      return Response.json(lookup);
    } };
  const args = [query, '--no-wait', '--json'];
  const lost = await runQuestion(args, options);
  assert.equal(lost.exitCode, 1);
  const recovered = await runQuestion(args, options);
  assert.equal(JSON.parse(recovered.stdout).id, id);
  assert.equal(keys.length, 2);
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  const explicit = await reserveSubmission({ apiKey, query, env });
  assert.notEqual(keys[0], explicit.idempotencyKey);
  await recovered.confirmDelivery();
});

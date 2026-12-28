import assert from 'node:assert/strict';
import { test } from 'node:test';

import { runQuestion } from '../bin/question.js';
import { runResearch, collectAnswers } from '../bin/research.js';

const apiKey = 'synthetic-test-credential';
const query = 'Compare battery manufacturers';
const id = 'task_00000000000000000000000000000001';
const running = { id, kind: 'research', resolved_kind: 'research', status: 'running' };
const form = { fields: [
  { key: 'f0', question: 'Region?', type: 'input' },
  { key: 'f1', question: 'Period?', type: 'radio', options: ['2024', '2025'] },
  { key: 'f2', question: 'Metrics?', type: 'checkbox', options: ['Sales', 'Margin'] },
] };
const pending = { ...running, status: 'needs_confirmation', confirmation: { form,
  plan_revision: 'rev1', choices: [{ id: 'start', label: 'Continue', scope: query }] } };
const answers = { f0: 'Asia', f1: '2025', f2: ['Sales', 'Margin'] };
const base = { choice_id: 'start', plan_revision: 'rev1' };

for (const run of [runQuestion, runResearch]) {
  test(run.name + ' starts directly by default and separates explicit clarification', async () => {
    for (const clarify of run === runResearch ? [false, true] : [false]) {
      const calls = [];
      let reserved;
      const result = await run([query, '--json', '--no-wait', ...(clarify ? ['--clarify'] : [])], { apiKey,
        reserveSubmission: async input => { reserved = input; },
        fetch: async (_, r) => { calls.push(JSON.parse(r.body)); return Response.json(clarify ? pending : running); } });
      assert.deepEqual(calls, [{ output_format: 'json', ...(run === runResearch && { kind: 'research' }), input: { query, ...(clarify && { clarify }) } }]);
      assert.equal(Boolean(reserved.clarify), clarify);
      assert.equal(JSON.parse(result.stdout).status, clarify ? 'needs_confirmation' : 'running');
    }
  });
}

test('named research sends the exact buddy and rejects incompatible options before submission', async () => {
  const calls = [];
  const options = { apiKey, fetch: async (_, r) => { calls.push(JSON.parse(r.body)); return Response.json(running); } };
  await runResearch([query, '--buddy', '投顾早报', '--no-wait'], options);
  for (const args of [['--buddy', '  '], ['--buddy', '投顾早报', '--clarify']]) {
    assert.equal((await runResearch([query, ...args, '--no-wait'], options)).exitCode, 2);
  }
  for (const args of [['--clarify'], ['--buddy', '投顾早报']]) {
    assert.equal((await runQuestion([query, ...args, '--no-wait'], options)).exitCode, 2);
  }
  assert.deepEqual(calls, [{ kind: 'research', input: { query, buddy_name: '投顾早报' } }]);
});

test('interactive clarification picks exact options and never treats blank or cancellation as consent', async () => {
  for (const [inputs, expected] of [
    [['Asia', '3', '2', '1，2'], { ...base, disposition: 'answer', answers }],
    [[':skip'], { ...base, disposition: 'proceed_best_effort' }],
    [['', '', ''], null], [['Asia', undefined], null],
  ]) {
    const calls = [];
    await runResearch([query, '--clarify'], { apiKey, waitMs: 0, choose: () => assert.fail(),
      clarifyForm: data => collectAnswers(data, async () => inputs.shift()),
      fetch: async (url, r) => {
        calls.push([url.pathname, JSON.parse(r.body)]);
        return Response.json(calls.length === 1 ? pending : running);
      } });
    assert.deepEqual(calls.slice(1), expected ? [['/api/v1/cue/tasks/' + id + '/confirm', expected]] : []);
  }
});

test('read-only lookup restores the form and JSON responds on the same task only', async () => {
  const calls = [];
  const fetch = async (url, r) => {
    calls.push([r.method, url.pathname, r.body && JSON.parse(r.body)]);
    return Response.json(r.method === 'GET' ? pending : running);
  };
  const lookup = await runResearch(['--json', '--task', id], { apiKey, fetch });
  const { interaction_id } = JSON.parse(lookup.stdout);
  assert.ok(interaction_id);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'GET');
  const reply = extra => runResearch(['--json'], { apiKey, fetch, waitMs: 0,
    readInput: async () => JSON.stringify({ action: 'respond', interaction_id, choice_id: 'start', ...extra }) });
  for (const extra of [{}, { answers: {} }, { answers: { f3: 'x' } }, { answers: { f2: 'Sales' } },
    { answers, disposition: 'proceed_best_effort' }]) assert.equal((await reply(extra)).exitCode, 2);
  for (const extra of [{ task_id: 'task_' + 'f'.repeat(32) }, { after_task_id: id },
    { plan_revision: 'stale' }, { query: 'another question' }, { clarify: true }]) {
    assert.equal((await reply({ answers, ...extra })).exitCode, 2);
    assert.equal(calls.length, 1);
  }
  await reply({ answers });
  assert.deepEqual(calls.slice(1), [['POST', '/api/v1/cue/tasks/' + id + '/confirm', { ...base, disposition: 'answer', answers }]]);
});

test('JSON clarification accepts long multibyte answers but keeps input bounded', async () => {
  const { readResearchInput, researchInteraction, researchResponse } = await import('../bin/research-interaction.js');
  const { Readable } = await import('node:stream');
  const interaction_id = researchInteraction(pending, apiKey);
  const value = '财报'.repeat(2000);
  const input = Buffer.from(JSON.stringify({ action: 'respond', interaction_id, choice_id: 'start', answers: { f0: value } }));
  const text = await readResearchInput(Readable.from([input.subarray(0, 8192), input.subarray(8192)]));
  assert.equal(researchResponse(text, apiKey).body.answers.f0, value);
  await assert.rejects(readResearchInput(Readable.from([Buffer.alloc(256 * 1024 + 1)])), /too large/);
});

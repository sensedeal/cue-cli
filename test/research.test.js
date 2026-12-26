import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { researchInteraction, researchResponse } from '../bin/research-interaction.js';
import { zh } from '../bin/locale.js';
import { runResearch } from '../bin/research.js';

const question = 'Compare the Example Observatory and the North Observatory';
const apiKey = 'synthetic-test-credential';
const preview = {
  id: 'task_example',
  kind: 'research',
  status: 'needs_confirmation',
  confirmation: {
    plan_revision: 'rev_example',
    choices: [{ id: 'direct', label: 'Direct research', scope: 'Compare both observatories' }],
  },
};

const completed = {
  id: preview.id,
  kind: 'research',
  status: 'completed',
  result: {
    report: {
      schema_version: 1,
      title: 'Example report',
      content: { media_type: 'text/markdown', markdown: 'Both opened in 2042. [1](#cite-a)' },
      sources: [{ id: 'a', title: 'Example archive', type: 'web', url: 'https://observatory.example/' }],
    },
  },
};

test('keeps the Research report and charge lookup alongside a pending posted subtotal', async () => {
  const billing = { status: 'pending', credits_charged_so_far: '3.0400' };
  const calls = [];
  const result = await runResearch(['--task', completed.id], {
    apiKey,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      if (url.pathname.endsWith('/billing')) return Response.json({ task_id: completed.id, kind: 'research', billing });
      if (url.pathname.endsWith('/balance')) return new Response(null, { status: 503 });
      return Response.json(completed);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Example report/);
  assert.match(result.stdout, /Credits: pending\nPosted subtotal: 3\.0400 credits \(not final\)\./);
  assert.doesNotMatch(result.stdout, /Credits charged:|settled/);
  assert.ok(result.stdout.includes('Check charge: cue credit usage --task ' + completed.id));
  assert.deepEqual(calls, [
    ['GET', '/api/v1/cue/tasks/' + completed.id],
    ['GET', '/api/v1/cue/tasks/' + completed.id + '/billing'],
    ['GET', '/api/v1/cue/credits/balance'],
  ]);
});

test('does not print a charge from an invalid Research settlement', async () => {
  const result = await runResearch(['--task', completed.id, '--no-wait'], {
    apiKey,
    fetch: async () => Response.json({ ...completed, billing: { status: 'settled' } }),
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Credits: unavailable/);
  assert.doesNotMatch(result.stdout, /Credits charged:/);
});

test('shows offline Research Usage through the entrypoint', () => {
  const entrypoint = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint, 'research', '--help'], { encoding: 'utf8', env: {} });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue research <question>/);
  assert.doesNotMatch(result.stdout, /--confirm/);
});

test('JSON mode returns the uncharged preview without invoking interactive approval', async () => {
  const calls = [];
  const result = await runResearch([question, '--json'], {
    apiKey,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
      assert.equal(options.redirect, 'error');
      assert.match(options.headers['idempotency-key'], /^[a-f0-9-]{36}$/);
      assert.deepEqual(JSON.parse(options.body), { output_format: 'json', kind: 'research', input: { query: question } });
      return Response.json(preview);
    },
    choose: () => assert.fail('JSON must not invoke the terminal chooser'),
  });
  assert.equal(result.exitCode, 0);
  const { interaction_id: interactionId, ...snapshot } = JSON.parse(result.stdout);
  assert.match(interactionId, /^interaction_/);
  assert.ok(!interactionId.includes(apiKey));
  assert.deepEqual(snapshot, preview);
  assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks']]);
});

test('accepts an explicit JSON choice and submits the exact task and revision from its preview', async () => {
  const prepared = await runResearch([question, '--json'], {
    apiKey, fetch: async () => Response.json(preview),
  });
  const { interaction_id: interactionId } = JSON.parse(prepared.stdout);
  const running = { id: preview.id, kind: 'research', status: 'running' };
  const calls = [];
  const result = await runResearch(['--json', '--no-wait'], {
    apiKey,
    readInput: async () => JSON.stringify({ action: 'respond', interaction_id: interactionId, choice_id: 'direct' }),
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname, JSON.parse(options.body)]);
      return Response.json(running);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), running);
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks/task_example/confirm', { choice_id: 'direct', plan_revision: 'rev_example' }],
  ]);
});

test('rejects a changed interaction, unoffered choice, and different credential before making a request', async () => {
  const prepared = await runResearch([question, '--json'], {
    apiKey, fetch: async () => Response.json(preview),
  });
  const { interaction_id: interactionId } = JSON.parse(prepared.stdout);
  const options = { fetch: () => assert.fail('An unverified choice must not reach Cue') };
  const respond = (id, choiceId, credential) => runResearch(['--json'], {
    ...options, apiKey: credential,
    readInput: async () => JSON.stringify({ action: 'respond', interaction_id: id, choice_id: choiceId }),
  });
  for (const input of [
    [interactionId + 'abc', 'direct', apiKey],
    [interactionId, 'alternative', apiKey],
    [interactionId, 'direct', 'other-test-credential'],
  ]) {
    const result = await respond(...input);
    assert.equal(result.exitCode, 2);
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_interaction');
  }
});

test('does not issue an interaction ID for read-only --task queries', async () => {
  const result = await runResearch(['--task', preview.id, '--json'], {
    apiKey,
    readInput: () => assert.fail('--task must ignore stdin'),
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET');
      return Response.json(preview);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), preview);
});

test('preserves typed, legacy and expired Research results in JSON task lookups', async (t) => {
  const billing = { status: 'settled', credits_charged: '5' };
  const typed = {
    ...completed,
    result: { type: 'report', report: {
      ...completed.result.report,
      sections: [{ title: 'Comparison', sources: ['a'] }],
      data: [{ opening_year: 2042 }],
      missing: ['Exact date'],
    } },
    billing,
  };
  const expired = { ...completed, result: { availability: 'expired' }, billing };
  const variants = [
    ['typed report with additional structure', typed],
    ['legacy report', { ...completed, billing }],
    ['typed expired delivery', { ...expired, result: { ...expired.result, type: 'report' } }],
    ['legacy expired delivery', expired],
    ['confirmation without a result type', preview],
    ['running without a result type', { id: preview.id, kind: 'research', status: 'running' }],
  ];
  for (const [label, snapshot] of variants) {
    await t.test(label, async () => {
      const calls = [];
      const result = await runResearch(['--task', preview.id, '--no-wait', '--json'], {
        apiKey, choose: () => assert.fail('Task lookups must not prompt for a choice'),
        fetch: async (url, options) => {
          calls.push([options.method, url.pathname, options.body]);
          return Response.json(snapshot);
        },
      });
      assert.equal(result.exitCode, 0, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), snapshot);
      assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/' + preview.id, undefined]]);
    });
  }
});

test('rejects invalid completed Research snapshots and points to the requested task', async (t) => {
  const variants = [
    ['answer type with a Research payload', { result: { ...completed.result, type: 'answer' } }],
    ['unknown result type', { result: { ...completed.result, type: 'example' } }],
    ['null result type', { result: { ...completed.result, type: null } }],
    ['null result type on expired delivery', { result: { type: null, availability: 'expired' } }],
    ['contradictory type on expired delivery', { result: { type: 'answer', availability: 'expired' } }],
    ['report type without a report body', { result: { type: 'report', report: { ...completed.result.report, content: { media_type: 'text/markdown' } } } }],
    ['wrong kind', { kind: 'search', result: { ...completed.result, type: 'report' } }],
    ['wrong task ID', { id: 'task_different', result: { ...completed.result, type: 'report' } }],
  ];
  for (const [label, patch] of variants) {
    await t.test(label, async () => {
      const calls = [];
      const result = await runResearch(['--task', preview.id, '--no-wait', '--json'], {
        apiKey,
        fetch: async (url, options) => {
          calls.push([options.method, url.pathname, options.body]);
          return Response.json({ ...completed, ...patch });
        },
      });
      assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/' + preview.id, undefined]]);
      assert.equal(result.exitCode, 1, result.stdout);
      const { error } = JSON.parse(result.stdout);
      assert.equal(error.code, 'invalid_response');
      assert.match(error.message, /cue research --task task_example\b/);
      assert.doesNotMatch(error.message, /task_different/);
    });
  }
});

test('keeps the Research delivery-expired message for a typed expired report', async () => {
  const calls = [];
  const response = await runResearch(['--task', preview.id], {
    apiKey,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      if (url.pathname.endsWith('/credits/balance')) return new Response(null, { status: 503 });
      return Response.json({
        ...completed, result: { type: 'report', availability: 'expired' },
        billing: { status: 'settled', credits_charged: '5' },
      });
    },
  });
  assert.equal(response.exitCode, 0, response.stderr);
  assert.match(response.stdout, /The report delivery window has expired\./);
  assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/task_example'], ['GET', '/api/v1/cue/credits/balance']]);
});

test('research approval remains usable for the full server preview lifetime', t => {
  const started = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => started);
  const expiry = started + 60 * 60_000;
  const plan = { ...preview, confirmation: { ...preview.confirmation, expires_at: new Date(expiry).toISOString() } };
  const id = researchInteraction(plan, apiKey);
  const input = JSON.stringify({ action: 'respond', interaction_id: id, choice_id: 'direct' });

  assert.deepEqual(researchResponse(input, apiKey, started + 16 * 60_000), {
    task: preview.id,
    body: { choice_id: 'direct', plan_revision: preview.confirmation.plan_revision },
  });
  assert.equal(researchResponse(input, apiKey, expiry), undefined);
  assert.equal(researchResponse(input, 'another-fixture-key', started), undefined);
});

test('research approval without a server deadline accepts the original choice after 15 minutes', t => {
  const started = Date.parse('2026-12-01T00:00:00Z');
  t.mock.method(Date, 'now', () => started);
  const input = JSON.stringify({
    action: 'respond', interaction_id: researchInteraction(preview, apiKey), choice_id: 'direct',
  });

  assert.deepEqual(researchResponse(input, apiKey, started + 16 * 60_000), {
    task: preview.id,
    body: { choice_id: 'direct', plan_revision: preview.confirmation.plan_revision },
  });
});

test('an expired server plan cannot be approved through stdin', async () => {
  const expired = { ...preview, confirmation: { ...preview.confirmation, expires_at: '2000-01-01T00:00:00Z' } };
  const prepared = await runResearch([question, '--json'], {
    apiKey, fetch: async () => Response.json(expired),
  });
  const { interaction_id: interactionId } = JSON.parse(prepared.stdout);
  const result = await runResearch(['--json'], {
    apiKey,
    readInput: () => JSON.stringify({ action: 'respond', interaction_id: interactionId, choice_id: 'direct' }),
    fetch: () => assert.fail('An expired interaction must not reach Cue'),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_interaction');
});

test('an explicit terminal selection confirms the displayed revision and reads the original report', async () => {
  const calls = [];
  const result = await runResearch([question], {
    apiKey,
    pollIntervalMs: 0,
    choose: async confirmation => {
      assert.deepEqual(confirmation, preview.confirmation);
      return 'direct';
    },
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      switch (url.pathname) {
        case '/api/v1/cue/tasks':
          return Response.json(preview);
        case '/api/v1/cue/tasks/task_example/confirm':
          assert.deepEqual(JSON.parse(options.body), { choice_id: 'direct', plan_revision: 'rev_example' });
          return Response.json({ id: preview.id, kind: 'research', status: 'running' });
        case '/api/v1/cue/tasks/task_example':
          return Response.json(completed);
        case '/api/v1/cue/tasks/task_example/billing':
          return Response.json({ task_id: preview.id, kind: 'research', billing: { status: 'settled', credits_charged: '5' } });
        case '/api/v1/cue/credits/balance':
          return Response.json({
            unit: 'credit', balance: '17', as_of: '2026-12-03T00:00:00Z',
            pools: { subscription: { balance: '0' }, permanent: { balance: '17' } },
          });
        default:
          assert.fail(`Unexpected URL ${url.href}`);
      }
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Both opened in 2042/);
  assert.match(result.stdout, /Credits charged: 5/);
  assert.match(result.stdout, /Available credits: 17/);
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks'], ['POST', '/api/v1/cue/tasks/task_example/confirm'],
    ['GET', '/api/v1/cue/tasks/task_example'], ['GET', '/api/v1/cue/tasks/task_example/billing'],
    ['GET', '/api/v1/cue/credits/balance'],
  ]);
});

test('a terminal task lookup is read-only even when the task is awaiting a choice', async () => {
  const result = await runResearch(['--task', preview.id], {
    apiKey,
    choose: () => assert.fail('Task lookups must not prompt for a choice'),
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(url.pathname, '/api/v1/cue/tasks/task_example');
      return Response.json(preview);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Compare both observatories/);
});

test('a lost confirmation response surfaces the known task and never confirms again', async () => {
  const calls = [];
  const result = await runResearch([question], {
    apiKey,
    choose: async () => 'direct',
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      if (url.pathname.endsWith('/confirm')) throw new Error('network disconnected');
      return Response.json(preview);
    },
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /cue research --task task_example/);
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks'], ['POST', '/api/v1/cue/tasks/task_example/confirm'],
    ['GET', '/api/v1/cue/tasks/task_example'],
  ]);
});

test('checks the original task when a confirmation response is lost after acceptance', async () => {
  const calls = [];
  const running = { id: preview.id, kind: 'research', status: 'running' };
  const result = await runResearch([question], {
    apiKey, waitMs: 0,
    choose: async () => 'direct',
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      if (url.pathname.endsWith('/confirm')) throw new Error('response lost after acceptance');
      return Response.json(options.method === 'GET' ? running : preview);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Research task task_example is running/);
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks'], ['POST', '/api/v1/cue/tasks/task_example/confirm'],
    ['GET', '/api/v1/cue/tasks/task_example'],
  ]);
});

test('distinguishes buddy selection errors from key and submission conflicts without fallback', async () => {
  for (const [status, code] of [[404, 'research_buddy_not_found'], [409, 'research_buddy_ambiguous'], [403, 'research_buddy_unavailable']]) {
    const calls = [];
    const response = await runResearch([question, '--buddy', 'Observatory', '--json'], {
      apiKey, fetch: async (_, init) => {
        calls.push(JSON.parse(init.body));
        return Response.json({ error: { code, message: 'untrusted detail' } }, { status });
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].input.buddy_name, 'Observatory');
    assert.equal(JSON.parse(response.stdout).error.code, code);
    assert.doesNotMatch(response.stdout, /untrusted detail/);
    assert.notEqual(response.exitCode, 0);
  }
});

test('shows a running Research subtotal without requesting a second billing read', async () => {
  for (const amount of ['0.0000', '3.0400']) {
    const billing = { status: 'pending', credits_charged_so_far: amount };
    const snapshot = { id: preview.id, kind: 'research', status: 'running', billing,
      balance: { status: 'available', balance: 'not-verified' } };
    const calls = [];
    const fetch = async (url, options) => {
      calls.push([options.method, url.pathname]);
      return Response.json(snapshot);
    };
    const args = ['--task', snapshot.id, '--no-wait'];
    const text = await runResearch(args, { apiKey, fetch });
    assert.equal(text.exitCode, 0);
    const expected = zh ? '已入账小计：' + amount + ' 积分（非最终金额）'
      : 'Posted subtotal: ' + amount + ' credits (not final).';
    assert.ok(text.stdout.includes(expected));
    assert.match(text.stdout, /Resume with cue research/);
    assert.doesNotMatch(text.stdout, /Credits charged:|Available credits:|not-verified/);
    const json = await runResearch([...args, '--json'], { apiKey, fetch });
    assert.deepEqual(JSON.parse(json.stdout), snapshot);
    assert.deepEqual(calls, Array(2).fill(['GET', '/api/v1/cue/tasks/' + snapshot.id]));
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runSearch } from '../bin/search.js';

const apiKey = 'synthetic-test-credential';
const active = { id: 'task_example', kind: 'search', status: 'running' };
const completed = {
  ...active,
  status: 'completed',
  result: {
    outcome: 'partial',
    answer: 'The Example Observatory opened in 2042.',
    sources: [{ id: 'archive', title: 'Example archive', url: 'https://observatory.example/archive' }],
    missing: ['Exact opening date'],
  },
};

test('keeps the answer but drops unverified charges without fetching again in no-wait mode', async () => {
  for (const billing of [
    { status: 'pending', credits_charged: '0' },
    { status: 'settled', credits_charged: 'invalid' },
    { status: 'unavailable', credits_charged: '5.00' },
  ]) {
    const calls = [];
    const result = await runSearch(['--task', active.id, '--no-wait', '--json'], {
      apiKey, fetch: async url => {
        calls.push(url.pathname);
        return Response.json({ ...completed, billing });
      },
    });
    const output = JSON.parse(result.stdout);
    assert.deepEqual(output.result, completed.result);
    assert.deepEqual(output.billing, { status: 'unavailable' });
    assert.deepEqual(calls, ['/api/v1/cue/tasks/' + active.id]);
  }
});

test('prints offline Search Usage through the installed entrypoint', () => {
  const entrypoint = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint, 'search', '--help'], { encoding: 'utf8', env: {} });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue search <question>/);
  assert.match(result.stdout, /cue search --task <ID>/);
});

test('submits one Quick Search and returns its original task with no wait', async () => {
  const calls = [];
  const result = await runSearch(['When did it open?', '--no-wait', '--json'], {
    apiKey,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return Response.json(active, { status: 202 });
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), active);
  assert.equal(calls.length, 1);
  const [{ url, options }] = calls;
  assert.equal(url.href, 'https://cuecue.cn/api/v1/cue/tasks');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
  assert.match(options.headers['idempotency-key'], /^[a-f0-9-]{36}$/);
  assert.deepEqual(JSON.parse(options.body), { output_format: 'json', kind: 'search', input: { query: 'When did it open?' } });
});

test('waits on the accepted ID and delivers sources even when balance is unavailable', async () => {
  const calls = [];
  const result = await runSearch(['When did it open?', '--json'], {
    apiKey,
    pollIntervalMs: 0,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      switch (url.pathname) {
        case '/api/v1/cue/tasks': return Response.json(active, { status: 202 });
        case '/api/v1/cue/tasks/task_example': return Response.json(completed);
        case '/api/v1/cue/tasks/task_example/billing':
          return Response.json({ task_id: active.id, kind: 'search', billing: { status: 'settled', credits_charged: '0' } });
        case '/api/v1/cue/credits/balance': return new Response(null, { status: 503 });
        default: assert.fail(`Unexpected URL ${url.href}`);
      }
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    ...completed,
    billing: { status: 'settled', credits_charged: '0' },
    balance: { status: 'unavailable' },
  });
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks'], ['GET', '/api/v1/cue/tasks/task_example'],
    ['GET', '/api/v1/cue/tasks/task_example/billing'], ['GET', '/api/v1/cue/credits/balance'],
  ]);
});

test('resumes only the given task and preserves its ID when waiting expires', async () => {
  let calls = 0;
  const result = await runSearch(['--task', active.id, '--json'], {
    apiKey,
    waitMs: 0,
    fetch: async (url, options) => {
      calls += 1;
      assert.equal(url.pathname, `/api/v1/cue/tasks/${active.id}`);
      assert.equal(options.method, 'GET');
      return Response.json(active);
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), active);
});

test('preserves typed and legacy Search results on the original task lookup', async (t) => {
  const billing = { status: 'settled', credits_charged: '1' };
  const typed = {
    ...completed,
    result: { ...completed.result, type: 'answer', data: [{ opening_year: 2042 }] },
    billing,
  };
  const legacy = {
    ...completed,
    result: { outcome: 'no_data', answer: 'No dated records were found.', sources: [], missing: ['Opening year'] },
    billing,
  };
  for (const [label, snapshot] of [['typed partial answer', typed], ['legacy no-data answer', legacy]]) {
    await t.test(label, async () => {
      const calls = [];
      const result = await runSearch(['--task', active.id, '--no-wait', '--json'], {
        apiKey,
        fetch: async (url, options) => {
          calls.push([options.method, url.pathname, options.body]);
          return Response.json(snapshot);
        },
      });
      assert.equal(result.exitCode, 0, result.stdout);
      assert.deepEqual(JSON.parse(result.stdout), snapshot);
      assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/' + active.id, undefined]]);
    });
  }
});

test('rejects invalid completed Search snapshots and points to the requested task', async (t) => {
  const variants = [
    ['report type with a Search payload', { result: { ...completed.result, type: 'report' } }],
    ['unknown result type', { result: { ...completed.result, type: 'example' } }],
    ['null result type', { result: { ...completed.result, type: null } }],
    ['answer type without an answer', { result: { ...completed.result, type: 'answer', answer: undefined } }],
    ['wrong kind', { kind: 'research', result: { ...completed.result, type: 'answer' } }],
    ['wrong task ID', { id: 'task_different', result: { ...completed.result, type: 'answer' } }],
  ];
  for (const [label, patch] of variants) {
    await t.test(label, async () => {
      const calls = [];
      const result = await runSearch(['--task', active.id, '--no-wait', '--json'], {
        apiKey,
        fetch: async (url, options) => {
          calls.push([options.method, url.pathname, options.body]);
          return Response.json({ ...completed, ...patch });
        },
      });
      assert.deepEqual(calls, [['GET', '/api/v1/cue/tasks/' + active.id, undefined]]);
      assert.equal(result.exitCode, 1, result.stdout);
      const { error } = JSON.parse(result.stdout);
      assert.equal(error.code, 'invalid_response');
      assert.match(error.message, /cue search --task task_example\b/);
      assert.doesNotMatch(error.message, /task_different/);
    });
  }
});

test('Search polling keeps the accepted task ID when the final type is invalid', async () => {
  const calls = [];
  const result = await runSearch(['When did it open?', '--json'], {
    apiKey, pollIntervalMs: 0,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      if (url.pathname.endsWith('/tasks')) return Response.json(active, { status: 202 });
      if (url.pathname.endsWith('/' + active.id)) return Response.json({ ...completed, result: { ...completed.result, type: null } });
      return new Response(null, { status: 503 });
    },
  });
  assert.equal(result.exitCode, 1, result.stdout);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'invalid_response');
  assert.match(error.message, /cue search --task task_example\b/);
  assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks'], ['GET', '/api/v1/cue/tasks/task_example']]);
});

test('presents Search clarification without switching mode or submitting again', async () => {
  let calls = 0;
  const error = { code: 'clarification_required', message: 'Which observatory?', retryable: false };
  const result = await runSearch(['When did it open?', '--json'], {
    apiKey,
    fetch: async () => {
      calls += 1;
      return Response.json({ error }, { status: 422 });
    },
  });

  assert.equal(calls, 1);
  assert.equal(result.exitCode, 2);
  assert.deepEqual(JSON.parse(result.stdout), { error });
});

test('authorizes the device before submitting the original Search question once', async () => {
  const order = [];
  const result = await runSearch(['When did it open?', '--no-wait', '--json'], {
    loadCredential: async () => ({ error: { code: 'missing_credentials', message: 'Login required.' } }),
    authorize: async ({ json, noWait }) => {
      order.push('authorize');
      assert.equal(json, true);
      assert.equal(noWait, true);
      return { apiKey };
    },
    fetch: async (url, options) => {
      order.push('submit');
      assert.equal(url.pathname, '/api/v1/cue/tasks');
      assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
      assert.deepEqual(JSON.parse(options.body), { output_format: 'json', kind: 'search', input: { query: 'When did it open?' } });
      return Response.json(active, { status: 202 });
    },
  });

  assert.deepEqual(order, ['authorize', 'submit']);
  assert.deepEqual(JSON.parse(result.stdout), active);
});

test('returns pending authorization without creating a Search task', async () => {
  const pending = { status: 'authorization_pending', verification_url: 'https://cuecue.cn/a/device', interaction_id: 'fixture' };
  const result = await runSearch(['When did it open?', '--json'], {
    loadCredential: async () => ({ error: { code: 'missing_credentials', message: 'Login required.' } }),
    authorize: async () => ({ result: { exitCode: 0, stdout: JSON.stringify(pending) } }),
    fetch: async () => assert.fail('no task can be submitted before approval'),
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), pending);
});

test('does not start authorization for credentials configured for another environment', async () => {
  const error = { code: 'unsupported_api_environment', message: 'Wrong API environment.' };
  const result = await runSearch(['When did it open?', '--json'], {
    loadCredential: async () => ({ error }),
    authorize: async () => assert.fail('must not switch environments'),
    fetch: async () => assert.fail('must not send any request'),
  });

  assert.equal(result.exitCode, 3);
  assert.deepEqual(JSON.parse(result.stdout).error, { ...error, retryable: false });
});

test('recovers a lost submission response using the original idempotency key', async () => {
  const keys = [];
  const result = await runSearch(['When did it open?', '--no-wait', '--json'], {
    apiKey,
    fetch: async (url, request) => {
      assert.equal(url.pathname, '/api/v1/cue/tasks');
      assert.equal(request.method, 'POST');
      assert.equal(JSON.parse(request.body).input.query, 'When did it open?');
      keys.push(request.headers['idempotency-key']);
      if (keys.length === 1) throw new TypeError('the response was lost');
      return Response.json(active, { status: 202 });
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), active);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
});

test('terminal distinguishes incomplete and empty data even without a missing list', async () => {
  for (const [outcome, marker] of [['partial', /Partial results|部分结果/], ['no_data', /No matching data|未查到匹配数据/]]) {
    const reply = await runSearch(['--task', active.id, '--no-wait'], {
      apiKey, fetch: async () => Response.json({ ...completed, result: { outcome, answer: 'Example', sources: [] } }),
    });
    assert.equal(reply.exitCode, 0);
    assert.match(reply.stdout, marker);
    assert.match(reply.stdout, /Example/);
  }
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCredit } from '../bin/credit.js';

const apiKey = 'synthetic-test-credential';
const balance = {
  balance: '32.50',
  pools: { subscription: { balance: '30.00' }, permanent: { balance: '2.50' } },
  as_of: '2026-01-01T00:00:00Z',
  scope: 'shared',
};

test('shows offline credit help through the public entrypoint', () => {
  const entrypoint = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint, 'credit', '--help'], { encoding: 'utf8', env: {} });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue credit \[--json\]/);
  assert.match(result.stdout, /cue credit usage --task <ID>/);
  assert.equal(result.stderr, '');
});

test('reads the balance once and preserves the API JSON and decimal strings', async () => {
  const calls = [];
  const result = await runCredit(['--json'], {
    apiKey,
    fetch: async (url, options) => {
      calls.push({ url: url.href, method: options.method, headers: options.headers, redirect: options.redirect });
      return Response.json(balance);
    },
  });

  assert.deepEqual(calls, [{
    url: 'https://cuecue.cn/api/v1/cue/credits/balance',
    method: 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
    redirect: 'error',
  }]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), balance);
  assert.equal(result.stderr, '');
});

test('shows the balance and shared wallet in a terminal', async () => {
  const result = await runCredit([], { apiKey, fetch: async () => Response.json(balance) });

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /Available credits: 32\.50 \(shared wallet\)/);
  assert.match(result.stdout, /Subscription: 30\.00/);
  assert.match(result.stdout, /Permanent: 2\.50/);
});

test('reads the requested task and keeps confirmed zero distinct from pending', async () => {
  const taskId = 'task_example';
  const answers = [{ status: 'settled', credits_charged: '0' }, { status: 'pending' }];
  const request = async (url) => {
    assert.equal(url.pathname, `/api/v1/cue/tasks/${taskId}/billing`);
    return Response.json({ task_id: taskId, kind: 'search', billing: answers.shift() });
  };

  const settled = await runCredit(['usage', '--task', taskId, '--json'], { apiKey, fetch: request });
  const pending = await runCredit(['usage', '--task', taskId], { apiKey, fetch: request });

  assert.deepEqual(JSON.parse(settled.stdout).billing, { status: 'settled', credits_charged: '0' });
  assert.equal(pending.exitCode, 0);
  assert.match(pending.stdout, /Credits: pending/);
  assert.doesNotMatch(pending.stdout, /Credits charged: 0/);
});

test('reports missing credentials without making a request', async () => {
  const result = await runCredit(['--json'], {
    fetch: async () => assert.fail('Cue should not be called without credentials'),
  });

  assert.equal(result.exitCode, 3);
  assert.equal(JSON.parse(result.stdout).error.code, 'missing_credentials');
});

test('shows a redacted API error and a credential exit code', async () => {
  const result = await runCredit(['--json'], {
    apiKey,
    fetch: async () => Response.json({ error: { message: apiKey } }, { status: 401 }),
  });

  assert.equal(result.exitCode, 3);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_credentials');
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(apiKey));
});

test('rejects a success response containing a fabricated pending charge', async () => {
  const result = await runCredit(['usage', '--task', 'task_example', '--json'], {
    apiKey,
    fetch: async () => Response.json({
      task_id: 'task_example', kind: 'search', billing: { status: 'pending', credits_charged: '0' },
    }),
  });

  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_response');
});

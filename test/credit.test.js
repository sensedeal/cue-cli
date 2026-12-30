import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { addTaskCredits, runCredit } from '../bin/credit.js';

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

test('shows the posted Research subtotal as pending without rounding or changing the API response', async () => {
  const args = ['usage', '--task', 'task_example'];
  for (const subtotal of ['0.0000', '12.3400', '9007199254740993.0001']) {
    const billing = { status: 'pending', credits_charged_so_far: subtotal };
    const response = { task_id: 'task_example', kind: 'research', billing };
    const options = { apiKey, fetch: async () => Response.json(response) };
    const result = await runCredit(args, options);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, `Credits: pending\nPosted subtotal: ${subtotal} credits (not final).`);
    assert.equal((await runCredit([...args, '--json'], options)).stdout, JSON.stringify(response));
  }
});

test('only displays four-place nonnegative Research subtotals while pending', async () => {
  const args = ['usage', '--task', 'task_example'];
  const pending = { status: 'pending', credits_charged_so_far: '1.2345' };
  const display = (kind, billing) => runCredit(args, {
    apiKey, fetch: async () => Response.json({ task_id: 'task_example', kind, billing }),
  });

  for (const value of [undefined, null, 1.2345, ['1.2345'], '-1.0000', '+1.0000', '1', '1.234', '1.23456',
    '1e2', '1.2345\n', ' 1.2345', '1.2345\x1b[31m']) {
    const result = await display('research', { ...pending, credits_charged_so_far: value });
    assert.equal(result.stdout, 'Credits: pending');
  }
  for (const kind of ['reader', 'search']) {
    assert.equal((await display(kind, pending)).stdout, 'Credits: pending');
  }
  assert.equal((await display('research', { ...pending, status: 'unavailable' })).stdout, 'Credits: unavailable');
  assert.equal((await display('research', { ...pending, status: 'settled', credits_charged: '2.20' })).stdout, 'Credits charged: 2.20');
  assert.equal((await display('research', { ...pending, credits_charged: '0.0000' })).exitCode, 1);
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

test('keeps the original Research report when a billing response belongs to another task kind', async () => {
  const snapshot = { id: 'task_example', kind: 'research', result: { report: 'Original' } };
  const result = await addTaskCredits(snapshot, async url => Response.json(
    url.pathname.endsWith('/billing')
      ? { task_id: snapshot.id, kind: 'reader', billing: { status: 'settled', credits_charged: '3' } }
      : balance,
  ), apiKey);
  assert.deepEqual(result.result, snapshot.result);
  assert.deepEqual(result.billing, { status: 'unavailable' });
  assert.equal(result.balance.balance, balance.balance);
});

test('Research usage omits amounts while unresolved and rejects even a zero charge', async () => {
  for (const status of ['pending', 'unavailable']) {
    for (const charged of [undefined, '0.0000', '5.0000']) {
      const billing = charged === undefined ? { status } : { status, credits_charged: charged };
      const result = await runCredit(['usage', '--task', 'task_example', '--json'], {
        apiKey,
        fetch: async () => Response.json({ task_id: 'task_example', kind: 'research', billing }),
      });
      const output = JSON.parse(result.stdout);
      if (charged === undefined) assert.deepEqual(output.billing, { status });
      else assert.equal(output.error.code, 'invalid_response');
    }
  }
});

test('usage rejects invalid task references before reading credentials', async () => {
  for (const id of ['.', '..', 'task/a', 'task example', 'task_1\n']) {
    const result = await runCredit(['usage', '--task', id, '--json'], {
      loadCredential: () => assert.fail('no credentials needed for invalid input'),
    });
    assert.equal(result.exitCode, 2);
  }
});

test('Chinese terminals show task and balance labels without changing the API JSON', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { appendCredits, runCredit } from '${new URL('../bin/credit.js', import.meta.url).href}';
    const options = { apiKey: 'test', fetch: async () => Response.json(${JSON.stringify(balance)}) };
    const lines = [(await runCredit([], options)).stdout];
    for (const billing of [{ status: 'pending' }, { status: 'unavailable' }, { status: 'settled', credits_charged: '0.1340' }]) {
      appendCredits(lines, { id: 'task_example', billing, balance: { status: 'available', balance: '32.50' } });
    }
    console.log(JSON.stringify([lines.join('\\n'), (await runCredit(['--json'], options)).stdout]));
  `], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' } });
  assert.equal(result.status, 0, result.stderr);
  const [display, json] = JSON.parse(result.stdout);
  assert.match(display, /可用积分：32\.50（共享钱包）/);
  assert.match(display, /待结算/);
  assert.match(display, /暂不可查/);
  assert.match(display, /cue credit usage --task task_example/);
  assert.match(display, /已扣积分：0\.1340/);
  assert.deepEqual(JSON.parse(json), balance);
});

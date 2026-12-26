import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runReader } from '../bin/reader.js';

const source = 'https://example.com/article?edition=test';
const apiKey = 'synthetic-reader-credential';
const pending = { id: 'task_reader', kind: 'reader', status: 'preparing' };
const completed = {
  ...pending,
  status: 'completed',
  result: { detail: 'text', media_type: 'text/markdown', text: '# Parsed text' },
  billing: { status: 'settled', credits_charged: '2' },
};

test('keeps parsed content when an inline Reader charge is malformed', async () => {
  const result = await runReader(['--task', completed.id, '--no-wait', '--json'], {
    apiKey,
    fetch: async () => Response.json({ ...completed, billing: { status: 'settled', credits_charged: -1 } }),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { ...completed, billing: { status: 'unavailable' } });
});

test('provides a standalone Reader Usage', () => {
  const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
  const result = spawnSync(process.execPath, [entry, 'reader', '--help'], { encoding: 'utf8', env: {} });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue reader <URL>/);
  assert.match(result.stdout, /cue reader <PATH>/);
  assert.match(result.stdout, /cue reader --task <ID>/);
  assert.match(result.stdout, /API Key or device authorization/);
  assert.match(result.stdout, /Specify one local file to upload it to Cue/);
  assert.doesNotMatch(result.stdout, /local uploads.*require device authorization/i);
});

test('explains an API Key rejection without switching accounts or resubmitting Reader', async () => {
  for (const args of [[source], ['--task', pending.id]]) {
    const calls = [];
    const result = await runReader([...args, '--json'], {
      loadCredential: () => ({ apiKey, source: 'explicit' }),
      authorize: () => assert.fail('unexpected authorization'),
      fetch: async (_url, options) => {
        calls.push(options.method);
        return Response.json({ message: apiKey }, { status: 401 });
      },
    });
    assert.deepEqual(calls, [args.length === 1 ? 'POST' : 'GET']);
    assert.equal(result.exitCode, 3);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'invalid_credentials');
    assert.match(error.message, /invalid or have insufficient access/);
    assert.doesNotMatch(error.message, /requires device authorization|CUE_API_KEY/);
    assert.ok(!result.stdout.includes(apiKey));
  }
});

test('keeps device authorization failures distinct from API Key guidance', async () => {
  const result = await runReader([source, '--json'], {
    loadCredential: () => ({ apiKey: 'skcue_synthetic_device', source: 'explicit' }),
    fetch: async () => Response.json({}, { status: 403 }),
  });
  assert.equal(result.exitCode, 3);
  assert.doesNotMatch(JSON.parse(result.stdout).error.message, /CUE_API_KEY/);
});

test('reports a saved Key rejection without suggesting a switch to device credentials', async () => {
  const result = await runReader([source], {
    loadCredential: () => ({ apiKey, source: 'legacy' }),
    authorize: () => assert.fail('unexpected authorization'),
    fetch: async () => Response.json({}, { status: 401 }),
  });
  assert.equal(result.exitCode, 3);
  assert.match(result.stderr, /invalid or have insufficient access/);
  assert.doesNotMatch(result.stderr, /requires device authorization|cue login keys/);
  assert.doesNotMatch(result.stderr, /CUE_API_KEY/);
});

test('sends a URL once through the official task API without starting Bridge or querying billing', async () => {
  const result = await runReader([source, '--no-wait', '--json'], {
    apiKey,
    parseLocalFile: () => assert.fail('URL Reader started Bridge'),
    reserveSubmission: async ({ kind, query }) => {
      assert.equal(kind, 'reader');
      assert.deepEqual(JSON.parse(query), { source: { url: source } });
      return { idempotencyKey: 'synthetic-unique-submission' };
    },
    fetch: async (url, options) => {
      assert.equal(url.href, 'https://cuecue.cn/api/v1/cue/tasks');
      assert.equal(options.redirect, 'error');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.authorization, 'Bearer ' + apiKey);
      assert.equal(options.headers['idempotency-key'], 'synthetic-unique-submission');
      assert.deepEqual(JSON.parse(options.body), { kind: 'reader', input: { source: { url: source } } });
      return Response.json(pending, { status: 202 });
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), pending);
});

test('returns Markdown and task credits after polling the same Reader task', async () => {
  const calls = [];
  const result = await runReader([source, '--detail', 'text'], {
    apiKey, pollIntervalMs: 0,
    fetch: async (url, options) => {
      calls.push([options.method, url.pathname]);
      switch (url.pathname) {
        case '/api/v1/cue/tasks':
          assert.deepEqual(JSON.parse(options.body).input, { source: { url: source } });
          return Response.json(pending, { status: 202 });
        case '/api/v1/cue/tasks/task_reader': return Response.json(completed);
        case '/api/v1/cue/credits/balance':
          return Response.json({
            balance: '18', as_of: '2026-12-03T00:00:00Z',
            pools: { subscription: { balance: '18' }, permanent: { balance: '0' } },
          });
        default: assert.fail('Unexpected URL ' + url.href);
      }
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, '# Parsed text\n\nCredits charged: 2\nAvailable credits: 18');
  assert.deepEqual(calls, [
    ['POST', '/api/v1/cue/tasks'], ['GET', '/api/v1/cue/tasks/task_reader'], ['GET', '/api/v1/cue/credits/balance'],
  ]);
});

test('resumes a Reader task using one GET and keeps structured JSON intact', async () => {
  const snapshot = {
    ...completed,
    result: {
      detail: 'grounded', media_type: 'text/markdown',
      artifact: { url: 'https://example.com/report.md', media_type: 'text/markdown' },
      grounding: { pages: [{ page: 1 }] },
    },
  };
  const result = await runReader(['--task', pending.id, '--json', '--no-wait'], {
    apiKey,
    parseLocalFile: () => assert.fail('Reader query started Bridge'),
    fetch: async (url, options) => {
      assert.equal(url.pathname, '/api/v1/cue/tasks/task_reader');
      assert.equal(options.method, 'GET');
      return Response.json(snapshot);
    },
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), snapshot);
});

test('shows the original settled Reader charge on failure without adding a request', async () => {
  const snapshot = {
    ...pending, status: 'failed',
    error: { code: 'reader_failed', message: '\u001b[31mReader could not complete this task.\u001b[0m', retryable: false },
    billing: { status: 'settled', credits_charged: '0.0670' },
  };
  const args = ['--task', snapshot.id, '--no-wait'];
  const cases = [
    [args, snapshot, { exitCode: 1, stderr: 'Reader could not complete this task.\n\nCredits charged: 0.0670' }],
    [args, { ...snapshot, balance: { status: 'available', balance: '9.0000' } }, {
      exitCode: 1, stderr: 'Reader could not complete this task.\n\nCredits charged: 0.0670\nAvailable credits: 9.0000',
    }],
    [[...args, '--json'], snapshot, { exitCode: 1, stdout: JSON.stringify(snapshot) }],
  ];
  for (const [command, response, expected] of cases) {
    const requests = [];
    const result = await runReader(command, {
      apiKey,
      fetch: async (url, options) => {
        requests.push([options.method, url.pathname, options.redirect]);
        return Response.json(response);
      },
    });
    assert.deepEqual(requests, [['GET', '/api/v1/cue/tasks/' + snapshot.id, 'error']]);
    assert.deepEqual(result, { ...expected, confirmDelivery: undefined });
  }
});

test('keeps the existing Reader failure text when the snapshot lacks a valid settlement', async () => {
  const failed = { ...pending, status: 'failed', error: { code: 'reader_failed', message: 'Reader failed.', retryable: false } };
  const failureText = [
    [failed, 'Reader failed.'],
    [{ ...failed, billing: { status: 'pending' } }, 'Reader failed.'],
    [{ ...failed, billing: { status: 'settled', credits_charged: 0.067 } }, 'Reader failed.'],
    [{ ...pending, status: 'canceled' }, 'Reader task is canceled.'],
    [{ ...pending, status: 'expired' }, 'Reader task is expired.'],
  ];
  for (const [snapshot, stderr] of failureText) {
    const requests = [];
    const result = await runReader(['--task', snapshot.id, '--no-wait'], {
      apiKey,
      fetch: async (url, options) => {
        requests.push([options.method, url.pathname]);
        return Response.json(snapshot);
      },
    });
    assert.deepEqual(requests, [['GET', '/api/v1/cue/tasks/' + snapshot.id]]);
    assert.deepEqual(result, { exitCode: 1, stderr, confirmDelivery: undefined });
  }
});

test('rejects URLs containing embedded credentials before any authorization or request', async () => {
  const input = 'https://demo:fake@example.com/example.pdf';
  const result = await runReader([input, '--json'], {
    authorize: () => assert.fail('No authorization attempt for unsupported URLs'),
    fetch: () => assert.fail('Never transmit HTTP credentials'),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_url');
  assert.ok(!result.stdout.includes(input));
});

const bundleType = 'application/vnd.cue.omni-result-bundle+json; version=1';

for (const detail of ['grounded', 'layout']) {
  test('submits ' + detail + ' for HTTPS once and resumes the original result bundle', async () => {
    const bundle = { protocol_version: 'omni.result_bundle.v1', detail,
      content: { text: '# Source' }, grounding: { value: { detail, segments: [] } } };
    const snapshot = { ...completed, result: { media_type: bundleType, detail, text: JSON.stringify(bundle) } };
    const calls = [];
    const opts = { apiKey, fetch: async (url, r) => {
      calls.push([r.method, url.pathname]);
      if (r.method === 'GET') return Response.json(snapshot);
      assert.deepEqual(JSON.parse(r.body).input, { source: { url: source }, detail });
      return Response.json(pending, { status: 202 });
    } };
    const start = await runReader([source, '--detail', detail, '--json', '--no-wait'], opts);
    assert.equal(JSON.parse(start.stdout).id, pending.id);
    const read = await runReader(['--task', pending.id, '--json', '--no-wait'], opts);
    assert.deepEqual(JSON.parse(read.stdout), snapshot);
    assert.deepEqual(calls, [['POST', '/api/v1/cue/tasks'], ['GET', '/api/v1/cue/tasks/task_reader']]);
    const result = await runReader(['--task', pending.id, '--no-wait'], opts);
    assert.equal(result.stdout, '# Source\n\nCredits charged: 2');
  });
}

test('supports inline bundle markdown and rejects malformed or mismatched results', async () => {
  const data = { protocol_version: 'omni.result_bundle.v1', detail: 'layout', markdown: 'Body' };
  const read = text => runReader(['--task', pending.id, '--no-wait'], { apiKey,
    fetch: async () => Response.json({ ...completed, result: { media_type: bundleType, detail: 'layout', text } }) });
  assert.match((await read(JSON.stringify(data))).stdout, /^Body/);
  for (const text of ['{', 'null', '{}', JSON.stringify({ ...data, detail: 'grounded' }),
    JSON.stringify({ ...data, protocol_version: 'unknown' })]) assert.equal((await read(text)).exitCode, 1);
});

test('never falls back to text when a service rejects a requested URL detail', async () => {
  let calls = 0;
  const result = await runReader([source, '--detail', 'layout', '--json'], { apiKey, fetch: async () => {
    calls++;
    return Response.json({ error: { code: 'unsupported_reader_detail' } }, { status: 422 });
  } });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'unsupported_reader_detail');
  assert.equal(result.exitCode, 2);
});

test('rejects an insecure source URL before registration', async () => {
  const result = await runReader(['http://example.com/sample', '--json'], {
    apiKey, fetch: () => assert.fail('Unexpected request'),
  });
  assert.equal(result.exitCode, 2);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_url');
});

test('responsive URL tasks keep polling the original ID beyond the idle window', async () => {
  let reads = 0;
  const result = await runReader(['--task', pending.id, '--json'], {
    apiKey, waitMs: 300, pollIntervalMs: 60,
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET');
      if (url.pathname.endsWith('/credits/balance')) return new Response(null, { status: 503 });
      assert.equal(url.pathname, '/api/v1/cue/tasks/' + pending.id);
      return Response.json(++reads < 8 ? pending : completed);
    },
  });
  assert.equal(reads, 8);
  assert.equal(JSON.parse(result.stdout).status, 'completed');
});

test('invalid detail identifies the option and choices before any file access or request', async () => {
  for (const input of [source, 'nonexistent.pdf']) {
    const result = await runReader([input, '--detail', 'bad-value', '--json'], {});
    assert.equal(result.exitCode, 2);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'invalid_arguments');
    assert.match(error.message, /--detail.*text.*grounded.*layout/);
  }
});

test('expired delivery explains how to recover without resubmitting or hiding the original charge', async () => {
  const expired = { ...completed, result: { availability: 'expired', detail: 'text' } };
  const calls = [];
  const opts = { apiKey, fetch: async (url, options) => {
    calls.push(options.method);
    return url.pathname.endsWith('/balance') ? new Response(null, { status: 503 }) : Response.json(expired);
  } };
  const args = ['--task', expired.id, '--no-wait'];
  const text = await runReader(args, opts);
  assert.equal(text.exitCode, 0);
  assert.match(text.stdout, /expired|已过期/);
  assert.match(text.stdout, /saved copy|已保存/);
  assert.match(text.stdout, /may incur|可能.*积分/);
  assert.match(text.stdout, /Credits charged: 2/);
  const json = await runReader([...args, '--json'], opts);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout).result, expired.result);
  assert.deepEqual(calls, ['GET', 'GET']);
});

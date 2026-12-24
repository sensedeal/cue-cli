import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runLoginKeys } from '../bin/login-keys.js';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const apiKey = 'skcue_synthetic_key_for_metadata';

test('has offline Usage for cue login keys', () => {
  const result = spawnSync(process.execPath, [entry, 'login', 'keys', '--help'], { encoding: 'utf8', env: {} });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue login keys \[--json\]/);
});

test('follows the public metadata cursor and never displays a credential field', async () => {
  const pages = [];
  const next = 'candidate cursor';
  const device = { id: 'device_1', name: null, created_at: null, last_used_at: null };
  const key = { id: 'named_1', name: 'Agent integration', created_at: '2026-12-01T10:00:00Z', last_used_at: null };
  const result = await runLoginKeys(['--json'], {
    loadCredential: async () => ({ apiKey, source: 'system' }),
    fetch: async (url, options) => {
      pages.push(url.href);
      assert.equal(url.pathname, '/api/v1/cue/keys');
      assert.equal(options.method, 'GET');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.authorization, `Bearer ${apiKey}`);
      return url.searchParams.has('cursor')
        ? Response.json({ items: [{ ...key, api_key: 'synthetic-value' }] })
        : Response.json({ items: [{ ...device, token: apiKey }], next_cursor: next });
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(pages, ['https://cuecue.cn/api/v1/cue/keys', 'https://cuecue.cn/api/v1/cue/keys?cursor=candidate+cursor']);
  assert.deepEqual(JSON.parse(result.stdout), { items: [device, key] });
  assert.doesNotMatch(result.stdout, /skcue_|synthetic-value/);
});

test('does not submit a manually supplied legacy Key to the device metadata route', async () => {
  const result = await runLoginKeys(['--json'], {
    loadCredential: async () => ({ apiKey: 'sk-synthetic-previous-key', source: 'explicit' }),
    fetch: async () => assert.fail('wrong credential type'),
  });

  assert.equal(result.exitCode, 3);
  assert.equal(JSON.parse(result.stdout).error.code, 'device_credentials_required');
  assert.match(JSON.parse(result.stdout).error.message, /without CUE_API_KEY/);
});

test('fails closed if a list cursor loops', async () => {
  let calls = 0;
  const result = await runLoginKeys(['--json'], {
    loadCredential: async () => ({ apiKey }),
    fetch: async () => {
      calls += 1;
      return Response.json({ items: [], next_cursor: 'loop' });
    },
  });

  assert.equal(calls, 2);
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).error.code, 'invalid_response');
});

test('starts the normal device approval flow when only a legacy local Key is present', async () => {
  const pending = { status: 'authorization_pending', verification_url: 'https://cuecue.cn/a/device' };
  const result = await runLoginKeys(['--json'], {
    loadCredential: async () => ({ apiKey: 'sk-synthetic-legacy-key', source: 'legacy' }),
    authorize: async options => {
      assert.deepEqual(options, { json: true, deviceOnly: true });
      return { result: { exitCode: 0, stdout: JSON.stringify(pending) } };
    },
    fetch: async () => assert.fail('metadata must wait for approval'),
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), pending);
});

test('keeps reading key metadata until the service ends pagination', async () => {
  let page = 0;
  const result = await runLoginKeys(['--json'], {
    loadCredential: async () => ({ apiKey, source: 'system' }),
    fetch: async url => {
      assert.equal(url.searchParams.get('cursor'), page ? String(page) : null);
      page++;
      return Response.json({
        items: [{ id: 'key_' + page, name: null, created_at: null, last_used_at: null }],
        next_cursor: page < 21 ? String(page) : null,
      });
    },
  });
  assert.equal(page, 21);
  assert.equal(JSON.parse(result.stdout).items.length, 21);
});

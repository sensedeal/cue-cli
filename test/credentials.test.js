import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const longTermKey = 'sk-synthetic-1-1-0-key';
const oldAccess = 'wka_synthetic_access';
const oldRefresh = 'wkr_synthetic_refresh';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'cue-credential-fixture-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function credit(home, expectedKey, env = {}) {
  const code = `globalThis.fetch = async (url, options) => {
    if (!${Boolean(expectedKey)} || options.headers.authorization !== ${JSON.stringify(`Bearer ${expectedKey}`)}
      || url.href !== 'https://cuecue.cn/api/v1/cue/credits/balance') process.exit(97);
    return Response.json({ balance: '7', pools: { subscription: {balance: '7'}, permanent: {balance: '0'} }, as_of: '2026-01-01T00:00:00Z' });
  };`;
  const preload = `data:text/javascript,${encodeURIComponent(code)}`;
  return spawnSync(process.execPath, ['--import', preload, entry, 'credit', '--json'], {
    encoding: 'utf8',
    env: { CUE_HOME: home, ...env },
  });
}

test('reuses a same-environment 1.1.0 Key without changing either legacy file', (t) => {
  const home = fixture(t);
  const config = join(home, 'config.json');
  const oauth = join(home, 'credentials.json');
  const oldConfig = JSON.stringify({ api_key: longTermKey, base: 'https://cuecue.cn/a/api/' });
  const oldCredentials = JSON.stringify({ access_token: oldAccess, refresh_token: oldRefresh });
  writeFileSync(config, oldConfig, { mode: 0o600 });
  writeFileSync(oauth, oldCredentials, { mode: 0o600 });

  const result = credit(home, longTermKey);
  assert.equal(result.status, 0, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).balance, '7');
  assert.equal(readFileSync(config, 'utf8'), oldConfig);
  assert.equal(readFileSync(oauth, 'utf8'), oldCredentials);
});

test('accepts the legacy production /api base without rewriting the saved profile', t => {
  const home = fixture(t);
  const path = join(home, 'config.json');
  for (const base of ['https://cuecue.cn/api', 'https://cuecue.cn/api/']) {
    const raw = JSON.stringify({ api_key: longTermKey, base });
    writeFileSync(path, raw, { mode: 0o600 });
    assert.equal(credit(home, longTermKey).status, 0);
    assert.equal(readFileSync(path, 'utf8'), raw);
  }
  for (const base of ['https://dgts.cuecue.cn/api', 'http://cuecue.cn/api', 'https://cuecue.cn/api/other']) {
    writeFileSync(path, JSON.stringify({ api_key: longTermKey, base }), { mode: 0o600 });
    assert.equal(credit(home, undefined).status, 3);
  }
});

test('preserves the precedence of a supplied API Key', (t) => {
  const home = fixture(t);
  const explicitKey = 'sk-synthetic-explicit-key';
  writeFileSync(join(home, 'config.json'), JSON.stringify({ api_key: longTermKey }), { mode: 0o600 });

  const result = credit(home, explicitKey, { CUE_API_KEY: explicitKey });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).balance, '7');
});

test('rejects a Key bound to a different environment before contacting Cue', (t) => {
  const home = fixture(t);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ api_key: longTermKey, base: 'https://other.example/a/api' }), { mode: 0o600 });

  const result = credit(home, undefined);
  assert.equal(result.status, 3, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'unsupported_api_environment');
  assert.ok(!(result.stdout + result.stderr).includes(longTermKey));
});

test('does not send an explicit Key to Cue when the configured legacy API base differs', (t) => {
  const home = fixture(t);
  const result = credit(home, undefined, { CUE_API_KEY: longTermKey, CUE_API_BASE: 'https://other.example/a/api' });
  assert.equal(result.status, 3, result.stdout || result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'unsupported_api_environment');
});

test('does not forward or refresh the old OAuth credentials', (t) => {
  const home = fixture(t);
  const oauth = join(home, 'credentials.json');
  const oldCredentials = JSON.stringify({ access_token: oldAccess, refresh_token: oldRefresh });
  writeFileSync(oauth, oldCredentials, { mode: 0o600 });

  const result = credit(home, undefined);
  assert.equal(result.status, 3, result.stdout || result.stderr);
  const { error } = JSON.parse(result.stdout);
  assert.equal(error.code, 'legacy_oauth_requires_login');
  assert.match(error.message, /cue login/);
  assert.ok(!result.stdout.includes(oldAccess) && !result.stdout.includes(oldRefresh));
  assert.equal(readFileSync(oauth, 'utf8'), oldCredentials);
});

test('pending metadata authorization does not replace a working CLI credential', async t => {
  const { loadRuntimeCueCredential } = await import('../bin/credential-vault.js');
  const { runLoginKeys } = await import('../bin/login-keys.js');
  const env = { CUE_HOME: fixture(t) };
  const load = () => loadRuntimeCueCredential(env, async () => ({ read: async () => state }));
  let state = { session: { expiresAt: Date.now() + 60000 } };
  assert.equal((await load()).error.code, 'device_credentials_required');
  const config = join(env.CUE_HOME, 'config.json');
  writeFileSync(config, JSON.stringify({ api_key: longTermKey }), { mode: 0o600 });
  for (const expiresAt of [Date.now() + 60000, 1]) {
    state = { session: { expiresAt } };
    assert.deepEqual(await load(), { apiKey: longTermKey, source: 'legacy' });
    const pending = await runLoginKeys(['--json'], {
      loadCredential: load,
      authorize: async options => {
        assert.equal(options.deviceOnly, true);
        return { result: { exitCode: 0, stdout: 'pending' } };
      },
      fetch: async () => assert.fail('metadata must never receive the ordinary Key'),
    });
    assert.equal(pending.stdout, 'pending');
  }
  state = { apiKey: 'skcue_synthetic', expiresAt: 1 };
  assert.equal((await load()).error.code, 'device_credentials_required');
  state.expiresAt = Date.now() + 60000;
  assert.equal((await load()).source, 'system');
  state = { session: {} };
  writeFileSync(config, JSON.stringify({ api_key: longTermKey, base: 'https://wrong.invalid' }));
  assert.equal((await load()).error.code, 'unsupported_api_environment');
});

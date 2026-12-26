import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

import { loadRuntimeCueCredential } from '../bin/credential-vault.js';
import { runCredit } from '../bin/credit.js';
import { runLoginKeys } from '../bin/login-keys.js';
import { runLogin } from '../bin/login.js';
import { runQuestion } from '../bin/question.js';
import { runReader } from '../bin/reader.js';
import { runResearch } from '../bin/research.js';
import { runSearch } from '../bin/search.js';

const env = { CUE_HOME: '/cue-fixture-simulated-vault' };
const cause = Object.assign(new Error('User interaction is not allowed. private-sentinel'), { code: 'GenericFailure' });
const denied = Object.assign(new Error('private-wrapper', { cause }), { stage: 'read' });

for (const [name, command, args] of [
  ['credit', runCredit, []],
  ['credit usage', runCredit, ['usage', '--task', 'task_fixture']],
  ['reader', runReader, ['https://example.com/fixture']],
  ['reader resume', runReader, ['--task', 'task_fixture']],
  ['login keys', runLoginKeys, []],
  ['search', runSearch, ['fixture question']],
  ['research', runResearch, ['fixture question']],
  ['question', runQuestion, ['fixture question?']],
]) {
  test(name + ' returns the first vault read failure without starting authorization', async t => {
    const read = t.mock.fn(async () => { throw denied; });
    const openVault = async () => ({ read, access: action => action({ read }) });
    const fetch = t.mock.fn(async () => assert.fail('unexpected request'));
    const authorize = t.mock.fn(async () => ({ result: await runLogin([], { env, openVault, fetch }) }));
    const result = await command(args, {
      loadCredential: () => loadRuntimeCueCredential(env, openVault), authorize, fetch,
    });

    assert.equal(result.exitCode, 3);
    assert.equal(read.mock.callCount(), 1);
    assert.equal(authorize.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
    assert.match(result.stderr, /read, interaction_not_allowed/);
    assert.match(result.stderr, /CUE_API_KEY/);
    assert.doesNotMatch(result.stderr, /private-|User interaction is not allowed/);
  });
}

test('distinguishes a blocked store from an empty store without exposing the cause', async () => {
  const load = read => loadRuntimeCueCredential(env, async () => ({ read }));
  const blocked = await load(async () => { throw denied; });
  assert.equal(blocked.error.code, 'secure_store_unavailable');
  assert.deepEqual(Object.keys(blocked.error).sort(), ['code', 'message']);
  assert.equal((await load(async () => undefined)).error.code, 'missing_credentials');
});

test('keeps explicit, device and saved Key priority when the store cannot prompt', async t => {
  const openVault = t.mock.fn(async () => ({ read: async () => { throw denied; } }));
  const load = options => loadRuntimeCueCredential({ ...env, ...options }, openVault);
  assert.deepEqual(await load({ CUE_API_KEY: 'sk-fixture' }), { apiKey: 'sk-fixture', source: 'explicit' });
  assert.equal((await load({ CUE_API_BASE: 'https://other.invalid' })).error.code, 'unsupported_api_environment');
  assert.equal(openVault.mock.callCount(), 0);

  let profile = { api_key: 'sk-saved-fixture' };
  const mock = t.mock.method(fs, 'readFileSync', () => JSON.stringify(profile));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const state = { apiKey: 'skcue_fixture', expiresAt: Date.now() + 60000 };
  assert.equal((await loadRuntimeCueCredential(env, async () => ({ read: async () => state }))).source, 'system');
  assert.deepEqual(await load(), { apiKey: profile.api_key, source: 'legacy' });
  profile = { ...profile, base: 'https://other.invalid' };
  assert.equal((await load()).error.code, 'unsupported_api_environment');
  profile = { api_key: 'wka_synthetic' };
  assert.equal((await load()).error.code, 'legacy_oauth_requires_login');
});

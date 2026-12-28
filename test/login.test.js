import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runLogin } from '../bin/login.js';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const device = {
  device_code: 'cue_private_proof',
  user_code: 'WDJB-MJHT',
  verification_uri: 'https://cuecue.cn/a/device',
  verification_uri_complete: 'https://cuecue.cn/a/device?user_code=WDJB-MJHT',
  token_endpoint: 'https://cuecue.cn/a/api/cli/device/token',
  interval: 3,
  expires_in: 30,
};
const key = 'skcue_private_issued_key';

test('offers offline login Usage in the public entrypoint', () => {
  const result = spawnSync(process.execPath, [entry, 'login', '--help'], { encoding: 'utf8', env: {} });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cue login \[--json\]/);
});

test('reopens the pending secure state and saves the Cue Key without displaying it', async () => {
  let now = 0;
  let saved;
  const calls = [];
  const env = { CUE_HOME: '/cue-fixture-simulated-vault' };
  const openVault = async () => ({
    access: async (action) => action({
      read: async () => saved,
      write: async (value) => { saved = structuredClone(value); },
      clear: async () => { saved = undefined; },
    }),
  });
  const options = {
    env,
    now: () => now,
    openVault,
    fetch: async (url, request) => {
      calls.push(url.pathname);
      if (url.pathname.endsWith('/code')) return Response.json(device);
      assert.equal(JSON.parse(request.body).device_code, device.device_code);
      if (now === 3000) return Response.json({ error: 'authorization_pending' }, { status: 400 });
      return Response.json({ access_token: key, token_type: 'Bearer', expires_in: 60, scope: 'cue:task' });
    },
  };

  const first = await runLogin(['--json'], options);
  const pending = JSON.parse(first.stdout);
  assert.equal(first.exitCode, 0);
  assert.equal(pending.status, 'authorization_pending');
  assert.equal(pending.verification_url, device.verification_uri_complete);
  assert.equal(typeof pending.interaction_id, 'string');
  assert.ok(!first.stdout.includes(device.device_code));

  now = 3000;
  const second = await runLogin(['--json'], options);
  assert.equal(JSON.parse(second.stdout).interaction_id, pending.interaction_id);

  now = 6000;
  const approved = await runLogin(['--json'], options);
  const output = JSON.parse(approved.stdout);
  assert.equal(approved.exitCode, 0);
  assert.equal(output.status, 'valid');
  assert.equal(output.credential_source, 'system');
  assert.ok(!approved.stdout.includes(key));
  assert.deepEqual(saved, { apiKey: key, expiresAt: 66000 });
  assert.deepEqual(calls, ['/a/api/cli/device/code', '/a/api/cli/device/token', '/a/api/cli/device/token']);
});

test('reports an unavailable system credential store before requesting an authorization', async () => {
  const result = await runLogin(['--json'], {
    env: { CUE_HOME: '/cue-fixture-simulated-vault' },
    openVault: async () => { throw new Error('unavailable'); },
    fetch: async () => assert.fail('must not request an authorization without secure storage'),
  });

  assert.equal(result.exitCode, 3);
  assert.equal(JSON.parse(result.stdout).error.code, 'secure_store_unavailable');
});

test('checks an explicit existing Key without requesting a device code or opening the store', async () => {
  const result = await runLogin(['--json'], {
    env: { CUE_API_KEY: 'sk-synthetic-existing' },
    openVault: async () => assert.fail('must not open the store'),
    fetch: async (url, request) => {
      assert.equal(url.pathname, '/api/v1/cue/credits/balance');
      assert.equal(request.headers.authorization, 'Bearer sk-synthetic-existing');
      return Response.json({ balance: '0', pools: { subscription: { balance: '0' }, permanent: { balance: '0' } }, as_of: '2026-01-01T00:00:00Z' });
    },
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout), { status: 'valid', credential_source: 'explicit' });
});

for (const { ttl, code, message, tokenPolls } of [
  { ttl: 180, code: 0, message: 'Cue authorization is valid.', tokenPolls: 1 },
  { ttl: 30, code: 1, message: 'The device authorization expired.', tokenPolls: 0 },
]) {
  test('interactive login follows the server expiry with a ' + ttl + ' second device session', async () => {
    let saved;
    let checksAfterPrompt = 0;
    let prompted = false;
    const calls = [];
    const result = await runLogin([], {
      env: { CUE_HOME: '/cue-fixture-simulated-vault' },
      now: () => (prompted && ++checksAfterPrompt > 1 ? 65000 : 0),
      wait: async () => {},
      onPending: pending => {
        assert.equal(pending.verification_url, device.verification_uri_complete);
        assert.equal(pending.user_code, device.user_code);
        assert.ok(!JSON.stringify(pending).includes(device.device_code));
        prompted = true;
      },
      openVault: async () => ({
        access: async action => action({
          read: async () => saved,
          write: async value => { saved = structuredClone(value); },
          clear: async () => { saved = undefined; },
        }),
      }),
      fetch: async url => {
        calls.push(url.pathname);
        if (url.pathname.endsWith('/code')) return Response.json({ ...device, expires_in: ttl });
        return Response.json({ access_token: key, token_type: 'Bearer', expires_in: 60, scope: 'cue:task' });
      },
    });

    assert.equal(result.exitCode, code);
    assert.ok((result.stdout ?? result.stderr).includes(message));
    assert.equal(calls.filter(path => path.endsWith('/token')).length, tokenPolls);
    if (tokenPolls) assert.equal(saved.apiKey, key);
    else assert.equal(saved, undefined);
  });
}

function deviceFixture() {
  let saved;
  let time = 100;
  const calls = [];
  const urls = [];
  const store = {
    read: async () => saved,
    write: async state => { saved = structuredClone(state); },
    clear: async () => { saved = undefined; },
  };
  const options = {
    env: { CUE_HOME: '/cue-fixture-simulated-vault' },
    now: () => time, wait: async ms => { time += ms; },
    printUrl: url => urls.push(url),
    openVault: async () => ({ read: store.read, access: action => action(store) }),
    fetch: async (url, request) => {
      calls.push(url.pathname);
      if (url.pathname.endsWith('/code')) return Response.json(device);
      if (url.pathname.endsWith('/token')) {
        return Response.json({ access_token: key, scope: 'cue:task', token_type: 'Bearer', expires_in: 60 });
      }
      assert.equal(url.href, 'https://cuecue.cn/a/api/cli/device/revoke');
      assert.equal(request.redirect, 'error');
      assert.deepEqual(JSON.parse(request.body), { token: key });
      return Response.json({});
    },
  };
  return { calls, urls, options, store };
}

test('wait authorizes once, status only reads, logout revokes the same device once', async () => {
  const { options, urls, calls } = deviceFixture();
  const login = await runLogin(['--wait'], options);
  assert.equal(login.exitCode, 0);
  assert.deepEqual(urls, [device.verification_uri_complete]);
  assert.ok(!JSON.stringify(login).includes(key));
  for (let i = 0; i < 2; i++) {
    const status = await runLogin(['status', '--json'], options);
    assert.deepEqual(JSON.parse(status.stdout), { status: 'configured', credential_source: 'system' });
  }
  for (let i = 0; i < 2; i++) {
    const logout = await runLogin(['logout', '--json'], options);
    assert.deepEqual(JSON.parse(logout.stdout), { status: 'signed_out' });
  }
  assert.equal((await runLogin(['status'], options)).exitCode, 3);
  assert.deepEqual(calls, ['code', 'token', 'revoke'].map(x => '/a/api/cli/device/' + x));
});

test('logout while waiting does not poll the canceled session or create another authorization', async () => {
  const { options, calls } = deviceFixture();
  const wait = async () => {
    const status = await runLogin(['status', '--json'], options);
    assert.equal(status.exitCode, 3);
    assert.equal(JSON.parse(status.stdout).error.code, 'authorization_pending');
    assert.ok(!status.stdout.includes(device.user_code));
    await runLogin(['logout'], options);
  };
  const result = await runLogin(['--wait'], { ...options, wait });
  assert.equal(result.exitCode, 1);
  assert.deepEqual(calls, ['/a/api/cli/device/code']);
});

test('a network failure keeps the original device credential for revocation retry', async () => {
  const { options, store } = deviceFixture();
  await runLogin(['--wait'], options);
  const failed = await runLogin(['logout', '--json'], { ...options, fetch: async () => { throw new Error(key); } });
  assert.equal(JSON.parse(failed.stdout).error.code, 'revocation_failed');
  assert.ok(!failed.stdout.includes(key));
  assert.equal((await store.read()).apiKey, key);
  assert.equal((await runLogin(['logout'], options)).exitCode, 0);
});

test('external API keys are neither revoked nor printed', async () => {
  const { calls, options } = deviceFixture();
  options.env.CUE_API_KEY = 'synthetic-user-key';
  const first = await runLogin(['status', '--json'], options);
  assert.equal(JSON.parse(first.stdout).credential_source, 'explicit');
  assert.equal((await runLogin(['logout'], options)).exitCode, 0);
  assert.deepEqual(await runLogin(['status', '--json'], options), first);
  assert.deepEqual(calls, []);
});

test('login status reports the store stage without exposing internal errors', async () => {
  const { options } = deviceFixture();
  options.openVault = async () => ({ read: async () => { throw Object.assign(new Error(key), { stage: 'read' }); } });
  const status = await runLogin(['status', '--json'], options);
  assert.equal(status.exitCode, 3);
  assert.match(status.stdout, /secure_store_unavailable/);
  assert.match(status.stdout, /\(read\)/);
  assert.ok(!status.stdout.includes(key));
  assert.equal((await runLogin(['--json', '--wait'], options)).exitCode, 2);
});

for (const [reason, detail] of [
  ['Unable to obtain authorization for this operation.', 'access_denied'],
  ['Unknown native write error.', 'GenericFailure'],
]) test(`explains vault write recovery without exposing private details or a URL (${detail})`, async () => {
  const cause = Object.assign(new Error('Platform failure: ' + reason + key), {
    code: 'GenericFailure',
  });
  for (const args of [['--wait'], ['--json']]) {
    const result = await runLogin(args, {
      env: { CUE_HOME: '/cue-fixture-simulated-vault' },
      fetch: async () => Response.json(device),
      printUrl: () => assert.fail('must not show a link before saving the session'),
      openVault: async () => ({ access: fn => fn({
        read: async () => undefined,
        write: async () => { throw Object.assign(new Error(key), { stage: 'write', cause }); },
      }) }),
    });
    assert.equal(result.exitCode, 3);
    if (result.stdout) assert.equal(JSON.parse(result.stdout).error.code, 'secure_store_unavailable');
    assert.ok((result.stderr ?? result.stdout).includes('write, ' + detail));
    assert.match(result.stderr ?? result.stdout, /cue login --wait/);
    assert.match(result.stderr ?? result.stdout, /cue login status/);
    for (const value of [key, device.user_code, device.device_code, 'Platform failure']) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
  }
});

test('unknown credential exceptions cannot inject diagnostic labels', async () => {
  const result = await runLogin(['--json'], {
    env: { CUE_HOME: '/cue-fixture-simulated-vault' },
    openVault: async () => { throw { stage: key, code: key, cause: { code: key, message: key } }; },
  });
  assert.ok(!result.stdout.includes(key));
  assert.match(JSON.parse(result.stdout).error.message, /\(open\)/);
});

test('noninteractive credential store failures explain recovery without leaking native details', async () => {
  const cause = Object.assign(new Error('Platform failure: User interaction is not allowed. ' + key), {
    code: 'GenericFailure',
  });
  for (const stage of ['read', 'write']) {
    const fail = async () => { throw Object.assign(new Error(key), { stage, cause }); };
    const result = await runLogin(['--json'], {
      env: { CUE_HOME: '/cue-fixture-simulated-vault' },
      fetch: async () => Response.json(device),
      printUrl: () => assert.fail('must not print the authorization link'),
      openVault: async () => ({ access: fn => fn({
        read: stage === 'read' ? fail : async () => undefined,
        write: fail,
      }) }),
    });
    assert.equal(result.exitCode, 3);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.code, 'secure_store_unavailable');
    assert.ok(error.message.includes(stage + ', interaction_not_allowed'));
    assert.match(error.message, /CUE_API_KEY/);
    for (const value of [key, device.user_code, device.device_code, 'Platform failure']) {
      assert.ok(!JSON.stringify(result).includes(value));
    }
  }
});

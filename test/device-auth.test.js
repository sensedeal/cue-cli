import assert from 'node:assert/strict';
import { test } from 'node:test';

import { describeDeviceAuthorization, pollDeviceAuthorization, startDeviceAuthorization } from '../bin/device-auth.js';

const origin = 'https://cuecue.cn';
const startPath = '/a/api/cli/device/code';
const tokenPath = '/a/api/cli/device/token';
const device = {
  device_code: 'cue_fixture_device_code',
  user_code: 'WDJB-MJHT',
  verification_uri: `${origin}/a/device`,
  verification_uri_complete: `${origin}/a/device?user_code=WDJB-MJHT`,
  token_endpoint: `${origin}${tokenPath}`,
  expires_in: 30,
  interval: 3,
};
const registrationParam = '&tenant_device_registration=1';
const registrationDevice = {
  ...device,
  tenant_device_registration: true,
  verification_uri_complete: device.verification_uri_complete + registrationParam,
};

test('starts a Cue-scoped device flow and separates the browser presentation from private state', async () => {
  const result = await startDeviceAuthorization({
    now: () => 0,
    fetch: async (url, options) => {
      assert.equal(url.href, `${origin}${startPath}`);
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(JSON.parse(options.body), { client_id: 'cue-cli-tasks', scope: 'cue:task' });
      return Response.json(device);
    },
  });

  assert.equal(result.status, 'authorization_pending');
  assert.deepEqual(describeDeviceAuthorization(result.session), {
    status: 'authorization_pending',
    verification_url: device.verification_uri_complete,
    user_code: device.user_code,
    expires_at: '1970-01-01T00:00:30.000Z',
  });
});

test('rejects unexpected browser and token destinations and a non-Cue device code', async () => {
  for (const changes of [
    { verification_uri_complete: 'https://other.example/a/device?user_code=WDJB-MJHT' },
    { verification_uri_complete: `${device.verification_uri_complete}&device_code=${device.device_code}` },
    { token_endpoint: 'https://other.example/a/api/cli/device/token' },
    { device_code: 'legacy_grant' },
  ]) {
    const result = await startDeviceAuthorization({ fetch: async () => Response.json({ ...device, ...changes }) });
    assert.deepEqual(result, { status: 'invalid_response' });
  }
});

test('presents the same-origin registration link and polls the original device endpoint', async () => {
  const result = await startDeviceAuthorization({ now: () => 0, fetch: async () => Response.json(registrationDevice) });
  assert.equal(result.status, 'authorization_pending');
  assert.deepEqual(describeDeviceAuthorization(result.session), {
    status: 'authorization_pending',
    verification_url: registrationDevice.verification_uri_complete,
    user_code: device.user_code,
    expires_at: '1970-01-01T00:00:30.000Z',
  });
  const authorized = await pollDeviceAuthorization(result.session, {
    now: () => 3000,
    fetch: async (url, request) => {
      assert.equal(url.href, `${origin}${tokenPath}`);
      assert.equal(request.redirect, 'error');
      assert.deepEqual(JSON.parse(request.body), {
        client_id: 'cue-cli-tasks', device_code: device.device_code,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      return Response.json({ access_token: 'skcue_synthetic_registration', scope: 'cue:task', token_type: 'Bearer', expires_in: 60 });
    },
  });
  assert.deepEqual(authorized, { status: 'authorized', apiKey: 'skcue_synthetic_registration', expiresAt: 63000 });
});

test('accepts the ordinary verification link when the registration flag is false', async () => {
  const result = await startDeviceAuthorization({
    fetch: async () => Response.json({ ...device, tenant_device_registration: false }),
  });
  assert.equal(result.status, 'authorization_pending');
  assert.equal(describeDeviceAuthorization(result.session).verification_url, device.verification_uri_complete);
});

test('rejects registration links outside the fixed flag and URL contract', async () => {
  const registrationUrl = registrationDevice.verification_uri_complete;
  const cases = [
    ['null flag', { ...device, tenant_device_registration: null }],
    ['numeric flag', { ...device, tenant_device_registration: 0 }],
    ['string flag', { ...registrationDevice, tenant_device_registration: 'true' }],
    ['false flag with registration parameter', { ...registrationDevice, tenant_device_registration: false }],
    ['missing flag with registration parameter', { ...device, verification_uri_complete: registrationUrl }],
    ['true flag without registration parameter', { ...device, tenant_device_registration: true }],
    ['wrong registration parameter value', { ...registrationDevice, verification_uri_complete: registrationUrl.replace(/=1$/, '=0') }],
    ['duplicate registration parameter', { ...registrationDevice, verification_uri_complete: registrationUrl + registrationParam }],
    ['duplicate user code', { ...registrationDevice, verification_uri_complete: registrationUrl + '&user_code=WDJB-MJHT' }],
    ['extra parameter', { ...registrationDevice, verification_uri_complete: registrationUrl + '&extra=1' }],
    ['different user code', { ...registrationDevice, verification_uri_complete: registrationUrl.replace('WDJB-MJHT', 'WDJB-MJHA') }],
    ['different registration host', { ...registrationDevice, verification_uri_complete: registrationUrl.replace(origin, 'https://other.example') }],
    ['different verification page', { ...registrationDevice, verification_uri: `${origin}/another`, verification_uri_complete: registrationUrl.replace('/a/device', '/another') }],
    ['non-HTTPS link', { ...registrationDevice, verification_uri_complete: registrationUrl.replace('https:', 'http:') }],
    ['different token endpoint', { ...registrationDevice, token_endpoint: `${origin}/unexpected/token` }],
  ];
  for (const [label, response] of cases) {
    const result = await startDeviceAuthorization({ fetch: async () => Response.json(response) });
    assert.deepEqual(result, { status: 'invalid_response' }, label);
  }
});

test('keeps device requests pinned and rejects redirect responses', async () => {
  const calls = [];
  const fetch = async (url, request) => {
    calls.push([url.href, request.redirect]);
    return Response.redirect('https://other.example/device');
  };
  assert.deepEqual(await startDeviceAuthorization({ fetch }), { status: 'unavailable' });
  const { session } = await startDeviceAuthorization({ now: () => 0, fetch: async () => Response.json(device) });
  assert.deepEqual(await pollDeviceAuthorization(session, { now: () => 3000, fetch }), { status: 'unavailable' });
  assert.deepEqual(calls, [[`${origin}${startPath}`, 'error'], [`${origin}${tokenPath}`, 'error']]);
});

test('honors the interval and slow_down, then exchanges the same code for a scoped Cue Key', async () => {
  const { session } = await startDeviceAuthorization({ now: () => 0, fetch: async () => Response.json(device) });
  const calls = [];
  const key = 'skcue_synthetic_key';
  const options = (now) => ({
    now: () => now,
    fetch: async (url, request) => {
      assert.equal(url.href, `${origin}${tokenPath}`);
      assert.equal(request.redirect, 'error');
      calls.push(JSON.parse(request.body));
      if (calls.length === 1) return Response.json({ error: 'slow_down' }, { status: 400 });
      return Response.json({ access_token: key, scope: 'cue:task', token_type: 'Bearer', expires_in: 60 });
    },
  });

  assert.equal((await pollDeviceAuthorization(session, options(2999))).status, 'authorization_pending');
  assert.equal(calls.length, 0);
  const delayed = await pollDeviceAuthorization(session, options(3000));
  assert.equal(delayed.status, 'authorization_pending');
  assert.equal((await pollDeviceAuthorization(delayed.session, options(10999))).status, 'authorization_pending');
  assert.equal(calls.length, 1);
  const result = await pollDeviceAuthorization(delayed.session, options(11000));
  assert.deepEqual(result, { status: 'authorized', apiKey: key, expiresAt: 71000 });
  assert.deepEqual(calls, Array(2).fill({
    client_id: 'cue-cli-tasks', device_code: device.device_code,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  }));
});

test('keeps the same authorization after a temporary failure and recognizes denial and expiry', async () => {
  const { session } = await startDeviceAuthorization({ now: () => 0, fetch: async () => Response.json(device) });
  const temporary = await pollDeviceAuthorization(session, {
    now: () => 3000,
    fetch: async () => Response.json({ error: 'temporarily_unavailable', error_description: device.device_code }, { status: 400 }),
  });
  assert.equal(temporary.status, 'authorization_pending');
  assert.equal(temporary.session.deviceCode, session.deviceCode);

  const denied = await pollDeviceAuthorization(temporary.session, {
    now: () => 6000,
    fetch: async () => Response.json({ error: 'access_denied', error_description: device.device_code }, { status: 400 }),
  });
  assert.deepEqual(denied, { status: 'access_denied' });
  const expired = await pollDeviceAuthorization(session, { now: () => 30000, fetch: async () => assert.fail('expired') });
  assert.deepEqual(expired, { status: 'expired_token' });
});

test('does not accept a WorkBuddy token or the wrong scope as a device Key', async () => {
  const { session } = await startDeviceAuthorization({ now: () => 0, fetch: async () => Response.json(device) });
  for (const response of [
    { access_token: 'wka_synthetic', scope: 'cue:task' },
    { access_token: 'skcue_synthetic', scope: 'mcp:invoke' },
  ]) {
    const result = await pollDeviceAuthorization(session, {
      now: () => 3000,
      fetch: async () => Response.json({ token_type: 'Bearer', expires_in: 60, ...response }),
    });
    assert.deepEqual(result, { status: 'invalid_response' });
  }
});

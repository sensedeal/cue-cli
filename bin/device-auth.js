import { apiBase } from './api.js';

const clientId = 'cue-cli-tasks';
const scope = 'cue:task';
const grantType = 'urn:ietf:params:oauth:grant-type:device_code';
const devicePage = new URL('/a/device', apiBase).href;
const deviceCodeUrl = new URL('/a/api/cli/device/code', apiBase).href;
const deviceTokenUrl = new URL('/a/api/cli/device/token', apiBase).href;
const registrationParam = '&tenant_device_registration=1';

function isUserCode(code) {
  return typeof code === 'string' && code.length === 9 && /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/.test(code);
}

function deviceVerificationUrl(userCode) {
  return `${devicePage}?user_code=${userCode}`;
}

export function isDeviceVerificationUrl(url, userCode) {
  if (!isUserCode(userCode)) return false;
  const base = deviceVerificationUrl(userCode);
  return url === base || url === base + registrationParam;
}

function isDuration(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 86400;
}

function isCredential(value, prefix) {
  return typeof value === 'string' && value.startsWith(prefix)
    && value.length > prefix.length && /^[a-z0-9_-]+$/i.test(value) && value.trim() === value;
}

async function post(request, endpoint, payload) {
  try {
    const response = await request(new URL(endpoint), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify(payload),
    });
    return { status: response.status, data: await response.json().catch(() => undefined) };
  } catch {
    return { status: 503 };
  }
}

export async function startDeviceAuthorization({ fetch: request = globalThis.fetch, now = Date.now } = {}) {
  const startedAt = now();
  const { status, data } = await post(request, deviceCodeUrl, { client_id: clientId, scope });
  if (status !== 200) return { status: 'unavailable' };

  const { device_code: deviceCode, user_code: userCode, expires_in: ttl, interval,
    tenant_device_registration: tenantRegistration } = data ?? {};
  if (!isCredential(deviceCode, 'cue_') || !isUserCode(userCode) || !isDuration(ttl) || !isDuration(interval)
    || (tenantRegistration !== undefined && typeof tenantRegistration !== 'boolean')) {
    return { status: 'invalid_response' };
  }

  const verificationUrl = deviceVerificationUrl(userCode) + (tenantRegistration === true ? registrationParam : '');
  if (data.verification_uri !== devicePage || data.verification_uri_complete !== verificationUrl
    || data.token_endpoint !== deviceTokenUrl) {
    return { status: 'invalid_response' };
  }

  return {
    status: 'authorization_pending',
    session: {
      deviceCode,
      userCode,
      verificationUrl,
      expiresAt: startedAt + ttl * 1000,
      intervalMs: interval * 1000,
      nextPollAt: now() + interval * 1000,
    },
  };
}

export function describeDeviceAuthorization(session) {
  return {
    status: 'authorization_pending',
    verification_url: session.verificationUrl,
    user_code: session.userCode,
    expires_at: new Date(session.expiresAt).toISOString(),
  };
}

export async function pollDeviceAuthorization(session, { fetch: request = globalThis.fetch, now = Date.now } = {}) {
  const startedAt = now();
  if (startedAt >= session.expiresAt) return { status: 'expired_token' };
  if (startedAt < session.nextPollAt) return { status: 'authorization_pending', session };

  const { status, data } = await post(request, deviceTokenUrl, {
    grant_type: grantType, client_id: clientId, device_code: session.deviceCode,
  });
  if (status === 200) {
    if (data?.scope !== scope || data.token_type !== 'Bearer' || data.refresh_token !== undefined
      || !isCredential(data.access_token, 'skcue_') || !isDuration(data.expires_in)) {
      return { status: 'invalid_response' };
    }
    return { status: 'authorized', apiKey: data.access_token, expiresAt: startedAt + data.expires_in * 1000 };
  }

  const pollError = status === 400 ? data?.error : undefined;
  if (['access_denied', 'expired_token', 'invalid_grant'].includes(pollError)) return { status: pollError };
  if (status === 429 || status >= 500 || ['authorization_pending', 'slow_down', 'temporarily_unavailable'].includes(pollError)) {
    const intervalMs = session.intervalMs + (pollError === 'slow_down' ? 5000 : 0);
    return { status: 'authorization_pending', session: { ...session, intervalMs, nextPollAt: now() + intervalMs } };
  }
  return { status: 'unavailable' };
}

export async function revokeDeviceKey(token, request) {
  if (!isCredential(token, 'skcue_')) return false;
  const response = await post(request, new URL('/a/api/cli/device/revoke', apiBase), { token });
  return response.status === 200 && response.data?.constructor === Object;
}

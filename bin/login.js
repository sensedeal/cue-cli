import { zh } from './locale.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { failure } from './api.js';
import { loadRuntimeCueCredential, openCueVault, usableDeviceCredential } from './credential-vault.js';
import { loadCueCredential } from './credentials.js';
import { runCredit } from './credit.js';
import { describeDeviceAuthorization, pollDeviceAuthorization, startDeviceAuthorization } from './device-auth.js';

const usage = zh ? `用法:
  cue login [--json]
  cue login keys [--json]

运行 cue login，扫码或打开链接授权。脚本可使用环境变量 CUE_API_KEY。
--json 返回授权状态。授权后再次运行 cue login --json 完成登录。
-h, --help  显示帮助。` : `Usage:
  cue login [--json]
  cue login keys [--json]

Options:
  -h, --help  Show this help.
  --json      Return one status object. Run cue login --json again after approving.`;

const messages = {
  access_denied: [3, 'Cue device authorization was denied.'],
  expired_token: [1, 'The device authorization expired. Run cue login to start again.'],
  invalid_grant: [1, 'The device authorization is no longer available. Run cue login to start again.'],
  invalid_response: [1, 'Cue returned an invalid authorization response.'],
  unavailable: [1, 'Cue authorization is temporarily unavailable.'],
  secure_store_unavailable: [3, 'Unlock the system credential store, or configure an existing Cue API Key.'],
};

async function validateCredential(apiKey, source, request) {
  const result = await runCredit(['--json'], { apiKey, fetch: request });
  if (result.exitCode === 0) return { status: 'valid', credential_source: source };
  return { status: 'error', error: JSON.parse(result.stdout).error, exitCode: result.exitCode };
}

async function stepLogin({ read, write, clear }, legacy, request, now) {
  const current = await read();
  if (usableDeviceCredential(current, now())) {
    const validated = await validateCredential(current.apiKey, 'system', request);
    if (validated.error?.code !== 'invalid_credentials') return validated;
  }
  if (legacy.apiKey && !current?.apiKey && !current?.session) {
    const validated = await validateCredential(legacy.apiKey, 'legacy', request);
    if (validated.error?.code !== 'invalid_credentials') return validated;
  }
  if (legacy.error?.code === 'unsupported_api_environment') return { status: 'error', exitCode: 3, error: legacy.error };

  const options = { fetch: request, now };
  const result = current?.session
    ? await pollDeviceAuthorization(current.session, options)
    : await startDeviceAuthorization(options);
  if (result.status === 'authorization_pending') {
    const interactionId = current?.interactionId ?? randomUUID();
    await write({ session: result.session, interactionId });
    return { ...result, interactionId };
  }
  if (result.status === 'authorized') {
    await write({ apiKey: result.apiKey, expiresAt: result.expiresAt });
    return { status: 'valid', credential_source: 'system' };
  }
  if (['access_denied', 'expired_token', 'invalid_grant'].includes(result.status)) await clear();
  return result;
}

function showStatus(result, json) {
  if (result.status === 'valid') {
    return { authorized: true, exitCode: 0, stdout: json ? JSON.stringify(result) : 'Cue authorization is valid.' };
  }
  if (result.status === 'authorization_pending') {
    const pending = { ...describeDeviceAuthorization(result.session), interaction_id: result.interactionId };
    return { exitCode: 0, stdout: json ? JSON.stringify(pending)
      : `Open ${pending.verification_url}\nUser code: ${pending.user_code}\nAfter approving, run cue login to finish.` };
  }
  if (result.status === 'error') {
    const { code, message, retryable } = result.error;
    return failure(json, result.exitCode, code, message, retryable);
  }
  const [exitCode, message] = messages[result.status] ?? messages.unavailable;
  return failure(json, exitCode, result.status, message, result.status === 'unavailable');
}

export async function runLogin(args, {
  env = process.env, openVault = openCueVault, fetch: request = globalThis.fetch, now = Date.now, wait = delay,
  onPending, deviceOnly = false,
} = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } } }));
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue login --help.');
  }
  const { help, json } = values;
  if (help) return { exitCode: 0, stdout: usage };

  const legacy = loadCueCredential(env);
  if (env.CUE_API_KEY?.trim()) {
    if (legacy.error?.code === 'legacy_oauth_requires_login') {
      return failure(json, 3, legacy.error.code, 'Remove the older OAuth token from CUE_API_KEY, then run cue login.');
    }
    if (legacy.error) return failure(json, 3, legacy.error.code, legacy.error.message);
    return showStatus(await validateCredential(legacy.apiKey, 'explicit', request), json);
  }
  if (legacy.error?.code === 'unsupported_api_environment') {
    return failure(json, 3, legacy.error.code, legacy.error.message);
  }

  let vault;
  try {
    vault = await openVault(env);
  } catch {
    if (legacy.apiKey && !deviceOnly) return showStatus(await validateCredential(legacy.apiKey, 'legacy', request), json);
    return showStatus({ status: 'secure_store_unavailable' }, json);
  }
  try {
    const step = () => vault.access(store => stepLogin(store, deviceOnly ? {} : legacy, request, now));
    let result = await step();
    if (result.status === 'authorization_pending' && !json && onPending) {
      onPending(describeDeviceAuthorization(result.session));
      while (result.status === 'authorization_pending') {
        const next = Math.min(result.session.nextPollAt, result.session.expiresAt);
        await wait(Math.max(0, next - now()));
        result = await step();
      }
    }
    return showStatus(result, json);
  } catch (error) {
    if (error?.code === 'ELOCKED') {
      return failure(json, 1, 'login_busy', 'Cue is already checking this authorization. Run cue login again shortly.', true);
    }
    return showStatus({ status: 'secure_store_unavailable' }, json);
  }
}

export async function authorizeTask({ json, noWait, onPending, deviceOnly }) {
  const result = await runLogin(json ? ['--json'] : [], { onPending: noWait ? undefined : onPending, deviceOnly });
  if (!result.authorized) return { result };

  const credential = await loadRuntimeCueCredential(process.env);
  if (credential.error) {
    return { result: failure(json, 3, credential.error.code, credential.error.message) };
  }
  return credential;
}

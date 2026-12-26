import { zh } from './locale.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { failure } from './api.js';
import { loadRuntimeCueCredential, openCueVault, usableDeviceCredential } from './credential-vault.js';
import { loadCueCredential } from './credentials.js';
import { runCredit } from './credit.js';
import { describeDeviceAuthorization, pollDeviceAuthorization, revokeDeviceKey, startDeviceAuthorization } from './device-auth.js';

const usage = zh ? `用法:
  cue login [--json]
  cue login --wait
  cue login status [--json]
  cue login logout [--json]
  cue login keys [--json]

运行 cue login，扫码或打开链接授权。脚本可使用环境变量 CUE_API_KEY。
status  只读检查本地登录态。
logout  撤销当前配置的设备凭据，保留独立 API Key。
--wait  输出授权链接并等待授权完成。
--json 返回授权状态。授权后再次运行 cue login --json 完成登录。
-h, --help  显示帮助。` : `Usage:
  cue login [--json]
  cue login --wait
  cue login status [--json]
  cue login logout [--json]
  cue login keys [--json]

  status      Check local credentials without starting sign-in.
  logout      Revoke this profile’s device credential. Keep independent API Keys.

Options:
  --wait      Print the verification URL and wait for approval.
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

async function stepLogin({ read, write, clear }, legacy, request, now, interactionId) {
  const current = await read();
  if (interactionId && !current?.apiKey && current?.interactionId !== interactionId) {
    return { status: 'invalid_grant' };
  }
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

function storageError(json, error) {
  const stage = ['profile', 'lock', 'read', 'write', 'clear'].includes(error?.stage) ? error.stage : 'open';
  // Only report known categories. Native errors can contain paths or credentials.
  const reason = error?.cause ?? error;
  if (reason?.code === 'GenericFailure' && /user interaction is not allowed/i.test(reason.message)) {
    const guidance = zh
      ? '当前进程无法与系统凭据库交互。请在本机桌面解锁登录钥匙串后，使用相同配置重试。无人值守时可通过 CUE_API_KEY 提供已有的 API Key。'
      : 'The system credential store cannot prompt in this session. Unlock the login keychain on the desktop and retry with the same profile. For unattended use, supply an existing API key via CUE_API_KEY.';
    return failure(json, 3, 'secure_store_unavailable', guidance + ' (' + stage + ', interaction_not_allowed)');
  }
  const denied = ['EACCES', 'EPERM'].includes(reason?.code)
    || (reason?.code === 'GenericFailure' && /unable to obtain authorization|access denied/i.test(reason.message));
  const detail = denied ? 'access_denied'
    : ['EROFS', 'ENOSPC', 'ENOTDIR', 'ERR_DLOPEN_FAILED', 'GenericFailure'].includes(reason?.code)
      ? reason.code : '';
  const message = denied && stage === 'write'
    ? (zh ? '系统拒绝保存登录信息。请在可访问系统凭据库的终端使用相同配置运行 cue login，然后在原客户端运行 cue login status。'
      : 'The system denied saving sign-in information. Run cue login in a terminal with access to the credential store using the same profile, then run cue login status in the client.')
    : (zh ? '无法访问系统凭据存储，请检查当前用户权限。' : messages.secure_store_unavailable[1]);
  const diagnostic = [stage, detail].filter(Boolean).join(', ');
  return failure(json, 3, 'secure_store_unavailable', message + ' (' + diagnostic + ')');
}

async function localStatus(env, openVault, legacy, now, json) {
  let source;
  if (!env.CUE_API_KEY?.trim()) {
    try {
      const vault = await openVault(env, { readOnly: true });
      const state = await vault.read();
      if (usableDeviceCredential(state, now())) source = 'system';
      else if (state?.apiKey || (state?.session && !legacy.apiKey)) {
        const pending = state.session?.expiresAt > now();
        return failure(json, 3, pending ? 'authorization_pending' : 'expired_token',
          pending ? 'Waiting for device approval.' : messages.expired_token[1]);
      }
    } catch (error) {
      if (!legacy.apiKey) return storageError(json, error);
    }
  }
  source ??= legacy.source;
  if (!source) return failure(json, 3, legacy.error.code, legacy.error.message);
  const message = zh ? '本地凭据已配置。' : 'Local credential configured.';
  return { exitCode: 0, stdout: json ? JSON.stringify({ status: 'configured', credential_source: source }) : message };
}

async function logout(vault, request, json) {
  return vault.access(async ({ read, clear }) => {
    const state = await read();
    if (state?.apiKey && !await revokeDeviceKey(state.apiKey, request)) {
      return failure(json, 1, 'revocation_failed', 'Device sign-out was not confirmed. Retry cue login logout.', true);
    }
    if (state) await clear();
    const message = zh ? '设备授权已解除，独立 API Key 不受影响。' : 'Device signed out. Independent API Keys are unchanged.';
    return { exitCode: 0, stdout: json ? JSON.stringify({ status: 'signed_out' }) : message };
  });
}

export async function runLogin(args, {
  env = process.env, openVault = openCueVault, fetch: request = globalThis.fetch, now = Date.now, wait = delay,
  onPending, deviceOnly = false, printUrl = url => console.log(url),
} = {}) {
  const subcommand = ['status', 'logout'].includes(args[0]) ? args[0] : undefined;
  if (subcommand) args = args.slice(1);
  let values;
  try {
    ({ values } = parseArgs({ args, options: { wait: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } } }));
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue login --help.');
  }
  const { help, json } = values;
  if (help) return { exitCode: 0, stdout: usage };

  if (values.wait && (json || subcommand)) {
    return failure(json, 2, 'invalid_arguments', 'Use cue login --wait by itself.');
  }
  if (values.wait) onPending = pending => printUrl(pending.verification_url);
  const legacy = loadCueCredential(env);
  if (legacy.error?.code === 'unsupported_api_environment') {
    return failure(json, 3, legacy.error.code, legacy.error.message);
  }
  if (subcommand === 'status') return localStatus(env, openVault, legacy, now, json);
  if (subcommand !== 'logout' && env.CUE_API_KEY?.trim()) {
    if (legacy.error?.code === 'legacy_oauth_requires_login') {
      return failure(json, 3, legacy.error.code, 'Remove the older OAuth token from CUE_API_KEY, then run cue login.');
    }
    if (legacy.error) return failure(json, 3, legacy.error.code, legacy.error.message);
    return showStatus(await validateCredential(legacy.apiKey, 'explicit', request), json);
  }
  let vault;
  try {
    vault = await openVault(env);
  } catch (error) {
    if (!subcommand && legacy.apiKey && !deviceOnly) return showStatus(await validateCredential(legacy.apiKey, 'legacy', request), json);
    return storageError(json, error);
  }
  try {
    if (subcommand === 'logout') return await logout(vault, request, json);
    const step = id => vault.access(store => stepLogin(store, deviceOnly ? {} : legacy, request, now, id));
    let result = await step();
    if (result.status === 'authorization_pending' && !json && onPending) {
      onPending(describeDeviceAuthorization(result.session));
      while (result.status === 'authorization_pending') {
        const next = Math.min(result.session.nextPollAt, result.session.expiresAt);
        await wait(Math.max(0, next - now()));
        result = await step(result.interactionId);
      }
    }
    return showStatus(result, json);
  } catch (error) {
    if (error?.code === 'ELOCKED') {
      return failure(json, 1, 'login_busy', 'Cue is already checking this authorization. Run cue login again shortly.', true);
    }
    return storageError(json, error);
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

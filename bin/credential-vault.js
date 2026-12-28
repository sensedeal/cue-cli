import { lockFs } from './lock-fs.js';
import { stateTransaction } from './managed-state.js';
import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { apiBase } from './api.js';
import { zh } from './locale.js';
import { cueConfigDir, isCueEnvironmentSupported, loadCueCredential } from './credentials.js';

export function credentialStoreError(error) {
  const code = 'secure_store_unavailable';
  const stage = ['profile', 'lock', 'read', 'write', 'clear'].includes(error?.stage) ? error.stage : 'open';
  // Only report known categories. Native errors can contain paths or credentials.
  const reason = error?.cause ?? error;
  if (reason?.code === 'GenericFailure' && /user interaction is not allowed/i.test(reason.message)) {
    const guidance = zh
      ? '当前进程无法与系统凭据库交互。请在本机桌面解锁登录钥匙串后，使用相同配置重试。无人值守时可通过 CUE_API_KEY 提供已有的 API Key。'
      : 'The system credential store cannot prompt in this session. Unlock the login keychain on the desktop and retry with the same profile. For unattended use, supply an existing API key via CUE_API_KEY.';
    return { code, message: guidance + ' (' + stage + ', interaction_not_allowed)' };
  }
  const denied = ['EACCES', 'EPERM'].includes(reason?.code)
    || (reason?.code === 'GenericFailure' && /unable to obtain authorization|access denied/i.test(reason.message));
  const detail = denied ? 'access_denied'
    : ['EROFS', 'ENOSPC', 'ENOTDIR', 'ERR_DLOPEN_FAILED', 'GenericFailure'].includes(reason?.code)
      ? reason.code : '';
  const message = stage === 'write' && (denied || detail === 'GenericFailure')
    ? (zh ? '无法保存登录信息。请在本机桌面终端使用相同的 Cue 配置运行 cue login --wait，完成授权后回到原客户端运行 cue login status。'
      : 'Could not save sign-in information. Run cue login --wait in a desktop terminal with the same Cue profile, then run cue login status in the original client.')
    : (zh ? '无法访问系统凭据存储，请检查当前用户权限。' : 'Unlock the system credential store, or configure an existing Cue API Key.');
  const diagnostic = [stage, detail].filter(Boolean).join(', ');
  return { code, message: message + ' (' + diagnostic + ')' };
}

async function atStage(stage, action) {
  try {
    return await action();
  } catch (error) {
    if (error?.code === 'ELOCKED') throw error;
    throw Object.assign(new Error('Credential storage unavailable.', { cause: error }), { stage });
  }
}

export async function openCueVault(env, { readOnly = false } = {}) {
  const dir = cueConfigDir(env);
  const directory = await atStage('profile', async () => {
    if (!readOnly) await mkdir(dir, { recursive: true, mode: 0o700 });
    try {
      return await realpath(dir);
    } catch (error) {
      if (readOnly && error.code === 'ENOENT') return undefined;
      throw error;
    }
  });
  if (!directory) return { read: async () => undefined };
  const [{ AsyncEntry }, { default: lockfile }] = await Promise.all([
    import('@napi-rs/keyring'),
    import('proper-lockfile'),
  ]);
  const profile = createHash('sha256').update(JSON.stringify([apiBase, directory])).digest('hex');
  const entry = new AsyncEntry('Cue CLI', profile, { linux: { store: 'secret-service' } });

  const read = () => atStage('read', async () => {
    const password = await entry.getPassword();
    return password ? JSON.parse(password) : undefined;
  });

  return {
    read,
    async access(action) {
      const run = () => action({
        read,
        write: value => atStage('write', () => entry.setPassword(JSON.stringify(value))),
        clear: () => atStage('clear', () => entry.deletePassword()),
      });
      if (env.CUE_STATE_STORE === 'sqlite') {
        return stateTransaction(env, run, 'login');
      }
      const release = await atStage('lock', () => lockfile.lock(directory, {
        fs: lockFs(),
        lockfilePath: join(directory, '.cue-device-login.lock'),
        stale: 60000,
        update: 15000,
        retries: { retries: 3, minTimeout: 250, maxTimeout: 1000 },
      }));
      try {
        return await run();
      } finally {
        await atStage('lock', release);
      }
    },
  };
}

export function usableDeviceCredential(state, now) {
  return typeof state?.apiKey === 'string' && /^skcue_[a-z0-9_-]+$/i.test(state.apiKey)
    && Number.isSafeInteger(state.expiresAt) && state.expiresAt > now;
}

export async function loadRuntimeCueCredential(env, openVault = openCueVault) {
  if (env.CUE_API_KEY?.trim() || !isCueEnvironmentSupported(env)) return loadCueCredential(env);
  try {
    const vault = await openVault(env);
    const state = await vault.read();
    if (usableDeviceCredential(state, Date.now())) return { apiKey: state.apiKey, source: 'system' };
    // Pending Key management is not a credential. Leave the approval resumable.
    if (state?.session && !state.apiKey) {
      const saved = loadCueCredential(env);
      if (saved.apiKey || saved.error?.code === 'unsupported_api_environment') return saved;
    }
    if (state?.apiKey || state?.session) {
      return { error: { code: 'device_credentials_required', message: 'Run cue login to continue device authorization.' } };
    }
  } catch (error) {
    const saved = loadCueCredential(env);
    // A blocked store is not an empty store. Keep existing Key and environment decisions.
    return saved.error?.code === 'missing_credentials' ? { error: credentialStoreError(error) } : saved;
  }
  return loadCueCredential(env);
}

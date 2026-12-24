import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { apiBase } from './api.js';
import { cueConfigDir, isCueEnvironmentSupported, loadCueCredential } from './credentials.js';

export async function openCueVault(env) {
  const [{ AsyncEntry }, { default: lockfile }] = await Promise.all([
    import('@napi-rs/keyring'),
    import('proper-lockfile'),
  ]);
  const dir = cueConfigDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const directory = await realpath(dir);
  const profile = createHash('sha256').update(JSON.stringify([apiBase, directory])).digest('hex');
  const entry = new AsyncEntry('Cue CLI', profile, { linux: { store: 'secret-service' } });

  const read = async () => {
    const password = await entry.getPassword();
    return password ? JSON.parse(password) : undefined;
  };

  return {
    read,
    async access(action) {
      const release = await lockfile.lock(directory, {
        lockfilePath: join(directory, '.cue-device-login.lock'),
        stale: 60000,
        update: 15000,
        retries: { retries: 3, minTimeout: 250, maxTimeout: 1000 },
      });
      try {
        return await action({
          read,
          write: value => entry.setPassword(JSON.stringify(value)),
          clear: () => entry.deletePassword(),
        });
      } finally {
        await release();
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
  } catch {
    // A supplied or legacy Key can work on a host without a system store.
  }
  return loadCueCredential(env);
}

import { zh } from './locale.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { apiBase } from './api.js';

const supportedBases = new Set([
  apiBase.slice(0, -1),
  new URL('/a/api', apiBase).href,
  new URL('/api', apiBase).href,
]);

const missing = { code: 'missing_credentials', message: zh ? '请运行 cue login 登录，或设置 CUE_API_KEY 后重试。' : 'Run cue login or set CUE_API_KEY, then retry.' };
const wrongEnvironment = {
  code: 'unsupported_api_environment',
  message: 'The configured credential belongs to an API environment this Cue CLI does not support.',
};
const oldOAuth = {
  code: 'legacy_oauth_requires_login',
  message: 'Run cue login to authorize this Cue CLI installation.',
};

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function sameEnvironment(value) {
  if (value === undefined) return true;
  if (typeof value !== 'string') return false;
  const base = value.trim();
  return !base || supportedBases.has(base.replace(/\/+$/, ''));
}

export function isCueEnvironmentSupported(env) {
  return sameEnvironment(env.CUE_API_BASE);
}

export function cueConfigDir(env) {
  return text(env.CUE_HOME) || join(homedir(), '.cue');
}

function workBuddyToken(value) {
  return /^(wka_|wkr_)/.test(value);
}

function readJson(dir, filename) {
  try {
    return JSON.parse(readFileSync(join(dir, filename), 'utf8'));
  } catch {
    return undefined;
  }
}

export function loadCueCredential(env) {
  if (!isCueEnvironmentSupported(env)) return { error: wrongEnvironment };

  const explicitKey = text(env.CUE_API_KEY);
  if (explicitKey) {
    return workBuddyToken(explicitKey) ? { error: oldOAuth } : { apiKey: explicitKey, source: 'explicit' };
  }

  const dir = cueConfigDir(env);
  const config = readJson(dir, 'config.json');
  const oldKey = text(config?.api_key);
  if (oldKey && !workBuddyToken(oldKey)) {
    return sameEnvironment(config.base) ? { apiKey: oldKey, source: 'legacy' } : { error: wrongEnvironment };
  }

  const oldTokens = readJson(dir, 'credentials.json');
  const legacyOAuth = [oldKey, text(oldTokens?.access_token), text(oldTokens?.refresh_token)].some(workBuddyToken);
  return { error: legacyOAuth ? oldOAuth : missing };
}

export async function taskCredential({ apiKey, loadCredential, authorize, json, noWait, deviceOnly }) {
  const credential = await commandCredential(apiKey, loadCredential);
  const authorizationRequired = ['missing_credentials', 'device_credentials_required', 'legacy_oauth_requires_login'];
  if (authorize && (authorizationRequired.includes(credential.error?.code)
    || (deviceOnly && credential.source === 'legacy' && !isDeviceKey(credential.apiKey)))) {
    return authorize({ json, noWait, ...(deviceOnly && { deviceOnly }) });
  }
  return credential;
}

export function isDeviceKey(key) {
  return typeof key === 'string' && /^skcue_[a-zA-Z0-9_-]+$/.test(key);
}

export function deviceAuthorizationHint(source) {
  if (source === 'legacy') return ' Run cue login keys to authorize the same Cue account and list Key metadata.';
  return source === 'explicit'
    ? ' Open a shell without CUE_API_KEY, run cue login, and retry there with the same Cue account.'
    : '';
}

export function commandCredential(apiKey, loadCredential) {
  const key = text(apiKey);
  if (key) return { apiKey: key };
  return loadCredential?.() ?? { error: missing };
}

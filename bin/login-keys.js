import { zh } from './locale.js';
import { parseArgs } from 'node:util';

import { apiBase, failure } from './api.js';
import { deviceAuthorizationHint } from './credentials.js';

const usage = zh ? `用法:
  cue login keys [--json]

查看账号的 API Key 列表，不显示密钥原文。需要设备授权。
--json 返回密钥元数据。
-h, --help  显示帮助。` : `Usage:
  cue login keys [--json]

Options:
  -h, --help  Show this help.
  --json      Write one object containing the key metadata.`;

const deviceKey = /^skcue_[a-z0-9_-]+$/i;
const credentialPrefix = /^(skcue_|wka_|wkr_|sk-)/i;
const embeddedCredential = /(?:skcue_|wka_|wkr_|sk-)[a-z0-9_-]{24,}/gi;

function metadata(item, apiKey) {
  if (typeof item?.id !== 'string' || !item.id.trim()) return undefined;
  const { id, name = null, created_at = null, last_used_at = null } = item;
  if (name !== null && typeof name !== 'string') return undefined;
  if (![created_at, last_used_at].every(value => value === null
    || (typeof value === 'string' && Number.isFinite(Date.parse(value))))) return undefined;
  if (credentialPrefix.test(id) || id.includes(apiKey)) return undefined;
  return {
    id,
    name: name?.replaceAll(apiKey, '[redacted]').replace(embeddedCredential, '[redacted]') ?? null,
    created_at,
    last_used_at,
  };
}

function showKeys(items, json) {
  if (json) return { exitCode: 0, stdout: JSON.stringify({ items }) };
  if (!items.length) return { exitCode: 0, stdout: 'No Cue Keys found.' };
  const display = items.map(({ id, name, created_at, last_used_at }) => [
    `${name || 'Unnamed key'} (${id})`,
    created_at ? `Created: ${created_at}` : undefined,
    last_used_at ? `Last used: ${last_used_at}` : undefined,
  ].filter(Boolean).map(line => line.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')).join('\n'));
  return { exitCode: 0, stdout: display.join('\n\n') };
}

export async function runLoginKeys(args, { loadCredential, authorize, fetch: request = globalThis.fetch } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } } }));
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue login keys --help.');
  }
  const { help, json } = values;
  if (help) return { exitCode: 0, stdout: usage };

  let credential = await loadCredential?.();
  if (credential?.error?.code === 'unsupported_api_environment') {
    return failure(json, 3, credential.error.code, credential.error.message);
  }
  if (authorize && !deviceKey.test(credential?.apiKey ?? '') && credential?.source !== 'explicit') {
    credential = await authorize({ json, deviceOnly: true });
    if (credential.result) return credential.result;
  }
  const apiKey = credential?.apiKey ?? '';
  if (!deviceKey.test(apiKey)) {
    return failure(json, 3, 'device_credentials_required',
      'Use Cue device authorization to list Key metadata.' + deviceAuthorizationHint(credential?.source));
  }

  const invalid = () => failure(json, 1, 'invalid_response', 'Cue returned invalid Key metadata.');
  const items = [];
  const cursors = new Set();
  let cursor;
  try {
    for (let page = 0; page < 20; page += 1) {
      const url = new URL('keys', apiBase);
      if (cursor) url.searchParams.set('cursor', cursor);
      const response = await request(url, {
        method: 'GET',
        headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (response.status === 401 || response.status === 403) {
        return failure(json, 3, 'invalid_credentials', 'Cue device credentials are invalid or have insufficient access.');
      }
      if (!response.ok) {
        return failure(json, 1, 'unavailable', 'Cue Key metadata is unavailable.', response.status === 429 || response.status >= 500);
      }
      const data = await response.json().catch(() => undefined);
      if (!Array.isArray(data?.items)) return invalid();
      const entries = data.items.map(item => metadata(item, apiKey));
      if (entries.includes(undefined)) return invalid();
      items.push(...entries);

      cursor = data.next_cursor;
      if (cursor === undefined || cursor === null) return showKeys(items, json);
      if (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 1024 || cursors.has(cursor)
        || credentialPrefix.test(cursor) || cursor.includes(apiKey)) return invalid();
      cursors.add(cursor);
    }
  } catch {
    return failure(json, 1, 'unavailable', 'Cue Key metadata is unavailable.', true);
  }
  return failure(json, 1, 'response_limit', 'Cue returned too many pages of Key metadata.');
}

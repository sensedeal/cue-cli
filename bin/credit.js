import { zh } from './locale.js';
import { parseArgs } from 'node:util';

import { apiBase, failure, isTaskId } from './api.js';
import { commandCredential } from './credentials.js';

const usage = zh ? `用法:
  cue credit [--json]
  cue credit usage --task <ID> [--json]

查看积分余额。使用 usage --task 查询原任务的扣费状态和金额。
--json 返回一个 JSON 对象。待结算或暂不可查不代表免费。
-h, --help  显示帮助。` : `Usage:
  cue credit [--json]
  cue credit usage --task <ID> [--json]

Options:
  -h, --help  Show this help.
  --json      Write one JSON object to stdout.`;

const decimal = /^[0-9]+(?:\.[0-9]+)?(?![\s\S])/;

export function isCreditAmount(value) {
  return typeof value === 'string' && decimal.test(value);
}

function formatBalance(data) {
  const { balance, pools, as_of: asOf, scope } = data ?? {};
  const subscription = pools?.subscription?.balance;
  const permanent = pools?.permanent?.balance;
  const readAt = typeof asOf === 'string' ? Date.parse(asOf) : Number.NaN;

  if (![balance, subscription, permanent].every(isCreditAmount) || !Number.isFinite(readAt)) {
    return undefined;
  }

  if (zh) return [
    `可用积分：${balance}${scope === 'shared' ? '（共享钱包）' : ''}`,
    `订阅积分：${subscription}`,
    `永久积分：${permanent}`,
    `查询时间：${new Date(readAt).toISOString()}`,
  ].join('\n');
  return [
    `Available credits: ${balance}${scope === 'shared' ? ' (shared wallet)' : ''}`,
    `Subscription: ${subscription}`,
    `Permanent: ${permanent}`,
    `As of: ${new Date(readAt).toISOString()}`,
  ].join('\n');
}

function formatBilling(billing, kind) {
  const { status, credits_charged: charged } = billing ?? {};
  if (status === 'settled' && isCreditAmount(charged)) {
    return zh ? `已扣积分：${charged}` : `Credits charged: ${charged}`;
  }
  if (['pending', 'unavailable'].includes(status) && charged === undefined) {
    const subtotal = billing.credits_charged_so_far;
    if (status === 'pending' && kind === 'research' && typeof subtotal === 'string'
      && /^[0-9]+\.[0-9]{4}(?![\s\S])/.test(subtotal)) {
      return zh
        ? `积分：待结算\n已入账小计：${subtotal} 积分（非最终金额）`
        : `Credits: pending\nPosted subtotal: ${subtotal} credits (not final).`;
    }
    if (zh) return status === 'pending' ? '积分：待结算' : '积分：暂不可查';
    return `Credits: ${status}`;
  }
  return undefined;
}

export function appendCredits(lines, { id, kind, billing, balance }) {
  if (billing) {
    lines.push('', formatBilling(billing, kind));
    if (billing.status !== 'settled' && isTaskId(id)) {
      lines.push((zh ? '查询扣费：' : 'Check charge: ') + 'cue credit usage --task ' + id);
    }
  }
  if (balance?.status === 'available') lines.push((zh ? '可用积分：' : 'Available credits: ') + balance.balance);
  else if (balance) lines.push(zh ? '积分余额暂不可查。' : 'Credit balance is unavailable.');
}

export function withValidatedBilling(snapshot) {
  if (snapshot.billing === undefined || formatBilling(snapshot.billing)) return snapshot;
  return { ...snapshot, billing: { status: 'unavailable' } };
}

export async function addTaskCredits(snapshot, request, apiKey) {
  const creditOptions = { fetch: request, apiKey };
  const [billing, balance] = await Promise.all([
    snapshot.billing?.status === 'settled' ? undefined
      : runCredit(['usage', '--task', snapshot.id, '--json'], creditOptions),
    runCredit(['--json'], creditOptions),
  ]);
  const usage = billing?.exitCode === 0 ? JSON.parse(billing.stdout) : undefined;
  return withValidatedBilling({
    ...snapshot,
    billing: usage && usage.kind === snapshot.kind && (!snapshot.resolved_kind || usage.resolved_kind === snapshot.resolved_kind)
      ? usage.billing : snapshot.billing ?? { status: 'unavailable' },
    balance: balance.exitCode === 0 ? { ...JSON.parse(balance.stdout), status: 'available' } : { status: 'unavailable' },
  });
}

export async function runCredit(args, { apiKey, loadCredential, fetch: request = globalThis.fetch } = {}) {
  let options;
  try {
    options = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        task: { type: 'string' },
      },
    });
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue credit --help.');
  }

  const { values: { help, json, task }, positionals } = options;
  if (help) {
    return { exitCode: 0, stdout: usage };
  }

  const balance = positionals.length === 0 && task === undefined;
  const billing = positionals.length === 1 && positionals[0] === 'usage'
    && isTaskId(task);
  if (!balance && !billing) {
    return failure(json, 2, 'invalid_arguments', 'Invalid credit usage. Run cue credit --help.');
  }
  const credential = await commandCredential(apiKey, loadCredential);
  if (credential.error) {
    return failure(json, 3, credential.error.code, credential.error.message);
  }

  try {
    const path = balance ? 'credits/balance' : `tasks/${encodeURIComponent(task)}/billing`;
    const response = await request(new URL(path, apiBase), {
      method: 'GET',
      headers: { accept: 'application/json', authorization: `Bearer ${credential.apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 401 || response.status === 403) {
      return failure(json, 3, 'invalid_credentials', 'Cue credentials are invalid or have insufficient access.');
    }
    if (billing && response.status === 404) {
      return failure(json, 1, 'task_not_found', 'Cue task not found.');
    }
    if (!response.ok) {
      return failure(json, 1, 'unavailable', 'Cue credits are unavailable.', response.status === 429 || response.status >= 500);
    }

    const data = await response.json().catch(() => undefined);
    const matchesTask = data?.task_id === task && ['search', 'research', 'reader'].includes(data?.kind)
      && (!Object.hasOwn(data, 'resolved_kind') || data.resolved_kind === data.kind);
    const display = balance ? formatBalance(data) : matchesTask ? formatBilling(data.billing, data.kind) : undefined;
    if (display === undefined) {
      return failure(json, 1, 'invalid_response', 'Cue returned an invalid credit response.');
    }
    return { exitCode: 0, stdout: json ? JSON.stringify(data) : display, stderr: '' };
  } catch {
    return failure(json, 1, 'unavailable', 'Cue credits are unavailable.', true);
  }
}

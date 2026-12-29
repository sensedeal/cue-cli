import { submissionFailure } from './task-submission.js';
import { zh } from './locale.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { apiBase, acceptedTaskError, failure, isTaskId, pollTaskSnapshot, originalTask, taskProgressReporter, validTaskDocument } from './api.js';
import { taskCredential } from './credentials.js';
import { addTaskCredits, appendCredits, withValidatedBilling } from './credit.js';

const usage = zh ? `用法:
  cue search <问题> [--no-wait] [--json]
  cue search --task <ID> [--no-wait] [--json]

数据快查只返回快答，不启动深度调研。
--no-wait  立即返回任务状态。
--json  返回一个 JSON 对象。首次提交时请求结构化结果。
-h, --help  显示帮助。

已知任务编号时用 --task 续查。仅当 CLI 未收到回执且保留了待提交记录时，
才在原环境重试原命令。否则可能新建付费任务。` : `Usage:
  cue search <question> [--no-wait] [--json]
  cue search --task <ID> [--no-wait] [--json]

Options:
  -h, --help  Show this help.
  --no-wait   Return the current task snapshot immediately.
  --json      Write one JSON object. Request structured results on first submission.

Use --task if you have a task ID. Only repeat the original command in the same
environment if the CLI lost the response and still has its pending submission.
Otherwise you may start another paid task.`;

const activeStatuses = ['preparing', 'running'];

export function isSnapshot(snapshot, expectedId) {
  if (snapshot && Object.hasOwn(snapshot, 'resolved_kind') && snapshot.resolved_kind !== 'search') return false;
  if (snapshot?.kind !== 'search' || !isTaskId(snapshot.id) || (expectedId && snapshot.id !== expectedId)) {
    return false;
  }
  if (!validTaskDocument(snapshot)) return false;
  if (snapshot.status === 'completed') {
    const result = snapshot.result ?? {};
    if (Object.hasOwn(result, 'type') && result.type !== 'answer') return false;
    const { answer, sources, outcome, missing } = result;
    return typeof answer === 'string' && ['answered', 'partial', 'no_data'].includes(outcome)
      && Array.isArray(sources) && sources.every(source => typeof source?.title === 'string')
      && (missing === undefined || (Array.isArray(missing) && missing.every(item => typeof item === 'string')));
  }
  if (snapshot.status === 'failed') {
    const { code, message, retryable } = snapshot.error ?? {};
    return typeof code === 'string' && typeof message === 'string' && typeof retryable === 'boolean';
  }
  return activeStatuses.includes(snapshot.status);
}

async function requestTask(request, apiKey, { task, query, requestJson, idempotencyKey, timeoutMs = 15000 }) {
  const headers = { accept: 'application/json', authorization: `Bearer ${apiKey}` };
  const options = {
    method: task ? 'GET' : 'POST',
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (!task) {
    headers['content-type'] = 'application/json';
    headers['idempotency-key'] = idempotencyKey;
    options.body = JSON.stringify({ kind: 'search', input: { query }, ...(requestJson && { output_format: 'json' }) });
  }
  const path = task ? `tasks/${encodeURIComponent(task)}` : 'tasks';
  try {
    const response = await request(new URL(path, apiBase), options);
    if (response.status === 401 || response.status === 403) {
      return { exitCode: 3, code: 'invalid_credentials', message: 'Cue credentials are invalid or have insufficient access.' };
    }
    if (task && response.status === 404) {
      return { exitCode: 1, code: 'task_not_found', message: 'Cue task not found.' };
    }
    if (!task && response.status === 402) {
      return { exitCode: 1, code: 'insufficient_credits', message: 'There are not enough Cue credits to start this Search.' };
    }
    if (!task && response.status === 409) {
      return { exitCode: 1, code: 'idempotency_conflict', message: 'Cue already received a different request under this submission key.' };
    }
    if (!task && (response.status === 413 || response.status === 422)) {
      const data = await response.json().catch(() => undefined);
      if (data?.error?.code === 'clarification_required' && typeof data.error.message === 'string') {
        return { exitCode: 2, code: 'clarification_required', message: data.error.message.replaceAll(apiKey, '[redacted]') };
      }
      return { exitCode: 2, code: 'invalid_input', message: 'Cue could not accept this question.' };
    }
    if (!response.ok) {
      const uncertain = response.status === 408 || response.status >= 500;
      return {
        exitCode: 1,
        code: 'unavailable',
        message: 'Cue Search is unavailable.',
        retryable: response.status === 429 || uncertain,
        retryAfter: response.headers?.get('retry-after'),
        retrySubmission: !task && uncertain && !response.headers.has('retry-after'),
      };
    }
    const snapshot = await response.json().catch(() => undefined);
    if (!isSnapshot(snapshot, task)) {
      const id = task ?? originalTask(snapshot, isSnapshot);
      const resume = id ? ` Check the original task with cue search --task ${id}.` : '';
      return { exitCode: 1, code: 'invalid_response', message: 'Cue returned an invalid Search response.' + resume };
    }
    return { snapshot };
  } catch {
    return { exitCode: 1, code: 'unavailable', message: 'Cue Search is unavailable.', retryable: true, retrySubmission: !task };
  }
}

function showSnapshot(snapshot, json) {
  snapshot = withValidatedBilling(snapshot);
  const exitCode = snapshot.status === 'failed' ? 1 : 0;
  if (json) return { exitCode, stdout: JSON.stringify(snapshot) };
  if (exitCode) return { exitCode, stderr: snapshot.error.message };
  if (!snapshot.result) {
    return { exitCode, stdout: `Search task ${snapshot.id} is ${snapshot.status}. Resume with cue search --task ${snapshot.id}` };
  }

  const { answer, sources, missing, outcome } = snapshot.result;
  const lines = [];
  if (outcome === 'partial') lines.push(zh ? '仅查到部分结果' : 'Partial results');
  if (outcome === 'no_data') lines.push(zh ? '未查到匹配数据' : 'No matching data');
  lines.push(answer);
  if (sources.length) lines.push('', zh ? '来源' : 'Sources', ...sources.map(source => `- ${source.title}${source.url ? ` (${source.url})` : ''}`));
  if (missing?.length) lines.push('', zh ? '缺失信息' : 'Missing information', ...missing.map(item => `- ${item}`));
  appendCredits(lines, snapshot);
  return { exitCode, stdout: lines.join('\n') };
}

export async function runSearch(args, {
  apiKey, loadCredential, authorize, reserveSubmission, onProgress, fetch: request = globalThis.fetch,
  waitMs = 60000, pollIntervalMs = 1000,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        json: { type: 'boolean' },
        'no-wait': { type: 'boolean' },
        task: { type: 'string' },
      },
    });
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue search --help.');
  }

  const { values: { help, json, 'no-wait': noWait, task }, positionals } = parsed;
  if (help) return { exitCode: 0, stdout: usage };
  const query = positionals[0];
  const valid = task === undefined
    ? positionals.length === 1 && query.trim()
    : isTaskId(task) && positionals.length === 0;
  if (!valid) return failure(json, 2, 'invalid_arguments', 'Enter one Search question or a task ID. Run cue search --help.');

  const credential = await taskCredential({ apiKey, loadCredential, authorize, json, noWait });
  if (credential.result) return credential.result;
  if (credential.error) return failure(json, 3, credential.error.code, credential.error.message);
  const { apiKey: key } = credential;

  let reservation;
  if (!task && reserveSubmission) {
    try {
      reservation = await reserveSubmission({ apiKey: key, requestJson: json, query });
    } catch (error) {
      return submissionFailure(json, error);
    }
  }
  const submission = {
    task, query, requestJson: reservation?.requestJson ?? json,
    idempotencyKey: task ? undefined : reservation?.idempotencyKey ?? randomUUID(),
  };
  let submitted = await requestTask(request, key, submission);
  if (submitted.retrySubmission) {
    await delay(250);
    submitted = await requestTask(request, key, submission);
  }
  if (!submitted.snapshot) return failure(json, submitted.exitCode, submitted.code, submitted.message, submitted.retryable);
  return deliverSearch(submitted.snapshot, { request, key, json, noWait, reservation, onProgress, waitMs, pollIntervalMs });
}

export async function deliverSearch(snapshot, {
  request, key, json, noWait, reservation, onProgress, waitMs = 60000, pollIntervalMs = 1000,
}) {
  const delivered = () => ({
    ...showSnapshot(snapshot, json), confirmDelivery: reservation?.confirmDelivery,
  });
  if (noWait) return delivered();

  const routed = snapshot.resolved_kind === 'search';
  const current = await pollTaskSnapshot(async options => {
    const reply = await requestTask(request, key, options);
    if (routed && reply.snapshot && reply.snapshot.resolved_kind !== 'search') {
      return { exitCode: 1, code: 'invalid_response', message: 'Missing route for task ' + snapshot.id };
    }
    return reply;
  }, snapshot, {
    waitMs, pollIntervalMs, reportProgress: taskProgressReporter(json ? undefined : onProgress),
  });
  if (!current.snapshot) {
    const error = failure(json, current.exitCode, current.code, current.message);
    return { ...acceptedTaskError(error, snapshot), confirmDelivery: reservation?.confirmDelivery };
  }
  snapshot = current.snapshot;

  if (snapshot.status === 'completed') snapshot = await addTaskCredits(snapshot, request, key);
  return delivered();
}

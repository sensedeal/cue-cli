import { setTimeout as delay } from 'node:timers/promises';

export const apiBase = 'https://cuecue.cn/api/v1/cue/';
const activeStatuses = ['preparing', 'running'];

export function isTaskId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(id) && id.trim() === id;
}

export async function requestTaskSnapshot(request, apiKey, validate, {
  task, body, idempotencyKey, timeoutMs,
}) {
  const confirm = task && body;
  const path = task ? 'tasks/' + encodeURIComponent(task) + (confirm ? '/confirm' : '') : 'tasks';
  const response = await requestCueJson(request, apiKey, path, { body, idempotencyKey, timeoutMs });
  if (response.status) return response;
  return validate(response.data, task) ? { snapshot: response.data } : { status: 502, invalid: true };
}

export async function requestCueJson(request, apiKey, path, { body, idempotencyKey, timeoutMs = 15000, method = body ? 'POST' : 'GET' }) {
  const headers = { accept: 'application/json', authorization: 'Bearer ' + apiKey };
  if (body) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  try {
    const response = await request(new URL(path, apiBase), {
      method, headers, body: JSON.stringify(body),
      redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return { status: response.status };
    return { data: await response.json().catch(() => undefined) };
  } catch {
    return { status: 503 };
  }
}

export function taskProgressReporter(onProgress) {
  if (!onProgress) return undefined;
  let previous;
  return ({ kind, status }) => {
    if (!activeStatuses.includes(status) || status === previous) return;
    previous = status;
    onProgress({ kind, status });
  };
}

export async function pollTaskSnapshot(query, snapshot, { waitMs, pollIntervalMs, reportProgress }) {
  const deadline = performance.now() + waitMs;
  reportProgress?.(snapshot);
  while (activeStatuses.includes(snapshot.status) && deadline - performance.now() > pollIntervalMs) {
    await delay(pollIntervalMs);
    const timeoutMs = Math.min(15000, Math.floor(deadline - performance.now()));
    if (timeoutMs <= 0) break;
    const current = await query({ task: snapshot.id, timeoutMs });
    if (current.snapshot) {
      snapshot = current.snapshot;
      reportProgress?.(snapshot);
    } else if (current.invalid || (![408, 429].includes(current.status) && current.status < 500)) {
      return current;
    }
  }
  return { snapshot };
}

export function failure(json, exitCode, code, message, retryable = false) {
  if (json) {
    return { exitCode, stdout: JSON.stringify({ error: { code, message, retryable } }) };
  }
  return { exitCode, stderr: message };
}

import { setTimeout as delay } from 'node:timers/promises';

export const apiBase = 'https://cuecue.cn/api/v1/cue/';
const activeStatuses = ['preparing', 'running'];

export function isTaskId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/i.test(id) && id.trim() === id;
}

// Old task snapshots have no document. When present, verify the envelope
// without interpreting or rebuilding any of the server's tables or citations.
export function validTaskDocument(snapshot) {
  const result = snapshot.result;
  if (!Object.hasOwn(result ?? {}, 'document')) return true;
  const doc = result.document;
  const search = snapshot.kind === 'search';
  return snapshot.status === 'completed' && snapshot.error == null
    && result.availability !== 'expired' && result.type === (search ? 'answer' : 'report')
    && doc?.schema_version === 1 && doc.mode === (search ? 'quick_answer' : 'deep_research')
    && ['COMPLETED', 'PARTIAL_COMPLETED'].includes(doc.status) && doc.error === null
    && typeof doc.materials?.summary === 'string' && Array.isArray(doc.materials.groups)
    && doc.citations != null && typeof doc.citations === 'object' && !Array.isArray(doc.citations)
    && Array.isArray(doc.gaps);
}

// A malformed optional document must not hide an otherwise valid task reference.
export function originalTask(snapshot, validate) {
  if (!Object.hasOwn(snapshot?.result ?? {}, 'document')) return;
  const { document, ...result } = snapshot.result;
  if (validate({ ...snapshot, result })) return snapshot.id;
}

export async function requestTaskSnapshot(request, apiKey, validate, {
  task, body, idempotencyKey, timeoutMs,
}) {
  const confirm = task && body;
  const path = task ? 'tasks/' + encodeURIComponent(task) + (confirm ? '/confirm' : '') : 'tasks';
  const response = await requestCueJson(request, apiKey, path, { body, idempotencyKey, timeoutMs });
  if (response.status) return response;
  if (validate(response.data, task)) return { snapshot: response.data };
  const resume = !task && body?.kind === 'research' && originalTask(response.data, validate);
  return { status: 502, invalid: true, ...(resume && { resume }) };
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
    if (path === 'tasks' && body && (([404, 409].includes(response.status) && !body.kind)
      || (body.kind === 'research' && [403, 404, 409].includes(response.status))
      || (response.status === 422 && body.kind === 'reader'))) {
      const data = await response.json().catch(() => undefined);
      return { status: response.status, code: data?.error?.code };
    }
    if (!response.ok) return { status: response.status, retryAfter: response.headers?.get('retry-after') };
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

function retryAfterMs(value) {
  const hint = value?.trim();
  if (!hint) return 0;
  if (/^\d+$/.test(hint)) return Number(hint) * 1000;
  const date = Date.parse(hint);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export async function pollTaskSnapshot(query, snapshot, { waitMs, pollIntervalMs, reportProgress, renewOnResponse = false }) {
  let deadline = performance.now() + waitMs;
  let interval = pollIntervalMs;
  let backoff = 0;
  reportProgress?.(snapshot);
  while (activeStatuses.includes(snapshot.status) && deadline - performance.now() > interval) {
    await delay(interval);
    const timeoutMs = Math.min(15000, Math.floor(deadline - performance.now()));
    if (timeoutMs <= 0) break;
    const current = await query({ task: snapshot.id, timeoutMs });
    if (current.snapshot) {
      if (renewOnResponse) deadline = performance.now() + waitMs;
      snapshot = current.snapshot;
      interval = pollIntervalMs;
      backoff = 0;
      reportProgress?.(snapshot);
    } else {
      const retryable = current.retryable ?? ([408, 429].includes(current.status) || current.status >= 500);
      if (current.invalid || !retryable) return current;
      // Back off reads only. Never replace the accepted task with a new submission.
      backoff = Math.min(15000, Math.max(1000, pollIntervalMs, backoff) * 2);
      interval = Math.max(pollIntervalMs, backoff, retryAfterMs(current.retryAfter)) + Math.floor(Math.random() * 250);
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

// Retain only the last verified reference. The failed read cannot establish a status.
export function acceptedTaskError(result, { id, kind, resolved_kind }) {
  if (result.stdout) {
    const { error } = JSON.parse(result.stdout);
    return { ...result, stdout: JSON.stringify({ id, kind, resolved_kind, error }) };
  }
  const resume = 'cue ' + kind + ' --task ' + id;
  if (result.stderr.includes(resume)) return result;
  return { ...result, stderr: result.stderr + ' Check the original task with ' + resume + '.' };
}

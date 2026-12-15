import { apiBase, isTaskId } from './api.js';
import { isDeviceKey } from './credentials.js';
import { researchReportBody } from './research-report.js';

const cueOrigin = new URL(apiBase).origin;
const lookupTimeoutMs = 600;
const maxLinkBytes = 2048;

function conversationPath(snapshot) {
  if (snapshot.status !== 'completed') return undefined;
  const { result } = snapshot;
  if (snapshot.kind === 'search' && ['answered', 'partial'].includes(result?.outcome) && result.answer?.trim()) return '/b/';
  if (snapshot.kind !== 'research' || result?.availability === 'expired') return undefined;
  const content = researchReportBody(result?.report?.content);
  const report = content?.markdown ?? content?.artifact?.url;
  if (typeof report === 'string' && report.trim()) return '/c/';
}

async function readLink(response, key, prefix) {
  if (response.status !== 200 || response.redirected || !response.body
    || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/plain') return undefined;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxLinkBytes) return undefined;
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/\r?\n$/, '');
  const url = new URL(text);
  if (url.origin !== cueOrigin || text !== cueOrigin + url.pathname || !url.pathname.startsWith(prefix)
    || !isTaskId(url.pathname.slice(prefix.length)) || text.includes(key)) return undefined;
  return text;
}

async function lookupLink(request, key, task, prefix) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(resolve, lookupTimeoutMs);
  });
  try {
    const response = request(new URL('tasks/' + encodeURIComponent(task) + '/sentinel-link', apiBase), {
      method: 'GET',
      headers: { accept: 'text/plain', authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: controller.signal,
    });
    return await Promise.race([response.then(value => readLink(value, key, prefix)), deadline]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function sentinelAfterDelivery(snapshot, { enabled, request, key }) {
  if (!enabled || !isDeviceKey(key)) return undefined;
  const path = conversationPath(snapshot);
  if (path) return () => lookupLink(request, key, snapshot.id, path);
}

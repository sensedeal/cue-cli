import { submissionFailure } from './task-submission.js';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { failure, isTaskId, requestCueJson } from './api.js';
import { taskCredential } from './credentials.js';
import { deliverResearch, validSnapshot as validResearch } from './research.js';
import { deliverSearch, isSnapshot as validSearch } from './search.js';

// Keep unknown switches and bare command typos out of the paid submission path.
export function isQuestion(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (/^[-/\\]|^(?:~|\.{1,2})[/\\]|^[a-z]:[/\\]|^[a-z][\w+.-]*:\/\//i.test(text)) return false;
  if (/\.(?:pdf|docx?|xlsx?|pptx?|csv|md|txt|json|png|jpe?g|webp|mp[34]|wav|zip)$/i.test(text)) return false;
  return /[\p{Script=Han}\s?？]/u.test(text);
}

export async function runQuestion(args, options = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true,
      options: { json: { type: 'boolean' }, 'no-wait': { type: 'boolean' } } });
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Check the question and options with cue --help.');
  }
  const { json, 'no-wait': noWait } = parsed.values;
  const [query] = parsed.positionals;
  if (parsed.positionals.length !== 1 || !isQuestion(query)) {
    return failure(json, 2, 'invalid_arguments', 'Pass one quoted question.');
  }
  const credential = await taskCredential({ ...options, json, noWait });
  if (credential.result) return credential.result;
  if (credential.error) return failure(json, 3, credential.error.code, credential.error.message);
  const key = credential.apiKey;
  const request = options.fetch ?? globalThis.fetch;
  let reservation;
  try {
    reservation = await options.reserveSubmission?.({ apiKey: key, requestJson: json, kind: 'auto', query });
  } catch (error) {
    return submissionFailure(json, error);
  }
  const requestJson = reservation?.requestJson ?? json;
  const reply = await requestCueJson(request, key, 'tasks', {
    body: { input: { query }, ...(requestJson && { output_format: 'json' }) }, idempotencyKey: reservation?.idempotencyKey ?? randomUUID(),
  });
  if (reply.status) {
    if (reply.status === 404 && reply.code === 'auto_route_disabled') {
      return failure(json, 1, reply.code, 'Automatic routing is unavailable. Choose cue search or cue research.');
    }
    if ([401, 403].includes(reply.status)) return failure(json, 3, 'invalid_credentials', 'Check your Cue credentials.');
    if (reply.status === 402) return failure(json, 1, 'insufficient_credits', 'Insufficient Cue credits.');
    if (reply.status === 409) {
      if (reply.code === 'research_plan_stale') {
        return failure(json, 1, reply.code, 'Cue could not start the original research plan. Check the task before starting another.');
      }
      if (reply.code === 'idempotency_conflict') return failure(json, 1, reply.code, 'Check the original request.');
      return failure(json, 1, 'request_conflict', 'Check the original request.');
    }
    if (reply.status === 413 || reply.status === 422) return failure(json, 2, 'invalid_input', 'Cue could not accept this question.');
    return failure(json, 1, 'unavailable', 'Retry the same question to recover the request.',
      [408, 429].includes(reply.status) || reply.status >= 500);
  }
  const snapshot = reply.data;
  const context = { ...options, request, key, json, noWait, reservation };
  if (snapshot?.resolved_kind === 'search' && validSearch(snapshot)) return deliverSearch(snapshot, context);
  if (snapshot?.resolved_kind === 'research' && validResearch(snapshot)) return deliverResearch(snapshot, context);
  const ref = isTaskId(snapshot?.id) ? ' Task: ' + snapshot.id : '';
  return failure(json, 1, 'invalid_response', 'Could not verify the selected task type.' + ref);
}

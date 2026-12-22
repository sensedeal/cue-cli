import { createHmac, timingSafeEqual } from 'node:crypto';

import { isTaskId } from './api.js';

const interactionPattern = /^interaction_([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/;
const scheduleInteractionPattern = /^schedule_interaction_([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/;
const maxInputBytes = 8192;
// Research forms accept up to 64 KiB of answers inside a larger JSON request.
const maxResearchRequestBytes = 256 * 1024;

function sign(apiKey, encoded, purpose = 'cue:research:confirmation:v1\0') {
  return createHmac('sha256', apiKey).update(purpose).update(encoded).digest('base64url');
}

const schedulePurpose = 'cue:research:schedule-confirmation:v1\0';
const selectionPurpose = 'cue:research:schedule-selection:v1\0';

// Sign each choice separately so a long list never has to travel back on stdin.
export function scheduleSelection(schedule, intent, apiKey, requestedAt) {
  const { schedule_id: id, revision, name, timezone } = schedule;
  const encoded = Buffer.from(JSON.stringify([id, revision, name, timezone, intent.action, intent.date, requestedAt])).toString('base64url');
  return 'selection_' + encoded + '.' + sign(apiKey, encoded, selectionPurpose);
}

export function selectedSchedule(input, apiKey) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > maxInputBytes) return undefined;
  let response;
  try {
    response = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (response?.action !== 'select_schedule') return undefined;
  if (Object.keys(response).length !== 2 || typeof response.interaction_id !== 'string') return {};
  const match = /^selection_([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/.exec(response.interaction_id);
  if (!match) return {};
  const [, encoded, signature] = match;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(apiKey, encoded, selectionPurpose)))) return {};
  try {
    const [id, revision, name, timezone, action, date, requestedAt] = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!isTaskId(id) || !['pause', 'resume', 'history', 'detail'].includes(action) || !Number.isFinite(requestedAt)) return {};
    return { selected: { schedule_id: id, revision, name, timezone }, action, date, requestedAt };
  } catch {
    return {};
  }
}

export function isScheduleDraftId(value) {
  return typeof value === 'string' && value.length === 38 && /^draft_[0-9a-f]{32}$/u.test(value);
}

export async function readResearchInput(stream) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > maxResearchRequestBytes) throw new Error('The response is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function approvalDeadline(expiresAt) {
  if (expiresAt == null) return null;
  const deadline = Date.parse(expiresAt);
  return Number.isFinite(deadline) ? deadline : 0;
}

function approvalIsCurrent(deadline, now) {
  return deadline === null || (Number.isFinite(deadline) && deadline > now);
}

export function researchInteraction(snapshot, apiKey) {
  const { plan_revision: revision, choices, expires_at: expiresAt } = snapshot.confirmation;
  const expires = approvalDeadline(expiresAt);
  const encoded = Buffer.from(JSON.stringify([snapshot.id, revision, choices.map(choice => choice.id), expires,
    ...(snapshot.confirmation.form ? [snapshot.confirmation.form.fields.map(f => [f.key, f.type])] : [])])).toString('base64url');
  return 'interaction_' + encoded + '.' + sign(apiKey, encoded);
}

export function researchResponse(input, apiKey, now = Date.now()) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > maxResearchRequestBytes) return undefined;
  try {
    const { action, interaction_id: id, choice_id: choice, answers, disposition } = JSON.parse(input);
    if (action !== 'respond' || !isTaskId(choice) || typeof id !== 'string') return undefined;
    const match = interactionPattern.exec(id);
    if (!match) return undefined;
    const [, encoded, signature] = match;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(apiKey, encoded)))) return undefined;
    const [task, revision, choices, expires, fields] = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!isTaskId(task) || typeof revision !== 'string' || !revision
      || !Array.isArray(choices) || !choices.includes(choice) || !approvalIsCurrent(expires, now)) return undefined;
    const body = { choice_id: choice, plan_revision: revision };
    if (!fields) return Buffer.byteLength(input) <= maxInputBytes && answers === undefined && disposition === undefined ? { task, body } : undefined;
    if (disposition === 'proceed_best_effort' && answers === undefined) return { task, body: { ...body, disposition } };
    if (disposition !== undefined && disposition !== 'answer') return undefined;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers) || !Object.keys(answers).length) return undefined;
    const types = new Map(fields);
    const filled = value => typeof value === 'string' && value.trim().length > 0;
    for (const [key, value] of Object.entries(answers)) {
      if (!types.has(key)) return undefined;
      if (types.get(key) === 'checkbox') {
        if (!Array.isArray(value) || !value.length || !value.every(filled) || new Set(value).size !== value.length) return undefined;
      } else if (!filled(value)) return undefined;
    }
    return { task, body: { ...body, disposition: 'answer', answers } };
  } catch {
    return undefined;
  }
}

export function scheduleInteraction(draft, apiKey) {
  const expiry = approvalDeadline(draft.expires_at);
  const choices = draft.plan.choices.map(choice => choice.id);
  const encoded = Buffer.from(JSON.stringify([draft.draft_id, draft.plan_revision, draft.name, choices, expiry])).toString('base64url');
  return 'schedule_interaction_' + encoded + '.' + sign(apiKey, encoded, schedulePurpose);
}

export function scheduleResponse(input, apiKey, now = Date.now()) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > maxInputBytes) return undefined;
  let response;
  try {
    response = JSON.parse(input);
  } catch {
    return undefined;
  }
  if (response?.action !== 'confirm_schedule') return undefined;
  const match = typeof response.interaction_id === 'string' && scheduleInteractionPattern.exec(response.interaction_id);
  if (!match) return {};
  const [, encoded, signature] = match;
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(apiKey, encoded, schedulePurpose)))) return {};
  try {
    const [draftId, revision, name, choices, expires] = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    const choiceId = response.choice_id === undefined && choices?.length === 1 ? choices[0] : response.choice_id;
    if (isScheduleDraftId(draftId) && typeof revision === 'string' && revision && typeof name === 'string' && name
      && Array.isArray(choices) && isTaskId(choiceId) && choices.includes(choiceId)
      && approvalIsCurrent(expires, now)) return { draftId, revision, name, choiceId };
  } catch {
    return {};
  }
  return {};
}

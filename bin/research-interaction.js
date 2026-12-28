import { createHmac, timingSafeEqual } from 'node:crypto';

import { isTaskId } from './api.js';

const interactionPattern = /^interaction_([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/;
const maxInputBytes = 8192;
// Research forms accept up to 64 KiB of answers inside a larger JSON request.
const maxResearchRequestBytes = 256 * 1024;

function sign(apiKey, encoded, purpose = 'cue:research:confirmation:v1\0') {
  return createHmac('sha256', apiKey).update(purpose).update(encoded).digest('base64url');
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
    const { action, interaction_id: id, choice_id: choice, answers, disposition, ...extra } = JSON.parse(input);
    if (Object.keys(extra).length) return undefined;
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

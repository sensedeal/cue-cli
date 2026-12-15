import { createHmac, randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';

import { failure, isTaskId, requestCueJson } from './api.js';
import { isScheduleDraftId, scheduleInteraction } from './research-interaction.js';
import { scheduleUsage } from './research-schedule-create-intent.js';

const schedules = 'research/schedules';
const scheduleErrors = {
  independent_schedules_only: 'The launch supports independent plans, with one question per plan.',
  multiple_schedules_required: 'Create each plan separately. Preview and confirm one question per plan.',
  schedule_input_required: 'Create each plan separately. Specify one buddy, plan name, weekly time and question. Example: ' + scheduleUsage,
  trading_calendar_unsupported: 'Trading-day calendars are unsupported. To create a schedule, explicitly request workdays. '
    + 'Workday schedules run Monday through Friday, Beijing time, including weekdays when the exchange is closed.',
};
const safe = text => stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '');

export function scheduleInputFailure(json, code) {
  return failure(json, 2, code, scheduleErrors[code]);
}

export function showSchedulePreview(draft) {
  const { name, query, buddy, schedule } = draft;
  const choices = draft.plan.choices.map((choice, index) => (index + 1) + '. ' + choice.label.replace(/\s+/gu, ' ').trim());
  return safe('Schedule preview: ' + name + '\nBuddy: ' + buddy + '\nQuestion: ' + query
    + '\nWeekly days (Monday=1): ' + schedule.dates.join(', ') + ' at ' + schedule.time + ' (' + schedule.timezone + ')'
    + '\nEach scheduled run uses its own Research credits.\n' + choices.join('\n'));
}

function sameSchedule(actual, expected) {
  return actual?.type === expected.type && actual.time === expected.time && actual.timezone === expected.timezone
    && Array.isArray(actual.dates) && actual.dates.length === expected.dates.length
    && expected.dates.every((day, index) => actual.dates[index] === day);
}

function isDraft(draft, input) {
  const choices = draft?.plan?.choices;
  const validChoices = Array.isArray(choices) && choices.length > 0 && choices.length <= 20
    && choices.every(choice => isTaskId(choice?.id) && typeof choice.label === 'string' && choice.label.trim())
    && new Set(choices.map(choice => choice.id)).size === choices.length;
  return validChoices && draft?.status === 'needs_confirmation' && isScheduleDraftId(draft.draft_id)
    && typeof draft.plan_revision === 'string' && draft.plan_revision.trim()
    && typeof draft.buddy === 'string' && draft.buddy.trim() && draft.name === input.name && draft.query === input.query
    && sameSchedule(draft.schedule, input.schedule);
}

function unknown(status) {
  return status === 408 || status >= 500;
}

async function submit(send, path, body, idempotencyKey) {
  const options = { body, idempotencyKey };
  const result = await send(path, options);
  return unknown(result.status) ? send(path, options) : result;
}

function authFailure(json, status) {
  if (status === 401 || status === 403) {
    return failure(json, 3, 'invalid_credentials', 'Cue credentials are invalid or have insufficient access.');
  }
}

export async function confirmScheduleCreation({ draftId, revision, name, choiceId }, { request, key, json }) {
  const send = (path, options = {}) => requestCueJson(request, key, path, options);
  const confirmPath = schedules + '/' + encodeURIComponent(draftId) + '/confirm';
  const idempotency = createHmac('sha256', key).update(JSON.stringify(['cue:schedule:confirm:v1', draftId, revision])).digest('hex');
  const confirmation = await submit(send, confirmPath, { choice_id: choiceId, plan_revision: revision }, idempotency);
  const authError = authFailure(json, confirmation.status);
  if (authError) return authError;
  if (confirmation.status === 409) {
    return failure(json, 1, 'schedule_confirmation_conflict', 'Cue could not confirm the current revision of draft ' + draftId + '.');
  }
  const receipt = confirmation.data;
  if (receipt?.status !== 'confirmed' || !isTaskId(receipt.schedule_id) || (receipt.draft_id !== undefined && receipt.draft_id !== draftId)) {
    return failure(json, 1, 'schedule_confirmation_unconfirmed',
      'Cue could not confirm draft ' + draftId + '. Replay the same confirmation to recover the original request.', unknown(confirmation.status));
  }

  const id = receipt.schedule_id;
  const readback = await send(schedules + '/' + encodeURIComponent(id));
  const plan = readback.data;
  if (plan?.schedule_id !== id || plan?.kind !== 'single' || plan.name !== name
    || typeof plan.is_active !== 'boolean' || typeof plan.revision !== 'string' || !plan.revision.trim()) {
    const message = 'Cue returned schedule ' + id + ' but could not verify its state. Replay the same confirmation to read this exact plan.';
    const result = authFailure(json, readback.status) ?? failure(json, 1, 'schedule_readback_unconfirmed', message);
    return json ? { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), schedule_id: id }) } : { ...result, stderr: message };
  }
  return { exitCode: 0, stdout: json ? JSON.stringify(plan) : safe('Schedule ' + plan.name + ' (' + id + ') · ' + (plan.is_active ? 'Active' : 'Paused')) };
}

export async function createSchedulePreview(body, { request, key, json, confirmSchedule, reserveSubmission }) {
  let reservation;
  try {
    reservation = await reserveSubmission?.({ apiKey: key, kind: 'research-schedule', query: JSON.stringify(body) });
  } catch {
    return failure(json, 1, 'submission_state_unavailable', 'Schedule preview stopped before submission because Cue could not save recovery state.', true);
  }
  const send = (path, options) => requestCueJson(request, key, path, options);
  const result = await submit(send, schedules, body, reservation?.idempotencyKey ?? randomUUID());
  const authError = authFailure(json, result.status);
  if (authError) return authError;
  if (result.status === 409) return failure(json, 1, 'schedule_preview_conflict', 'Cue reported a conflict with the original schedule request.');
  if (result.status === 422) return failure(json, 2, 'schedule_input_rejected', 'Cue could not resolve the buddy or accept the requested schedule.');
  if (result.status) {
    return failure(json, 1, 'schedule_preview_unavailable', 'Cue could not load the preview. Repeating the same command can recover the original request.', unknown(result.status));
  }
  const draft = result.data;
  if (!isDraft(draft, body)) return failure(json, 1, 'invalid_schedule_preview', 'Cue returned an invalid schedule preview.');
  if (Number.isFinite(Date.parse(draft.expires_at)) && Date.parse(draft.expires_at) <= Date.now()) {
    return failure(json, 1, 'schedule_preview_expired', 'The schedule preview has expired.');
  }

  const choiceId = !json && confirmSchedule ? await confirmSchedule(draft) : undefined;
  if (draft.plan.choices.some(choice => choice.id === choiceId)) {
    const confirmation = await confirmScheduleCreation(
      { draftId: draft.draft_id, revision: draft.plan_revision, name: draft.name, choiceId }, { request, key, json },
    );
    return confirmation.exitCode ? confirmation : { ...confirmation, confirmDelivery: reservation?.confirmDelivery };
  }
  const stdout = json
    ? JSON.stringify({ ...draft, interaction_id: scheduleInteraction(draft, key) })
    : showSchedulePreview(draft);
  return { exitCode: 0, stdout, confirmDelivery: reservation?.confirmDelivery };
}

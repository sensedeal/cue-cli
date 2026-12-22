import { randomUUID } from 'node:crypto';
import { parseArgs, stripVTControlCharacters } from 'node:util';

import { failure, isTaskId, pollTaskSnapshot, requestTaskSnapshot, taskProgressReporter } from './api.js';
import { taskCredential } from './credentials.js';
import { addTaskCredits, withValidatedBilling } from './credit.js';
import { researchInteraction, researchResponse, scheduleResponse, selectedSchedule } from './research-interaction.js';
import { researchReportBody } from './research-report.js';
import { researchScheduleIntent } from './research-schedule-intent.js';
import { scheduleCreationIntent, scheduleUsage } from './research-schedule-create-intent.js';
import { confirmScheduleCreation, createSchedulePreview, scheduleInputFailure } from './research-schedule-create.js';
import { runResearchSchedule } from './research-schedules.js';
import { sentinelAfterDelivery } from './sentinel-handoff.js';

const usage = `Usage:
  cue research <question> [--buddy <name> | --clarify] [--no-wait] [--json]
  cue research --task <ID> [--no-wait] [--json]
  cue research --json [--no-wait] < response.json

Options:
  -h, --help  Show this help.
  --no-wait   Return the current task snapshot immediately.
  --json      Write one JSON object to stdout.
  --buddy     Use the exact name of a research buddy.
  --clarify   Ask follow-up questions before running one research task.

Research starts immediately and may use credits. --no-wait still submits.
For a JSON form, send action "respond", interaction_id, choice_id and answers on stdin.

Schedule management examples:
  cue research "查看定时计划"
  cue research "查看搭子「投顾」的计划「投顾早报」"
  cue research "查看计划「投顾早报」今天的历史" --json
  cue research "暂停计划「投顾早报」"
  cue research "恢复计划「投顾早报」"
For schedule_ambiguous, send action "select_schedule" and the chosen entry's interaction_id on stdin.

Schedule creation (one independent plan):
  ${scheduleUsage}
One question per schedule. In a terminal, confirm the displayed plan to save it.
For JSON confirmation, send action "confirm_schedule" and its interaction_id on stdin.
Include an offered choice_id when the schedule preview has multiple buddy matches.`;

const active = ['preparing', 'running'];
const terminalErrors = ['failed', 'canceled', 'expired'];

function validForm(form) {
  return Array.isArray(form?.fields) && form.fields.length > 0
    && form.fields.every(field => typeof field?.key === 'string' && /^f\d+$/.test(field.key) && typeof field.question === 'string'
      && (field.type === 'input' || (['radio', 'checkbox'].includes(field.type)
        && Array.isArray(field.options) && field.options.length > 0 && field.options.every(v => typeof v === 'string'))))
    && new Set(form.fields.map(f => f.key)).size === form.fields.length;
}

export async function collectAnswers(form, ask) {
  const answers = {};
  for (const { key, question, type, options } of form.fields) {
    const lines = [question];
    if (type !== 'input') lines.push(...options.map((value, i) => (i + 1) + '. ' + value));
    const hint = type === 'input' ? 'Text' : type === 'radio' ? 'One number' : 'Numbers separated by commas';
    for (;;) {
      const value = await ask(hint + ' (Enter leaves blank, :skip proceeds without answers): ', terminalText(lines.join('\n')));
      if (value === undefined) return;
      if (value === ':skip') return { disposition: 'proceed_best_effort' };
      if (!value) break;
      if (type === 'input') answers[key] = value;
      else {
        const indices = value.split(/[,，]/).map(part => part.trim());
        if (type === 'radio' && indices.length !== 1 || new Set(indices).size !== indices.length
          || !indices.every(i => /^[1-9]\d*$/.test(i) && Number(i) <= options.length)) continue;
        const selected = indices.map(i => options[Number(i) - 1]);
        answers[key] = type === 'radio' ? selected[0] : selected;
      }
      break;
    }
  }
  if (Object.keys(answers).length) return { disposition: 'answer', answers };
}

function isConfirmation(confirmation) {
  return typeof confirmation?.plan_revision === 'string' && confirmation.plan_revision.length > 0
    && Array.isArray(confirmation.choices) && confirmation.choices.length > 0 && confirmation.choices.length <= 2
    && (confirmation.form == null || (confirmation.choices.length === 1 && validForm(confirmation.form)))
    && confirmation.choices.every(choice => isTaskId(choice?.id)
      && typeof choice.label === 'string' && typeof choice.scope === 'string')
    && new Set(confirmation.choices.map(choice => choice.id)).size === confirmation.choices.length;
}

function isReport(result) {
  if (Object.hasOwn(result ?? {}, 'type') && result.type !== 'report') return false;
  if (result?.availability === 'expired') return true;
  const report = result?.report;
  return report?.schema_version === 1 && typeof report.title === 'string'
    && Boolean(researchReportBody(report.content))
    && Array.isArray(report.sources) && report.sources.every(source =>
      isTaskId(source?.id) && typeof source.title === 'string' && typeof source.type === 'string');
}

export function validSnapshot(snapshot, task) {
  if (snapshot && Object.hasOwn(snapshot, 'resolved_kind') && snapshot.resolved_kind !== 'research') return false;
  if (snapshot?.kind !== 'research' || !isTaskId(snapshot.id) || (task && snapshot.id !== task)) return false;
  switch (snapshot.status) {
    case 'needs_confirmation': return isConfirmation(snapshot.confirmation);
    case 'completed': return isReport(snapshot.result);
    case 'failed': return typeof snapshot.error?.message === 'string'
      && typeof snapshot.error.code === 'string' && typeof snapshot.error.retryable === 'boolean';
    default: return active.includes(snapshot.status) || terminalErrors.includes(snapshot.status);
  }
}

function requestFailure(json, response, task, confirming = false) {
  const { status, invalid } = response;
  if (status === 401 || status === 403) return failure(json, 3, 'invalid_credentials', 'Cue credentials are invalid or have insufficient access.');
  if (status === 402) return failure(json, 1, 'insufficient_credits', 'There are not enough Cue credits to start this research.');
  if (status === 404 && task) return failure(json, 1, 'task_not_found', 'Cue task not found.');
  if (status === 422) return failure(json, 2, 'invalid_input', 'Cue could not accept this research request.');
  if (status === 409 && !confirming) return failure(json, 1, 'idempotency_conflict', 'Cue already received a different request under this submission key.');
  const retryable = status === 408 || status === 429 || status >= 500;
  const resume = task ? ' Check the original task with cue research --task ' + task + '.' : '';
  const message = confirming ? 'Cue could not confirm that the research started.' : 'Cue Research is unavailable.';
  const code = invalid ? 'invalid_response' : status === 409 ? 'confirmation_conflict' : 'unavailable';
  return failure(json, 1, code, message + resume, retryable);
}

function terminalText(value) {
  return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

export function showChoices(confirmation) {
  return confirmation.choices.map(({ label, scope }, index) => {
    const title = terminalText(label).replace(/\s+/g, ' ').trim();
    const range = terminalText(scope).replace(/\s+/g, ' ').trim();
    return (index + 1) + '. ' + title + '\n   ' + range;
  }).join('\n');
}

function render(snapshot, json, interactionKey) {
  snapshot = withValidatedBilling(snapshot);
  const exitCode = terminalErrors.includes(snapshot.status) ? 1 : 0;
  if (json) {
    const result = interactionKey && snapshot.status === 'needs_confirmation'
      ? { ...snapshot, interaction_id: researchInteraction(snapshot, interactionKey) } : snapshot;
    return { exitCode, stdout: JSON.stringify(result) };
  }
  if (exitCode) return { exitCode, stderr: terminalText(snapshot.error?.message ?? 'Research is ' + snapshot.status + '.') };
  if (snapshot.status === 'needs_confirmation') {
    if (snapshot.confirmation.form) return { exitCode, stdout: 'Clarification pending. Read the form with cue research --task ' + snapshot.id + ' --json' };
    return { exitCode, stdout: 'Research plan for task ' + snapshot.id + '\n' + showChoices(snapshot.confirmation)
      + '\nPaid research starts after approval.' };
  }
  if (snapshot.status !== 'completed') {
    return { exitCode, stdout: 'Research task ' + snapshot.id + ' is ' + snapshot.status
      + '. Resume with cue research --task ' + snapshot.id };
  }
  const { report } = snapshot.result;
  const body = researchReportBody(report?.content);
  const lines = body
    ? [report.title, '', body.markdown ?? 'Report: ' + body.artifact.url]
    : ['The report delivery window has expired.'];
  if (body && report.sources?.length) {
    lines.push('', 'Sources', ...report.sources.map(source => '- ' + source.title + (source.url ? ' (' + source.url + ')' : '')));
  }
  if (snapshot.billing?.status === 'settled') lines.push('', 'Credits charged: ' + snapshot.billing.credits_charged);
  else if (snapshot.billing) lines.push('', 'Credits: ' + snapshot.billing.status);
  if (snapshot.balance?.status === 'available') lines.push('Available credits: ' + snapshot.balance.balance);
  else if (snapshot.balance) lines.push('Credit balance is unavailable.');
  return { exitCode, stdout: terminalText(lines.join('\n')) };
}

async function confirmResearch(send, approval) {
  const confirmation = await send(approval);
  if (confirmation.snapshot) return confirmation;
  const ambiguous = confirmation.status === 408 || confirmation.status >= 500;
  if (!ambiguous) return confirmation;
  const original = await send({ task: approval.task });
  return original.snapshot && original.snapshot.status !== 'needs_confirmation' ? original : confirmation;
}

export async function runResearch(args, {
  apiKey, loadCredential, authorize, reserveSubmission, choose, clarifyForm, chooseSchedule, confirmSchedule, readInput, onProgress, terminalResult,
  fetch: request = globalThis.fetch, now = Date.now, independentSchedules = true,
  waitMs = 60000, pollIntervalMs = 1000,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' },
        buddy: { type: 'string' }, clarify: { type: 'boolean' }, 'no-wait': { type: 'boolean' }, task: { type: 'string' } },
    });
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue research --help.');
  }
  const { values: { help, buddy, clarify, json, 'no-wait': noWait, task }, positionals } = parsed;
  if (help) return { exitCode: 0, stdout: usage };
  const [query] = positionals;
  const responding = json && !task && positionals.length === 0 && typeof readInput === 'function';
  const valid = task === undefined
    ? positionals.length === 1 && query.trim() && Buffer.byteLength(query) <= 262144
    : isTaskId(task) && positionals.length === 0;
  if (!valid && !responding) return failure(json, 2, 'invalid_arguments', 'Enter one research question, a task ID, or a JSON response. Run cue research --help.');

  const schedule = !task && query ? researchScheduleIntent(query) : undefined;
  const creation = !schedule && !task && query ? scheduleCreationIntent(query) : undefined;
  if (buddy !== undefined && (!buddy.trim() || clarify)) {
    return failure(json, 2, 'invalid_arguments', 'Use an exact buddy name without --clarify.');
  }
  if ((clarify || buddy !== undefined) && (task || responding || schedule || creation)) {
    return failure(json, 2, 'invalid_arguments', '--buddy and --clarify are only for new, one-time research.');
  }
  const researchOptions = buddy ? { buddy_name: buddy.trim() } : clarify ? { clarify: true } : {};
  if (creation?.error) return scheduleInputFailure(json, creation.error);
  if (independentSchedules && schedule?.item !== undefined) return scheduleInputFailure(json, 'independent_schedules_only');
  const mutatingSchedule = ['pause', 'resume'].includes(schedule?.action);
  if (schedule?.history && mutatingSchedule) {
    return failure(json, 2, 'invalid_schedule_intent', 'Use separate requests for schedule history and pause or resume.');
  }

  if (schedule?.item !== undefined && !mutatingSchedule) {
    return failure(json, 2, 'invalid_schedule_intent', 'Use a schedule item selector with pause or resume.');
  }
  if (schedule?.item === '') {
    return failure(json, 2, 'schedule_item_required', 'Enter the exact audience item label or ref.');
  }

  const credential = await taskCredential({ apiKey, loadCredential, authorize: responding ? undefined : authorize, json, noWait });
  if (credential.result) return credential.result;
  if (credential.error) return failure(json, 3, credential.error.code, credential.error.message);
  const key = credential.apiKey;
  const send = options => requestTaskSnapshot(request, key, validSnapshot, options);

  if (creation) return createSchedulePreview(creation.body, {
    request, key, json, confirmSchedule: noWait ? undefined : confirmSchedule, reserveSubmission,
  });
  if (schedule) return runResearchSchedule(schedule, {
    request, key, sendTask: send, renderTask: snapshot => render(snapshot, false), json, chooseSchedule, now, independentSchedules,
  });

  let response;
  if (responding) {
    try {
      const input = await readInput();
      const selection = independentSchedules && selectedSchedule(input, key);
      if (selection) {
        if (!selection.selected) return failure(json, 2, 'invalid_schedule_interaction',
          'Choose an offered schedule using the same Cue credential.');
        return runResearchSchedule(selection, {
          request, key, sendTask: send, json, independentSchedules, now: () => selection.requestedAt,
        });
      }
      const scheduleApproval = scheduleResponse(input, key);
      if (scheduleApproval) {
        if (!scheduleApproval.draftId) return failure(json, 2, 'invalid_schedule_interaction',
          'The schedule confirmation could not be verified. Use an unexpired preview and the same Cue credential.');
        return confirmScheduleCreation(scheduleApproval, { request, key, json });
      }
      response = researchResponse(input, key);
    } catch {
      response = undefined;
    }
    if (!response) return failure(json, 2, 'invalid_interaction', 'This research response could not be verified. Use an unexpired plan and the same Cue credential.');
  }

  let reservation;
  if (!task && !response && reserveSubmission) {
    try {
      reservation = await reserveSubmission({ apiKey: key, query, kind: 'research', ...researchOptions });
    } catch {
      return failure(json, 1, 'submission_state_unavailable', 'Research stopped before submission because Cue could not save the recovery state.', true);
    }
  }
  const initial = response ? await confirmResearch(send, response) : await send(task ? { task } : {
    body: { kind: 'research', input: { query, ...researchOptions } },
    idempotencyKey: reservation?.idempotencyKey ?? randomUUID(),
  });
  if (!initial.snapshot) return requestFailure(json, initial, response?.task ?? task, Boolean(response));

  return deliverResearch(initial.snapshot, {
    request, key, task, json, noWait, choose, clarifyForm, reservation, terminalResult, onProgress, waitMs, pollIntervalMs,
  });
}

export async function deliverResearch(snapshot, {
  request, key, task, json, noWait, choose, clarifyForm, reservation, terminalResult, onProgress, waitMs = 60000, pollIntervalMs = 1000,
}) {
  const routed = snapshot.resolved_kind === 'research';
  const validate = (data, id) => validSnapshot(data, id) && (!routed || data.resolved_kind === 'research');
  const send = options => requestTaskSnapshot(request, key, validate, options);
  const delivered = result => ({ ...result, confirmDelivery: reservation?.confirmDelivery });
  const deliverSnapshot = () => {
    const interactionKey = task && !snapshot.confirmation?.form ? undefined : key;
    const result = render(snapshot, json, interactionKey);
    const lookup = sentinelAfterDelivery(snapshot, { enabled: terminalResult && !json, request, key });
    return delivered(lookup ? { ...result, sentinelLink: lookup } : result);
  };
  if (noWait) return deliverSnapshot();

  const polling = { waitMs, pollIntervalMs, reportProgress: taskProgressReporter(json ? undefined : onProgress) };
  const prepared = await pollTaskSnapshot(send, snapshot, polling);
  if (!prepared.snapshot) return delivered(requestFailure(json, prepared, snapshot.id));
  snapshot = prepared.snapshot;
  if (snapshot.status === 'needs_confirmation' && !json && !task) {
    const { form, choices } = snapshot.confirmation;
    const response = form ? await clarifyForm?.(form) : undefined;
    const choiceId = form ? (response && choices[0].id) : await choose?.(snapshot.confirmation);
    if (snapshot.confirmation.choices.some(choice => choice.id === choiceId)) {
      const confirmation = await confirmResearch(send, {
        task: snapshot.id,
        body: { choice_id: choiceId, plan_revision: snapshot.confirmation.plan_revision, ...response },
      });
      if (!confirmation.snapshot) return delivered(requestFailure(json, confirmation, snapshot.id, true));
      snapshot = confirmation.snapshot;
      const current = await pollTaskSnapshot(send, snapshot, polling);
      if (!current.snapshot) return delivered(requestFailure(json, current, snapshot.id));
      snapshot = current.snapshot;
    }
  }

  if (snapshot.status === 'completed') snapshot = await addTaskCredits(snapshot, request, key);
  return deliverSnapshot();
}

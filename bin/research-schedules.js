import { stripVTControlCharacters } from 'node:util';

import { failure, isTaskId, requestCueJson } from './api.js';
import { scheduleSelection } from './research-interaction.js';

const path = 'research/schedules';
const clean = value => stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, ' ');
const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;
const invalid = { status: 502, invalid: true };

function dateFormatter(timezone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

function isSchedule(schedule) {
  if (!isTaskId(schedule?.schedule_id) || !['single', 'group'].includes(schedule.kind) || !nonEmpty(schedule.name)
    || !nonEmpty(schedule.timezone) || !nonEmpty(schedule.revision) || typeof schedule.is_active !== 'boolean') return false;
  try {
    dateFormatter(schedule.timezone);
    return true;
  } catch {
    return false;
  }
}

function isReport(report) {
  if (report?.format === 'unavailable') return true;
  if (report?.format === 'json') return isTaskId(report.task_id);
  if (report?.format !== 'link' || !nonEmpty(report.url)) return false;
  return /^(?:\/(?![\\/])|https?:\/\/)[^\u0000-\u0020\u007f]*$/iu.test(report.url);
}

function isRun(run, allowUnknownTime) {
  if (!nonEmpty(run?.status)) return false;
  const time = run.scheduled_for;
  const knownTime = typeof time === 'string' && Number.isFinite(Date.parse(time));
  return (knownTime || (allowUnknownTime && time == null))
    && (run.reports === undefined || (Array.isArray(run.reports) && run.reports.every(isReport)));
}

function success(json, data, text) {
  return { exitCode: 0, stdout: json ? JSON.stringify(data) : text };
}

function scheduleFailure(json, response) {
  const { status } = response;
  if (status === 401 || status === 403) return failure(json, 3, 'invalid_credentials', 'Cue credentials are invalid or have insufficient access.');
  if (status === 404) return failure(json, 1, 'schedule_not_found', 'Cue schedule not found.');
  if (status === 422) return failure(json, 2, 'invalid_input', 'Cue could not accept this schedule request.');
  if (response.invalid) return failure(json, 1, 'invalid_response', 'Cue returned an invalid schedule response.');
  return failure(json, 1, 'unavailable', 'Cue schedule management is unavailable.', status === 408 || status === 429 || status >= 500);
}

function matchingPath(resource, filters) {
  const search = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== undefined && value !== ''));
  return search.size ? resource + '?' + search : resource;
}

async function readPages(send, resource, filters, validate) {
  const items = [];
  const cursors = new Set();
  let cursor;
  do {
    const response = await send(matchingPath(resource, { ...filters, cursor }));
    if (response.status) return response;
    const { items: page, next_cursor: next } = response.data ?? {};
    if (!Array.isArray(page) || !page.every(validate) || (next != null && !nonEmpty(next)) || cursors.has(next)) return invalid;
    items.push(...page);
    cursor = next;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return { data: { items, next_cursor: null } };
}

function scheduleLine(schedule) {
  return clean(schedule.name) + ' (' + schedule.schedule_id + ') · '
    + (schedule.is_active ? 'Active' : 'Paused') + ' · ' + schedule.timezone;
}

export function showScheduleChoices(schedules) {
  return schedules.map((schedule, index) => {
    const buddy = [schedule.buddy_name, schedule.buddy?.name, schedule.buddy].find(nonEmpty);
    return (index + 1) + '. ' + scheduleLine(schedule) + (buddy ? ' · ' + clean(buddy) : '');
  }).join('\n');
}

function historyDate(date, timezone, now) {
  if (!date) return undefined;
  const relative = ['today', 'yesterday', '今天', '今日', '昨天', '昨日'].includes(date);
  if (!relative) {
    const parsed = new Date(date);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
  }
  const parts = dateFormatter(timezone).formatToParts(now());
  const local = ['year', 'month', 'day'].map(type => parts.find(part => part.type === type).value).join('-');
  if (['today', '今天', '今日'].includes(date)) return local;
  const previous = new Date(local + 'T00:00:00Z');
  previous.setUTCDate(previous.getUTCDate() - 1);
  return previous.toISOString().slice(0, 10);
}

function localTimeFormatter(schedule) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: schedule.timezone, dateStyle: 'medium', timeStyle: 'short',
  });
}

function scheduleDetail(schedule) {
  const lines = [scheduleLine(schedule)];
  if (typeof schedule.next_run_at === 'string' && Number.isFinite(Date.parse(schedule.next_run_at))) {
    lines.push('Next run: ' + localTimeFormatter(schedule).format(new Date(schedule.next_run_at)));
  }
  if (Array.isArray(schedule.items)) {
    for (const item of schedule.items) {
      if (nonEmpty(item?.label) && typeof item.effective_is_active === 'boolean') {
        lines.push('- ' + clean(item.label) + ' · ' + (item.effective_is_active ? 'Active' : 'Paused'));
      }
    }
  }
  return lines.join('\n');
}

function runBilling(billing) {
  if (['reported', 'settled'].includes(billing?.status) && typeof billing.credits_charged === 'string'
    && /^[0-9]+(?:\.[0-9]+)?$/u.test(billing.credits_charged)) return ['Credits charged: ' + billing.credits_charged];
  if (['pending', 'unavailable'].includes(billing?.status)) return ['Credits: ' + billing.status];
  return [];
}

function historyText(schedule, items, renderTask) {
  const localTime = localTimeFormatter(schedule);
  const lines = items.flatMap(run => [
    (run.scheduled_for == null ? 'Unknown run time' : localTime.format(new Date(run.scheduled_for)))
      + ' · ' + (run.status === 'pending_confirmation' ? 'Run status awaiting verification' : clean(run.status)),
    ...(run.reports ?? []).map(report => {
      const title = nonEmpty(report.title) ? clean(report.title) : 'Report';
      if (report.format === 'link') return title + ': ' + report.url;
      if (report.format === 'unavailable') return title + ': Report unavailable.';
      if (report.error) return title + ': ' + report.error.message;
      const shown = renderTask(run.billing ? { ...report.task, billing: undefined } : report.task);
      return shown.stdout ?? shown.stderr;
    }),
    ...runBilling(run.billing),
  ]);
  return [scheduleLine(schedule), ...(lines.length ? lines : ['No scheduled runs found.'])].join('\n');
}

async function readHistory(send, sendTask, renderTask, resource, schedule, date, now, json) {
  const day = historyDate(date, schedule.timezone, now);
  if (day === null) return failure(json, 2, 'invalid_input', 'Enter a valid date in YYYY-MM-DD format.');
  const history = await readPages(send, resource + '/runs', { timezone: schedule.timezone, date: day },
    run => isRun(run, schedule.kind === 'single'));
  if (history.status) return scheduleFailure(json, history);

  const tasks = new Map();
  let firstError;
  for (const run of history.data.items) {
    for (const report of run.reports ?? []) {
      if (report.format !== 'json') continue;
      delete report.task;
      delete report.error;
      if (!tasks.has(report.task_id)) {
        const response = await sendTask({ task: report.task_id });
        if (!response.snapshot) {
          const result = response.status === 404
            ? failure(true, 1, 'task_not_found', 'The original Research task was not found.')
            : scheduleFailure(true, response);
          const { error } = JSON.parse(result.stdout);
          firstError ??= { exitCode: result.exitCode, error };
          tasks.set(report.task_id, { error });
        } else {
          tasks.set(report.task_id, { task: response.snapshot });
        }
      }
      Object.assign(report, tasks.get(report.task_id));
    }
  }
  const data = { schedule, ...history.data, ...(firstError && { error: firstError.error }) };
  const result = success(json, data, json ? undefined : historyText(schedule, data.items, renderTask));
  return firstError ? { ...result, exitCode: firstError.exitCode } : result;
}

function groupItems(schedule) {
  return schedule.kind === 'group' && Array.isArray(schedule.items) ? schedule.items : [];
}

function mutationText(schedule, ref) {
  const line = scheduleLine(schedule);
  if (ref === undefined) return line;
  const item = groupItems(schedule).find(candidate => candidate?.ref === ref);
  if (typeof item?.is_active !== 'boolean') return line;
  return line + '\n' + clean(nonEmpty(item.label) ? item.label : ref) + ' · ' + (item.is_active ? 'Active' : 'Paused');
}

async function writeSchedule(send, read, resource, isSelected, schedule, { action, item }, json) {
  const isActive = action === 'resume';
  let ref;
  if (item !== undefined) {
    const items = groupItems(schedule);
    const matches = items.filter(entry => entry?.ref === item || entry?.label === item);
    if (!matches.length) return failure(json, 1, 'schedule_item_not_found', 'Cue schedule item not found.');
    ref = matches[0].ref;
    if (matches.length > 1 || items.filter(entry => entry?.ref === ref).length > 1) {
      return failure(json, 1, 'schedule_item_ambiguous', 'Several audience items match. Specify a unique item label or ref.');
    }
    if (!nonEmpty(ref) || ref !== ref.trim() || ['.', '..'].includes(ref) || /[\p{Cc}\p{Cs}]/u.test(ref)) {
      return scheduleFailure(json, invalid);
    }
  }

  const confirms = data => {
    if (!isSelected(data) || data.kind !== schedule.kind) return false;
    if (ref === undefined) return data.is_active === isActive;
    const matches = groupItems(data).filter(entry => entry?.ref === ref);
    return matches.length === 1 && matches[0].is_active === isActive;
  };
  const writePath = ref === undefined ? resource : resource + '/items/' + encodeURIComponent(ref);
  const written = await send(writePath, {
    method: 'PATCH',
    body: { is_active: isActive, expected_revision: schedule.revision },
  });

  const conflict = written.status === 409;
  const uncertain = written.status === 408 || written.status >= 500;
  if (written.status && !conflict && !uncertain) return scheduleFailure(json, written);
  if (!written.status && confirms(written.data)) return success(json, written.data, mutationText(written.data, ref));

  const refreshed = await read();
  if (!written.status && !refreshed.status && confirms(refreshed.data)) {
    return success(json, refreshed.data, mutationText(refreshed.data, ref));
  }
  const message = conflict ? 'The schedule changed. Review its current state before retrying.'
    : 'Cue could not confirm the schedule update. Review the current state before retrying.';
  const result = failure(json, 1, conflict ? 'schedule_revision_conflict' : 'schedule_update_unconfirmed', message);
  if (refreshed.status || refreshed.data.kind !== schedule.kind) return result;
  return json ? { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), schedule: refreshed.data }) }
    : { ...result, stderr: message + '\n' + mutationText(refreshed.data, ref) };
}

export async function runResearchSchedule(intent, options) {
  const { request, key, json, chooseSchedule, now, independentSchedules } = options;
  const send = (resource, params = {}) => requestCueJson(request, key, resource, params);
  if (intent.selected) return followSchedule(intent.selected, intent, send, options);
  const { action, name, buddy } = intent;
  if (!name && ['pause', 'resume', 'history'].includes(action) && !buddy) {
    return failure(json, 2, 'schedule_name_required', 'Enter the schedule name or buddy.');
  }
  const matches = await readPages(send, path, { name, buddy },
    schedule => (independentSchedules && schedule?.kind === 'group') || isSchedule(schedule));
  if (matches.status) return scheduleFailure(json, matches);
  const visible = independentSchedules ? matches.data.items.filter(schedule => schedule.kind === 'single') : matches.data.items;
  const namedWrite = independentSchedules && name && ['pause', 'resume'].includes(action);
  const matchesName = data => data.name.toLowerCase() === name.toLowerCase();
  const exact = independentSchedules && name ? visible.filter(matchesName) : [];
  const eligible = namedWrite || exact.length ? exact : visible;
  const candidates = [...new Map(eligible.map(schedule => [schedule.schedule_id, schedule])).values()];
  if (action === 'list') {
    return success(json, { ...matches.data, items: candidates }, candidates.length ? candidates.map(scheduleLine).join('\n') : 'No schedules found.');
  }
  if (!candidates.length) return scheduleFailure(json, { status: 404 });

  let selected = candidates[0];
  if (candidates.length > 1) {
    const choice = !json && chooseSchedule ? await chooseSchedule(candidates) : undefined;
    selected = candidates.find(schedule => schedule.schedule_id === choice);
    if (!selected) {
      const message = 'Several schedules match. Choose a schedule or specify its name and buddy.';
      const result = failure(json, 1, 'schedule_ambiguous', message);
      if (!json) return { ...result, stderr: message + '\n' + showScheduleChoices(candidates) };
      const requestedAt = now();
      const choices = independentSchedules ? candidates.map(candidate => ({
        ...candidate, interaction_id: scheduleSelection(candidate, intent, key, requestedAt),
      })) : candidates;
      return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), choices }) };
    }
  }
  return followSchedule(selected, intent, send, options);
}

async function followSchedule(selected, intent, send, { sendTask, renderTask, json, now, independentSchedules }) {
  const { action, name } = intent;
  const namedWrite = independentSchedules && name && ['pause', 'resume'].includes(action);
  const resource = path + '/' + encodeURIComponent(selected.schedule_id);
  const isSelected = data => isSchedule(data) && data.schedule_id === selected.schedule_id
    && (!independentSchedules || data.kind === 'single') && (!namedWrite || data.name.toLowerCase() === name.toLowerCase());
  const read = async () => {
    const response = await send(resource);
    return response.status || isSelected(response.data) ? response : invalid;
  };
  const current = await read();
  if (current.status) return scheduleFailure(json, current);
  const schedule = current.data;
  if (intent.selected && (schedule.revision !== selected.revision || schedule.name !== selected.name
    || schedule.timezone !== selected.timezone)) {
    return failure(json, 1, 'schedule_revision_conflict', 'The schedule changed. Review it before choosing again.');
  }

  if (action === 'detail') return success(json, schedule, json ? undefined : scheduleDetail(schedule));
  if (action === 'history') return readHistory(send, sendTask, renderTask, resource, schedule, intent.date, now, json);

  return writeSchedule(send, read, resource, isSelected, schedule, intent, json);
}

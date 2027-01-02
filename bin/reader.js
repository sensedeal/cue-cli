import { submissionFailure } from './task-submission.js';
import { zh } from './locale.js';
import { randomUUID } from 'node:crypto';
import { parseArgs, stripVTControlCharacters } from 'node:util';

import { acceptedTaskError, failure, isTaskId, pollTaskSnapshot, requestTaskSnapshot, taskProgressReporter } from './api.js';
import { taskCredential } from './credentials.js';
import { addTaskCredits, appendCredits, isCreditAmount, withValidatedBilling } from './credit.js';
import { checkLocalSource, requestUploadReference, sameLocalSource } from './reader-local.js';
import { findReaderOperation, rememberReaderOperation } from './reader-recovery.js';

const usage = zh ? `用法:
  cue reader <URL> [--detail <格式>] [--no-wait] [--json]
  cue reader <文件路径> [--detail <格式>] [--json]
  cue reader --task <ID> [--no-wait] [--json]

支持 API Key 或设备登录。解析公开网页链接或指定的本地文件。文件直接上传，无需另装 Bridge。
网址解析正文最多缓存 10 分钟，请及时保存。结果过期后仍可用原任务号查账。
--detail  默认 text，原文定位用 grounded，支持版面解析的 PDF 可用 layout。
--no-wait  提交网址或续查时立即返回当前状态。本地文件首次解析请保持终端运行。
--json  返回一个 JSON 对象。中断后在原设备上用 --task 续查，无需重新上传。
-h, --help  显示帮助。` : `Usage:
  cue reader <URL> [--detail <level>] [--no-wait] [--json]
  cue reader <PATH> [--detail <level>] [--json]
  cue reader --task <ID> [--no-wait] [--json]

Save URL results immediately. Temporary content is cached for up to 10 minutes. Keep the task ID for billing.
Reader accepts a Cue API Key or device authorization.
Specify one local file to upload it to Cue. No directory access is granted.

Options:
  -h, --help        Show this help.
  --detail <level>  For URLs and local files, request text (default),
                    grounded for source positions, or layout for supported PDFs.
  --no-wait         Return a URL submission or task query snapshot immediately.
  --json            Write one JSON object to stdout.`;

const levels = ['text', 'grounded', 'layout'];
const errors = ['failed', 'canceled', 'expired'];
const activeStatuses = ['preparing', 'running'];

function validUrl(input) {
  if (typeof input !== 'string' || !/^https?:\/\//i.test(input) || /\s/.test(input)) return false;
  try {
    const url = new URL(input);
    return url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

const bundleType = 'application/vnd.cue.omni-result-bundle+json; version=1';

function bundleBody({ text, detail }) {
  try {
    const data = JSON.parse(text);
    if (data?.protocol_version !== 'omni.result_bundle.v1' || data.detail !== detail) return;
    if (data.grounding?.value?.detail != null && data.grounding.value.detail !== detail) return;
    const body = data.content?.text ?? data.markdown;
    if (typeof body === 'string') return body;
  } catch { /* Reject malformed bundles without resubmitting. */ }
}

function validSnapshot(snapshot, task, expectedDetail) {
  if (snapshot?.kind !== 'reader' || !isTaskId(snapshot.id) || (task && snapshot.id !== task)) return false;
  if (snapshot.status === 'completed') {
    const { detail, media_type: mediaType, text, artifact, grounding, availability } = snapshot.result ?? {};
    if (availability === 'expired') return true;
    if (availability === 'local') return Boolean(task) && !expectedDetail && Object.keys(snapshot.result).length === 1;
    if (expectedDetail && detail !== expectedDetail) return false;
    const hasText = typeof text === 'string';
    if (mediaType === bundleType) {
      return ['grounded', 'layout'].includes(detail) && hasText && !artifact && bundleBody(snapshot.result) !== undefined;
    }
    const hasArtifact = artifact?.media_type === mediaType && validUrl(artifact?.url);
    return levels.includes(detail) && typeof mediaType === 'string' && hasText !== Boolean(hasArtifact)
      && (detail === 'text' || (grounding !== null && typeof grounding === 'object'));
  }
  if (snapshot.status === 'failed') {
    return typeof snapshot.error?.code === 'string' && typeof snapshot.error.message === 'string'
      && typeof snapshot.error.retryable === 'boolean';
  }
  return ['preparing', 'running', 'canceled', 'expired'].includes(snapshot.status);
}

function requestFailure(json, response, task, local) {
  if (response.status === 401 || response.status === 403) {
    return failure(json, 3, 'invalid_credentials', 'Cue credentials are invalid or have insufficient access.');
  }
  if (response.status === 402) return failure(json, 1, 'insufficient_credits', 'There are not enough Cue credits to parse this source.');
  if (response.status === 404 && task) return failure(json, 1, 'task_not_found', 'Cue task not found.');
  if (response.status === 409) return failure(json, 1, 'idempotency_conflict', 'Cue already received a different request under this submission key.');
  if (response.status === 410 && local) return failure(json, 1, 'reader_upload_expired', 'The local upload reference expired. Cue kept the original submission recovery state.');
  if (response.status === 422 && response.code === 'unsupported_reader_detail') {
    return failure(json, 2, response.code, 'The requested Reader detail is unavailable. No alternative was submitted.');
  }
  if (response.status === 422) return failure(json, 2, 'invalid_input', 'Cue could not accept this ' + (local ? 'file reference' : 'URL') + ' and detail level.');
  const retryable = [408, 429].includes(response.status) || response.status >= 500;
  const resume = task ? ' Check the original task with cue reader --task ' + task + '.' : ' Repeat the same command to check your submission.';
  return failure(json, 1, response.invalid ? 'invalid_response' : 'unavailable', 'Cue Reader is unavailable.' + resume, retryable);
}

function terminalText(value) {
  return stripVTControlCharacters(value).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

function render(snapshot, json) {
  snapshot = withValidatedBilling(snapshot);
  const exitCode = errors.includes(snapshot.status) ? 1 : 0;
  if (json) return { exitCode, stdout: JSON.stringify(snapshot) };
  if (exitCode) {
    const lines = [snapshot.error?.message ?? 'Reader task is ' + snapshot.status + '.'];
    if (snapshot.billing?.status === 'settled' && isCreditAmount(snapshot.billing.credits_charged)) appendCredits(lines, snapshot);
    return { exitCode, stderr: terminalText(lines.join('\n')) };
  }
  if (snapshot.status !== 'completed') {
    return { exitCode, stdout: 'Reader task ' + snapshot.id + ' is ' + snapshot.status
      + '. Resume with cue reader --task ' + snapshot.id };
  }
  const { text, artifact, availability } = snapshot.result;
  if (availability === 'local') {
    const lines = [`Reader task ${snapshot.id} completed. Run cue reader --task ${snapshot.id} on the original device to retrieve the result.`];
    appendCredits(lines, snapshot);
    return { exitCode, stdout: lines.join('\n') };
  }
  const body = snapshot.result.media_type === bundleType ? bundleBody(snapshot.result) : text;
  const lines = [availability === 'expired'
    ? (zh
      ? '解析结果已过期。请先查看已保存的副本。重新提交原网址或文件可能再次消耗积分。'
      : 'The parsed result delivery window has expired. Check for a saved copy first. Resubmitting the URL or file may incur another charge.')
    : body ?? 'Parsed result: ' + artifact.url];
  appendCredits(lines, snapshot);
  return { exitCode, stdout: terminalText(lines.join('\n')) };
}

function localFailure(snapshot, json, code, message, retryable = true) {
  const error = { code, message: 'Reader task ' + snapshot.id + ' was accepted. ' + message, retryable };
  return json ? { exitCode: 1, stdout: JSON.stringify({ ...snapshot, error }) } : { exitCode: 1, stderr: error.message };
}

function withLocalBilling(snapshot, billing) {
  const charged = billing?.credits_charged;
  const amount = typeof charged === 'number' && Number.isFinite(charged) && charged >= 0
    ? charged.toFixed(4) : undefined;
  if (isCreditAmount(amount) && Number(amount) === charged
    && !(snapshot.billing?.status === 'settled' && isCreditAmount(snapshot.billing.credits_charged))) {
    return { ...snapshot, billing: { status: 'settled', credits_charged: amount } };
  }
  return withValidatedBilling(snapshot);
}

function localStop(snapshot, json, error, hasBinding = false) {
  const code = error?.code;
  if (code === 'local_upload_unconfirmed') {
    return localFailure(snapshot, json, code,
      'Upload is not confirmed. Do not resubmit the file. If the original upload completes, use cue reader --task ' + snapshot.id + ' on this device.', false);
  }
  if (code === 'local_operation_expired' || code === 'local_operation_canceled') {
    const status = code === 'local_operation_expired' ? 'expired' : 'canceled';
    const message = 'Reader task ' + snapshot.id + ': the original Bridge operation ' + status + '.';
    return render({ ...withLocalBilling(snapshot, error.billing), status, error: { code, message, retryable: false } }, json);
  }
  // A Bridge request can fail before an operation is identified. Keep the server task state.
  if (code === 'local_detail_unavailable' || code === 'local_bridge_failed') {
    const message = code === 'local_detail_unavailable'
      ? 'The requested detail is unavailable. No alternative was submitted.'
      : 'Bridge could not complete this request. Do not repeat the submission.';
    const receipt = withLocalBilling(snapshot, error.billing);
    const recovery = hasBinding && code === 'local_bridge_failed'
      ? ' To check the original result on this device, run cue reader --task ' + snapshot.id + '.'
      : '';
    const output = localFailure(receipt, json, code, message + recovery, false);
    if (!json && receipt.billing?.status === 'settled') {
      output.stderr += '\n\nCredits charged: ' + receipt.billing.credits_charged;
    }
    return output;
  }
}

function renderLocalResult(snapshot, { billing, ...result }, json) {
  const completed = { ...withLocalBilling(snapshot, billing), status: 'completed', result };
  if (!validSnapshot(completed)) throw new Error('Invalid local result.');
  const output = render(completed, json);
  if (!json) {
    output.stdout = 'Reader task ' + snapshot.id + ' completed.\n\n' + output.stdout;
    if (result.delivery_status === 'cleanup_pending') output.stderr = 'Reader returned the result. Bridge cleanup is still pending.';
  }
  return output;
}

export async function runReader(args, {
  apiKey, loadCredential, authorize, reserveSubmission, onProgress, onReaderTask, onLocalReaderAccepted, fetch: request = globalThis.fetch,
  waitMs = 60000, pollIntervalMs = 1000, cwd, env = process.env, parseLocalFile, resumeLocalOperation,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args, allowPositionals: true,
      options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, detail: { type: 'string' },
        'no-wait': { type: 'boolean' }, task: { type: 'string' } },
    });
  } catch {
    return failure(args.includes('--json'), 2, 'invalid_arguments', 'Invalid options. Run cue reader --help.');
  }
  const { values: { help, json, detail, 'no-wait': noWait, task }, positionals } = parsed;
  if (help) return { exitCode: 0, stdout: usage };
  if (detail !== undefined && !levels.includes(detail)) {
    return failure(json, 2, 'invalid_arguments', zh
      ? '--detail 仅支持 text、grounded 或 layout。'
      : '--detail must be text, grounded, or layout.');
  }
  const [source] = positionals;
  const valid = task === undefined
    ? positionals.length === 1 && source.trim()
    : isTaskId(task) && positionals.length === 0 && detail === undefined;
  if (!valid) return failure(json, 2, 'invalid_arguments', 'Enter one URL, one local path, or a task ID. Run cue reader --help.');
  const isLocal = !task && !/^https?:/i.test(source);
  if (!task && !isLocal && (!validUrl(source) || !/^https:/i.test(source))) {
    return failure(json, 2, 'invalid_url', 'Enter a public HTTPS URL without embedded credentials.');
  }
  if (isLocal && noWait) return failure(json, 2, 'local_handoff_unavailable', 'Local files require a foreground Reader session. Run without --no-wait.');
  let parse = parseLocalFile;
  let bridge;
  const file = isLocal ? await checkLocalSource(source, {
    cwd, json,
    prepareParse: parse ? undefined : async () => {
      bridge = await import('./reader-bridge.js');
      await bridge.requireFileIdentitySupport();
      parse = bridge.parseLocalFile;
    },
  }) : undefined;
  if (file?.exitCode) return file;

  const credential = await taskCredential({ apiKey, loadCredential, authorize: task ? undefined : authorize, json, noWait });
  if (credential.result) return credential.result;
  if (credential.error) return failure(json, 3, credential.error.code, credential.error.message);
  const key = credential.apiKey;
  if (bridge && !(await bridge.supportsLocalUploadKey(key))) {
    return failure(json, 1, 'local_bridge_key_unsupported',
      'The installed Reader Bridge does not support ordinary API Keys for local uploads. Update Cue CLI to a build with a compatible Reader Bridge.');
  }
  if (bridge && !(await bridge.supportsExactFile())) {
    return failure(json, 1, 'local_bridge_file_unsupported',
      'Update Cue CLI to a build with single-file support before uploading a local file.');
  }
  const validate = (snapshot, id) => validSnapshot(snapshot, id, task || isLocal ? undefined : detail ?? 'text');
  const send = options => requestTaskSnapshot(request, key, validate, options);
  const localDetail = detail ?? 'text';
  let input = task || isLocal ? undefined : { source: { url: source }, ...(detail && detail !== 'text' && { detail }) };
  let reservation;
  if (!task && reserveSubmission) {
    try {
      const query = isLocal ? ['local', file.path, file.identity, localDetail] : input;
      reservation = await reserveSubmission({ apiKey: key, query: JSON.stringify(query), kind: 'reader' });
    } catch (error) {
      return submissionFailure(json, error);
    }
  }
  const idempotencyKey = task ? undefined : reservation?.idempotencyKey ?? randomUUID();
  let uploadRef;
  if (isLocal) {
    if (!(await sameLocalSource(file))) {
      return failure(json, 2, 'local_file_changed', 'The approved file changed before registration.');
    }
    const reference = await requestUploadReference(request, key, idempotencyKey, file.metadata);
    if (!reference.uploadRef) return requestFailure(json, reference, undefined, true);
    uploadRef = reference.uploadRef;
    input = { upload_ref: uploadRef, detail: localDetail };
  }
  const accepted = await send(task ? { task } : {
    body: { kind: 'reader', input }, idempotencyKey,
  });
  if (!accepted.snapshot) return requestFailure(json, accepted, task, isLocal);
  onReaderTask?.(accepted.snapshot.id);
  const delivered = result => ({ ...result, confirmDelivery: reservation?.confirmDelivery });
  if (noWait) return delivered(render(accepted.snapshot, json));
  const { snapshot: initialSnapshot } = accepted;
  const localComplete = initialSnapshot.status === 'completed' && initialSnapshot.result?.availability === 'local';
  const receiptExpired = initialSnapshot.status === 'failed' && initialSnapshot.error?.code === 'reader_expired';
  if (task && (activeStatuses.includes(initialSnapshot.status) || localComplete || receiptExpired)) {
    const binding = await findReaderOperation(key, task, env);
    if (receiptExpired && !binding?.operationId) return render(initialSnapshot, json);
    if (binding) {
      try {
        const resume = resumeLocalOperation ?? (await import('./reader-bridge.js')).resumeLocalOperation;
        if (!receiptExpired) taskProgressReporter(json ? undefined : onProgress)?.(initialSnapshot);
        const onDiscoveredOperation = operationId => rememberReaderOperation(key, env, { ...binding, operationId });
        const recovered = await resume({ ...binding, waitMs, onDiscoveredOperation });
        const snapshot = { ...initialSnapshot };
        if (receiptExpired) delete snapshot.error;
        return renderLocalResult(snapshot, recovered, json);
      } catch (error) {
        if (receiptExpired) return render(initialSnapshot, json);
        if (error?.code === 'local_operation_not_confirmed') {
          return localFailure(initialSnapshot, json, error.code, 'No local operation is confirmed yet. Stop automatic retries. Do not resubmit the file. If confirmation arrives later, check this task on the original device.', false);
        }
        if (error?.code === 'local_resume_bridge_unsupported') {
          return localFailure(initialSnapshot, json, error.code, 'Use a Cue CLI release whose bundled Reader Bridge supports recovery before the first response, then retry this task.');
        }
        const stopped = localStop(initialSnapshot, json, error, true);
        if (stopped) return stopped;
        return localFailure(initialSnapshot, json, 'local_resume_unavailable', 'The original Bridge operation could not deliver a result.');
      }
    }
    if (localComplete) return render(initialSnapshot, json);
  }
  if (isLocal) {
    const { snapshot } = accepted;
    if (!activeStatuses.includes(snapshot.status)) return delivered(render(snapshot, json));
    if (!(await sameLocalSource(file))) {
      return localFailure(snapshot, json, 'local_file_changed', 'The approved file changed before parsing began.');
    }
    let savedBinding = false;
    try {
      taskProgressReporter(json ? undefined : onProgress)?.(snapshot);
      const onOperation = async operation => {
        await rememberReaderOperation(key, env, { ...operation, taskId: snapshot.id, uploadRef, detail: localDetail });
        if (!savedBinding) {
          savedBinding = true;
          if (!json) onLocalReaderAccepted?.(snapshot.id);
        }
      };
      const result = await parse({ ...file, uploadRef, detail: localDetail, apiKey: key, waitMs, onOperation });
      const output = renderLocalResult(snapshot, result, json);
      return result.delivery_status === 'cleanup_pending' ? output : delivered(output);
    } catch (error) {
      if (error?.code === 'local_file_changed') {
        return localFailure(snapshot, json, 'local_file_changed', 'The approved file changed before parsing began. Select the current file to approve it again.', false);
      }
      if (error?.code === 'local_recovery_unavailable') {
        return localFailure(snapshot, json, 'local_recovery_unavailable', 'The local Reader recovery record could not be saved.');
      }
      const stopped = localStop(snapshot, json, error, savedBinding);
      if (stopped) return stopped;
      const resume = savedBinding ? ' Run cue reader --task ' + snapshot.id + ' to resume.' : ' Repeat the same command to retry the original submission.';
      return localFailure(snapshot, json, 'local_parse_unavailable', 'The local Bridge did not deliver a result.' + resume);
    }
  }

  const current = await pollTaskSnapshot(send, accepted.snapshot, {
    waitMs, pollIntervalMs, renewOnResponse: true, reportProgress: taskProgressReporter(json ? undefined : onProgress),
  });
  if (!current.snapshot) return delivered(acceptedTaskError(requestFailure(json, current, accepted.snapshot.id), accepted.snapshot));
  let { snapshot } = current;
  if (snapshot.status === 'completed') snapshot = await addTaskCredits(snapshot, request, key);
  return delivered(render(snapshot, json));
}

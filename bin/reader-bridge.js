import { createHash } from 'node:crypto';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { isDeviceKey } from './credentials.js';
import { sameLocalSource } from './reader-local.js';
import { isReaderOperationId } from './reader-recovery.js';

// Match the bundled Bridge's direct text and grounding delivery profiles.
const maxTextBytes = 256 * 1024 * 1024;
const maxBundleBytes = 64 * 1024 * 1024;
const initialStatusIntervalMs = 1000;
const maxStatusIntervalMs = 4000;
const journalLockRetryMs = 250;
const sourceChangedErrors = ['SOURCE_CHANGED_DURING_SUBMISSION', 'FILE_CHANGED_DURING_OPEN', 'FILE_NOT_FOUND'];

async function readArtifact(call, resultId, expectedBytes, maxResultBytes, cursor, part) {
  if (typeof resultId !== 'string' || !Number.isSafeInteger(expectedBytes)
    || expectedBytes < 0 || expectedBytes > maxResultBytes || (part && (typeof cursor !== 'string' || !cursor))) {
    throw new Error('Invalid Bridge result reference.');
  }
  const chunks = [];
  const seen = new Set();
  let bytes = 0;
  do {
    seen.add(cursor);
    const page = await call('read_result', { result_id: resultId, cursor });
    checkFailure(page);
    const chunk = page.result;
    if (page.status !== 'completed' || chunk?.result_id !== resultId || chunk.part !== part
      || chunk.result_bytes !== expectedBytes || typeof chunk.text !== 'string'
      || ((part || chunk.offset !== undefined) && chunk.offset !== bytes)
      || (chunk.decoded_bytes !== undefined && chunk.decoded_bytes !== Buffer.byteLength(chunk.text))) {
      throw new Error('Invalid Bridge result chunk.');
    }
    chunks.push(chunk.text);
    bytes += Buffer.byteLength(chunk.text);
    const next = chunk.next_cursor;
    if (bytes > expectedBytes || (next !== undefined
      && (typeof next !== 'string' || !next || seen.has(next) || !chunk.text))) {
      throw new Error('Invalid Bridge result cursor.');
    }
    cursor = next;
  } while (cursor !== undefined);
  if (bytes !== expectedBytes) throw new Error('Incomplete Bridge result.');
  return chunks.join('');
}

async function readerResult(call, result, detail) {
  const output = { detail, media_type: 'text/markdown' };
  if (detail === 'text') {
    if (result?.kind === 'inline' && typeof result.text === 'string') return { ...output, text: result.text };
    if (result?.kind === 'artifact') {
      // The parse cursor resumes after the preview. Read from byte zero for CLI output.
      const text = await readArtifact(call, result.result_id, result.result_bytes, maxTextBytes);
      return { ...output, text };
    }
  } else if (result?.kind === 'bundle' && result.detail === detail) {
    const { content, grounding } = result.parts;
    const readPart = part => readArtifact(call, result.result_id, part.result_bytes, maxBundleBytes, part.storage.next_cursor, part.part);
    const text = content.storage.kind === 'inline' ? content.storage.text : await readPart(content);
    const evidence = grounding.storage.kind === 'inline' ? grounding.storage.value : JSON.parse(await readPart(grounding));
    if (typeof text === 'string' && evidence && typeof evidence === 'object') {
      return { ...output, text, grounding: evidence };
    }
  }
  throw new Error('Invalid Bridge result.');
}

function artifactOptions() {
  return { env: getDefaultEnvironment(), homeDirectory: homedir(), temporaryDirectory: tmpdir() };
}

function cacheId(canonicalRoot) {
  return createHash('sha256').update(canonicalRoot).digest('hex');
}

function scopedArgs(uploadRef) {
  return ['cue-local', '--upload-ref', uploadRef];
}

function boundArgs(uploadRef, sourceFingerprint, sourceDigest) {
  if (![sourceFingerprint, sourceDigest].every(value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value))) {
    throw new Error('Invalid approved file identity or content digest.');
  }
  return [...scopedArgs(uploadRef), '--source-fingerprint', sourceFingerprint, '--source-digest', sourceDigest];
}

export async function supportsLocalUploadKey(apiKey) {
  if (isDeviceKey(apiKey)) return true;
  try {
    const { CUE_LOCAL_API_KEY_SUPPORTED } = await import('@cueai/omni-reader-mcp/dist/cue-reader-control.js');
    return CUE_LOCAL_API_KEY_SUPPORTED === true;
  } catch {
    return false;
  }
}

export async function supportsExactFile() {
  const security = await import('@cueai/omni-reader-mcp/dist/path-security.js');
  return security.CUE_LOCAL_EXACT_FILE_SUPPORTED === true;
}

export async function requireFileIdentitySupport() {
  const { parseCliArguments } = await import('@cueai/omni-reader-mcp/dist/cli/arguments.js');
  const probeRef = 'ur_cli_capability_probe';
  const probeFingerprint = 'sha256:' + '0'.repeat(64);
  const probeDigest = 'sha256:' + '1'.repeat(64);
  const command = parseCliArguments(boundArgs(probeRef, probeFingerprint, probeDigest));
  if (command.command !== 'cue-local' || command.uploadRef !== probeRef
    || command.sourceFingerprint !== probeFingerprint || command.sourceDigest !== probeDigest) {
    throw new Error('The installed Bridge does not accept an approved file identity and digest.');
  }
}

function discoveryUnsupported() {
  return Object.assign(new Error('The installed Bridge requires a confirmed operation ID.'), { code: 'local_resume_bridge_unsupported' });
}

async function requireScopedBridge() {
  const ref = 'ur_cli_capability_probe';
  try {
    const { parseCliArguments } = await import('@cueai/omni-reader-mcp/dist/cli/arguments.js');
    const command = parseCliArguments(scopedArgs(ref));
    if (command.command === 'cue-local' && command.uploadRef === ref) return;
  } catch {
    // Older bundled Bridges do not recognize the scoped command.
  }
  throw discoveryUnsupported();
}

export async function requestWithSignal(signal, request) {
  signal.throwIfAborted();
  // The SDK keeps abort listeners on its request signal after the request settles.
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await request(controller.signal);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function operationStatusReader(call, signal) {
  let nextRequestAt = 0;
  let intervalMs = initialStatusIntervalMs;
  return async operationId => {
    const args = operationId === null ? { wait_ms: 10000 } : { operation_id: operationId, wait_ms: 10000 };
    while (true) {
      const waitMs = Math.ceil(nextRequestAt - performance.now());
      if (waitMs > 0) {
        await delay(waitMs, undefined, { signal });
        // Windows timers can wake before the requested polling deadline.
        continue;
      }
      signal.throwIfAborted();
      const startedAt = performance.now();
      const outcome = await call('get_parse_status', args);
      if (outcome.status === 'failed' && outcome.error?.code === 'JOURNAL_LOCK_TIMEOUT' && outcome.error.retryable) {
        // A killed Bridge can leave its own journal lock. Let the Bridge reclaim it.
        nextRequestAt = performance.now() + journalLockRetryMs;
        intervalMs = initialStatusIntervalMs;
        continue;
      }
      if (outcome.status === 'processing') {
        // Count time spent in Bridge's long poll toward the interval before the next request.
        nextRequestAt = startedAt + intervalMs;
        intervalMs = performance.now() < nextRequestAt
          ? Math.min(intervalMs * 2, maxStatusIntervalMs)
          : initialStatusIntervalMs;
      }
      return outcome;
    }
  };
}

// Some desktop hosts run the CLI via Electron. The SDK does not inherit this
// flag, so reusing process.execPath without it would start the GUI instead.
export function bridgeEnvironment(env, parent = process.env) {
  return parent.ELECTRON_RUN_AS_NODE === '1' ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env;
}

async function withBridge({ args, cwd, env, waitMs, discoverOperation }, action) {
  const entry = fileURLToPath(new URL('./dist/index.js', import.meta.resolve('@cueai/omni-reader-mcp/package.json')));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry, ...args],
    cwd, env: bridgeEnvironment(env), stderr: 'ignore', maxBufferSize: 1024 * 1024,
  });
  const client = new Client({ name: 'cue-cli', version: '1.0.0' });
  return runBridgeSession(client, transport, waitMs, discoverOperation, action);
}

export async function runBridgeSession(client, transport, waitMs, discoverOperation, action) {
  // A live parse can run indefinitely. A stuck journal lock is not a parse heartbeat.
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), waitMs);
  const renew = () => { if (!signal.aborted) timer.refresh(); };
  const call = async (name, args) => {
    const response = await requestWithSignal(signal, requestSignal =>
      client.callTool({ name, arguments: args }, undefined, {
        signal: requestSignal, timeout: waitMs, resetTimeoutOnProgress: true, onprogress: renew,
      }));
    if (!response.structuredContent || (response.isError && response.structuredContent.status !== 'failed')) {
      throw new Error('Bridge tool failed.');
    }
    if (response.structuredContent.status !== 'failed') renew();
    return response.structuredContent;
  };
  try {
    await requestWithSignal(signal, requestSignal => client.connect(transport, { signal: requestSignal, timeout: 5000 }));
    renew();
    if (discoverOperation) {
      const { tools } = await requestWithSignal(signal, requestSignal => client.listTools(undefined, { signal: requestSignal }));
      renew();
      const schema = tools.find(tool => tool.name === 'get_parse_status')?.inputSchema;
      if (!schema?.properties?.operation_id || schema.required?.includes('operation_id')) throw discoveryUnsupported();
    }
    return await action(call, operationStatusReader(call, signal));
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

function checkFailure(outcome, billing) {
  if (outcome.status !== 'failed') return;
  const code = outcome.error?.code;
  if (code === 'UNSUPPORTED_DETAIL' || code === 'DETAIL_CAPABILITIES_UNAVAILABLE') {
    throw Object.assign(new Error('Reader detail unavailable.'), { code: 'local_detail_unavailable' });
  }
  if (outcome.error?.retryable === false) {
    throw Object.assign(new Error('Bridge cannot retry this request.'), { code: 'local_bridge_failed', billing });
  }
}

export async function deliverOperation(call, readStatus, outcome, operationId, detail) {
  while (true) {
    if (outcome.operation_id === undefined || outcome.operation_id === operationId) {
      checkFailure(outcome, outcome.operation_id === operationId ? outcome.billing : undefined);
    }
    if (outcome.operation_id !== operationId) throw new Error('Bridge returned a different operation.');
    if (outcome.status !== 'processing') break;
    if (outcome.stage === 'upload_unconfirmed') {
      throw Object.assign(new Error('Upload not confirmed.'), { code: 'local_upload_unconfirmed' });
    }
    outcome = await readStatus(operationId);
  }
  if (outcome.status === 'expired' || outcome.status === 'canceled') {
    throw Object.assign(new Error('The original Bridge operation ended.'), {
      code: 'local_operation_' + outcome.status, billing: outcome.billing,
    });
  }
  if (outcome.status !== 'completed' && outcome.status !== 'cleanup_pending') {
    throw new Error('Bridge did not complete the parse.');
  }
  let result;
  try {
    result = await readerResult(call, outcome.result, detail);
  } catch (error) {
    // A result read may fail after Bridge has already returned the original charge.
    if (error?.code !== 'local_bridge_failed' && outcome.billing === undefined) throw error;
    throw Object.assign(new Error('Bridge could not deliver the original result.'), {
      code: 'local_bridge_failed',
      billing: outcome.billing, cause: error,
    });
  }
  return {
    ...result,
    ...(outcome.billing === undefined ? {} : { billing: outcome.billing }),
    ...(outcome.status === 'cleanup_pending' ? { delivery_status: 'cleanup_pending' } : {}),
  };
}

export async function parseLocalFile(source) {
  const { path, workspace: cwd, metadata, sourceFingerprint, sourceDigest, uploadRef, detail, apiKey, waitMs, onOperation } = source;
  const args = boundArgs(uploadRef, sourceFingerprint, sourceDigest);
  const { preparePrivateArtifactRoot, selectArtifactRoot } = await import('@cueai/omni-reader-mcp/dist/artifact-store.js');
  const selection = await selectArtifactRoot({ ...artifactOptions(), projectDirectory: cwd });
  const canonicalRoot = await preparePrivateArtifactRoot(selection.rootDirectory, cwd);
  const saveOperation = async operationId => {
    try {
      await onOperation({ operationId, cacheMode: selection.mode, cacheId: cacheId(canonicalRoot) });
    } catch (error) {
      throw Object.assign(new Error('The Reader recovery record could not be saved.', { cause: error }), { code: 'local_recovery_unavailable' });
    }
  };
  await saveOperation(null);
  const env = { CUE_API_KEY: apiKey, OMNI_CACHE_DIR: canonicalRoot, CUE_LOCAL_SOURCE_PATH: path };
  return withBridge({ args, cwd, env, waitMs }, async (call, readStatus) => {
    if (!(await sameLocalSource(source))) {
      throw Object.assign(new Error('The approved file changed.'), { code: 'local_file_changed' });
    }
    const outcome = await call('parse', { source: path, detail, no_store: metadata.no_store });
    if (outcome.status === 'failed' && sourceChangedErrors.includes(outcome.error?.code)) {
      throw Object.assign(new Error('The approved file changed.'), { code: 'local_file_changed' });
    }
    const operationId = outcome.operation_id;
    if (!isReaderOperationId(operationId)) {
      checkFailure(outcome);
      throw new Error('Bridge did not identify the original operation.');
    }
    await saveOperation(operationId);
    return deliverOperation(call, readStatus, outcome, operationId, detail);
  });
}

export async function resumeLocalOperation(binding) {
  const { operationId, detail, uploadRef, waitMs, cacheMode, onDiscoveredOperation } = binding;
  const discoverOperation = operationId === null;
  if (discoverOperation) await requireScopedBridge();
  const { defaultArtifactRoot, selectArtifactRoot } = await import('@cueai/omni-reader-mcp/dist/artifact-store.js');
  const options = artifactOptions();
  const defaultRoot = defaultArtifactRoot(options);
  // Passing the default cache as the project reselects the same fallback without the source workspace.
  const selection = cacheMode === 'fallback'
    ? await selectArtifactRoot({ ...options, projectDirectory: defaultRoot })
    : { rootDirectory: defaultRoot, mode: 'default' };
  const canonicalRoot = await realpath(selection.rootDirectory);
  if (selection.mode !== cacheMode || cacheId(canonicalRoot) !== binding.cacheId) {
    throw new Error('Reader Bridge cache does not match the saved operation.');
  }
  const temporaryRoot = await realpath(options.temporaryDirectory);
  const fromCache = relative(canonicalRoot, temporaryRoot);
  const tempInsideCache = fromCache !== '..' && !fromCache.startsWith('..' + sep) && !isAbsolute(fromCache);
  return withResumeDirectory(tempInsideCache ? dirname(canonicalRoot) : temporaryRoot, async cwd => {
    const env = { OMNI_CACHE_DIR: canonicalRoot };
    return await withBridge({ args: scopedArgs(uploadRef), cwd, env, waitMs, discoverOperation }, async (call, readStatus) => {
      const outcome = await readStatus(operationId);
      if (!discoverOperation) return deliverOperation(call, readStatus, outcome, operationId, detail);
      if (outcome.status === 'failed' && outcome.error?.code === 'OPERATION_NOT_CONFIRMED') {
        throw Object.assign(new Error('The original Bridge operation is not confirmed.'), { code: 'local_operation_not_confirmed' });
      }
      const discovered = outcome.operation_id;
      if (!isReaderOperationId(discovered)) {
        checkFailure(outcome);
        throw new Error('Bridge did not identify the original operation.');
      }
      await onDiscoveredOperation(discovered);
      return deliverOperation(call, readStatus, outcome, discovered, detail);
    });
  });
}

export async function withResumeDirectory(parent, action, remove = rmdir) {
  const cwd = await mkdtemp(join(parent, 'cue-reader-resume-'));
  try {
    return await action(cwd);
  } finally {
    // This empty working directory holds no results. A host can deny cleanup
    // synchronously or asynchronously. Neither should replace the Bridge outcome.
    try { await remove(cwd); } catch {}
  }
}

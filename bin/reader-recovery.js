import { stateTransaction } from './managed-state.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';

import { apiBase, isTaskId } from './api.js';
import { cueConfigDir, isCueEnvironmentSupported } from './credentials.js';
import { withSubmissionLock, writePrivateRecord } from './task-submission.js';

const hash = /^[a-f0-9]{64}$/;
const maxRecordBytes = 2048;

export function isReaderOperationId(value) {
  return typeof value === 'string' && /^op_[a-zA-Z0-9_-]{16,64}$/.test(value);
}

function validBinding(binding, taskId) {
  return isTaskId(taskId) && binding?.taskId === taskId
    && (binding.operationId === null || isReaderOperationId(binding.operationId))
    && typeof binding.uploadRef === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(binding.uploadRef)
    && ['text', 'grounded', 'layout'].includes(binding.detail)
    && ['default', 'fallback'].includes(binding.cacheMode)
    && typeof binding.cacheId === 'string' && hash.test(binding.cacheId);
}

function signed(apiKey, purpose, data) {
  return createHmac('sha256', apiKey).update(JSON.stringify(['cue-reader-resume-v1', apiBase, purpose, data])).digest('hex');
}

function privateMode(mode) {
  return process.platform === 'win32' || (mode & 0o077) === 0;
}

async function bindingPath(apiKey, taskId, env, create) {
  if (!isCueEnvironmentSupported(env)) throw new Error('Unsupported Reader recovery environment.');
  const directory = join(cueConfigDir(env), 'reader-operations');
  if (create) await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || !privateMode(info.mode)) throw new Error('Invalid Reader recovery directory.');
  return join(directory, signed(apiKey, 'path', taskId) + '.json');
}

async function readBinding(path, apiKey, taskId) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const info = await file.stat();
    if (!info.isFile() || !privateMode(info.mode) || info.size > maxRecordBytes) return undefined;
    const bytes = Buffer.alloc(maxRecordBytes + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== info.size) return undefined;
    const { binding, mac } = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    if (!validBinding(binding, taskId) || typeof mac !== 'string' || !hash.test(mac)) return undefined;
    if (timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(signed(apiKey, 'binding', binding), 'hex'))) {
      return binding;
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  } finally {
    await file?.close();
  }
}

export async function findReaderOperation(apiKey, taskId, env) {
  try {
    return await readBinding(await bindingPath(apiKey, taskId, env, false), apiKey, taskId);
  } catch {
    return undefined;
  }
}

export async function rememberReaderOperation(apiKey, env, { taskId, uploadRef, detail, operationId, cacheMode, cacheId }) {
  const binding = { taskId, uploadRef, detail, operationId, cacheMode, cacheId };
  if (!validBinding(binding, taskId)) throw new Error('Invalid Reader operation binding.');
  const path = await bindingPath(apiKey, taskId, env, true);
  const update = async () => {
    const previous = await readBinding(path, apiKey, taskId);
    const mac = signed(apiKey, 'binding', binding);
    if (previous) {
      const previousScope = signed(apiKey, 'binding', { ...previous, operationId: null });
      const currentScope = signed(apiKey, 'binding', { ...binding, operationId: null });
      if (previousScope !== currentScope) throw new Error('Reader operation binding already exists.');
      if (previous.operationId === binding.operationId || binding.operationId === null) return;
      if (previous.operationId !== null) throw new Error('Reader operation binding already exists.');
    }
    await writePrivateRecord(path, JSON.stringify({ binding, mac }) + '\n');
  };
  if (env.CUE_STATE_STORE === 'sqlite') return stateTransaction(env, update);
  return withSubmissionLock(path, update);
}

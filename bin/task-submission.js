import { reserveManaged } from './managed-state.js';
import { createHmac, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import lockfile from 'proper-lockfile';

import { apiBase, failure } from './api.js';
import { zh } from './locale.js';
import { cueConfigDir } from './credentials.js';

const keyPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\n$/;

async function readKey(path) {
  try {
    const record = await lstat(path);
    if (!record.isFile() || record.size !== 37) throw new Error('Invalid pending submission record.');
    const value = await readFile(path, 'utf8');
    if (!keyPattern.test(value)) throw new Error('Invalid pending submission key.');
    return value.trimEnd();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export async function writePrivateRecord(path, value) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temp, 'wx', 0o600);
    try {
      await file.writeFile(value);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function withSubmissionLock(path, action) {
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 3, minTimeout: 100, maxTimeout: 400 },
  });
  try {
    return await action();
  } finally {
    await release();
  }
}

export function submissionFailure(json, error) {
  const stage = error?.submissionStage;
  const label = ['directory', 'lock', 'read', 'write', 'unlock'].includes(stage) ? stage : 'unknown';
  const reason = ['EPERM', 'EACCES', 'EROFS', 'ENOSPC', 'ELOCKED', 'ENOTDIR'].includes(error?.code)
    ? ', ' + error.code : '';
  const message = zh
    ? '尚未提交任务。无法保存恢复记录，请检查当前账号的 Cue 目录是否可写。'
    : 'Task not submitted. Could not save recovery state. Check write access to the Cue directory.';
  return failure(json, 1, 'submission_state_unavailable', message + ' (' + label + reason + ')', true);
}

export async function reserveSubmission({ apiKey, query, kind = 'search', clarify = false, buddy_name, env = process.env }) {
  if (!['search', 'research', 'reader', 'auto'].includes(kind)) throw new Error('Invalid submission kind.');
  const directory = join(cueConfigDir(env), 'pending-' + kind);
  let stage = 'directory';
  let path, access, idempotencyKey;
  try {
    const identity = [apiBase, kind, query];
    if (buddy_name) identity.push({ buddy_name });
    else if (clarify) identity.push(true);
    const fingerprint = createHmac('sha256', apiKey).update(JSON.stringify(identity)).digest('hex');
    if (env.CUE_STATE_STORE === 'sqlite') {
      stage = 'write';
      return await reserveManaged(env, fingerprint, randomUUID());
    }
    await mkdir(directory, { mode: 0o700, recursive: true });
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid submission state directory.');

    path = join(directory, `${fingerprint}.key`);
    access = action => withSubmissionLock(path, action);

    stage = 'lock';
    idempotencyKey = await access(async () => {
      stage = 'read';
      const previous = await readKey(path);
      const key = previous ?? randomUUID();
      if (!previous) {
        stage = 'write';
        await writePrivateRecord(path, `${key}\n`);
      }
      stage = 'unlock';
      return key;
    });
  } catch (cause) {
    throw Object.assign(new Error('Submission state unavailable.', { cause }), {
      submissionStage: stage, code: cause?.code,
    });
  }

  return {
    idempotencyKey,
    confirmDelivery: () => access(async () => {
      if (await readKey(path) === idempotencyKey) await rm(path);
    }),
  };
}

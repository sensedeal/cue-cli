import { lockFs } from './lock-fs.js';
import { reserveManaged } from './managed-state.js';
import { createHmac, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import lockfile from 'proper-lockfile';

import { apiBase, failure } from './api.js';
import { zh } from './locale.js';
import { cueConfigDir } from './credentials.js';

const keyPattern = /^([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})( json)?\n$/;

async function readReservation(path) {
  try {
    const record = await lstat(path);
    if (!record.isFile() || ![37, 42].includes(record.size)) throw new Error('Invalid pending submission record.');
    const value = await readFile(path, 'utf8');
    const match = keyPattern.exec(value);
    if (!match) throw new Error('Invalid pending submission key.');
    return { idempotencyKey: match[1], requestJson: Boolean(match[2]) };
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
    fs: lockFs(),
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

export async function reserveSubmission({ apiKey, query, kind = 'search', clarify = false, buddy_name, requestJson = false, env = process.env }) {
  if (!['search', 'research', 'reader', 'auto'].includes(kind)) throw new Error('Invalid submission kind.');
  const directory = join(cueConfigDir(env), 'pending-' + kind);
  let stage = 'directory';
  let path, access, reservation;
  try {
    // Format belongs to the original POST, not its identity. A new fingerprint
    // on retry could start another paid task after a lost response.
    const identity = [apiBase, kind, query];
    if (buddy_name) identity.push({ buddy_name });
    else if (clarify) identity.push(true);
    const fingerprint = createHmac('sha256', apiKey).update(JSON.stringify(identity)).digest('hex');
    if (env.CUE_STATE_STORE === 'sqlite') {
      stage = 'write';
      return await reserveManaged(env, fingerprint, randomUUID(), requestJson);
    }
    await mkdir(directory, { mode: 0o700, recursive: true });
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid submission state directory.');

    path = join(directory, `${fingerprint}.key`);
    access = action => withSubmissionLock(path, action);

    stage = 'lock';
    reservation = await access(async () => {
      stage = 'read';
      const previous = await readReservation(path);
      if (previous) {
        stage = 'unlock';
        return previous;
      }
      const idempotencyKey = randomUUID();
      stage = 'write';
      await writePrivateRecord(path, idempotencyKey + (requestJson ? ' json\n' : '\n'));
      stage = 'unlock';
      return { idempotencyKey, requestJson };
    });
  } catch (cause) {
    throw Object.assign(new Error('Submission state unavailable.', { cause }), {
      submissionStage: stage, code: cause?.code,
    });
  }

  return {
    ...reservation,
    confirmDelivery: () => access(async () => {
      if ((await readReservation(path))?.idempotencyKey === reservation.idempotencyKey) await rm(path);
    }),
  };
}

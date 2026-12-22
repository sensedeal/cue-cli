import { createHmac, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

import lockfile from 'proper-lockfile';

import { apiBase } from './api.js';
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
  } finally {
    await rm(temp, { force: true });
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

export async function reserveSubmission({ apiKey, query, kind = 'search', clarify = false, buddy_name, env = process.env }) {
  if (!['search', 'research', 'reader', 'research-schedule', 'auto'].includes(kind)) throw new Error('Invalid submission kind.');
  const directory = join(cueConfigDir(env), 'pending-' + kind);
  await mkdir(directory, { mode: 0o700, recursive: true });
  if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid submission state directory.');

  const identity = [apiBase, kind, query];
  if (buddy_name) identity.push({ buddy_name });
  else if (clarify) identity.push(true);
  const fingerprint = createHmac('sha256', apiKey).update(JSON.stringify(identity)).digest('hex');
  const path = join(directory, `${fingerprint}.key`);
  const access = action => withSubmissionLock(path, action);

  const idempotencyKey = await access(async () => {
    const previous = await readKey(path);
    if (previous) return previous;
    const key = randomUUID();
    await writePrivateRecord(path, `${key}\n`);
    return key;
  });

  return {
    idempotencyKey,
    confirmDelivery: () => access(async () => {
      if (await readKey(path) === idempotencyKey) await rm(path);
    }),
  };
}

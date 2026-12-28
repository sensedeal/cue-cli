import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, mkdir, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reserveSubmission, withSubmissionLock } from '../bin/task-submission.js';

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'cue-lock-'));
  t.after(() => { t.mock.restoreAll(); return rm(home, { recursive: true, force: true }); });
  const args = { env: { CUE_HOME: home }, apiKey: 'synthetic', query: 'example' };
  const remove = fs.rmdir;
  const denied = (path, callback) => typeof path === 'string' && path.endsWith('.lock')
    ? callback(Object.assign(new Error(), { code: 'EPERM' })) : remove(path, callback);
  t.mock.method(fs, 'rmdir', denied);

  return { args, directory: join(home, 'pending-search') };
}

test('reuses the original submission when the host denies lock directory deletion', { skip: process.platform === 'win32' }, async t => {
  const { args, directory } = await setup(t);
  const original = await reserveSubmission({ ...args, requestJson: true });
  const [key] = (await readdir(directory)).filter(n => n.endsWith('.key'));
  const stale = join(directory, key + '.lock');
  await mkdir(stale);
  await utimes(stale, 1, 1);
  const retry = await reserveSubmission(args);
  assert.equal(retry.idempotencyKey, original.idempotencyKey);
  assert.equal(retry.requestJson, true);
  await retry.confirmDelivery();
  const next = await reserveSubmission(args);
  assert.notEqual(next.idempotencyKey, original.idempotencyKey);
  await original.confirmDelivery();
  assert.equal((await reserveSubmission(args)).idempotencyKey, next.idempotencyKey);
  await next.confirmDelivery();
  assert.ok((await readdir(directory)).length <= 1);
});

test('a blocked release leaves the pending key intact and fails before submission', async t => {
  const { args, directory } = await setup(t);
  await mkdir(join(directory, '.cue-released-lock', 'occupied'), { recursive: true });
  await assert.rejects(reserveSubmission(args), { submissionStage: 'unlock', code: 'EPERM' });
  const files = await readdir(directory);
  assert.equal(files.filter(f => f.endsWith('.key')).length, 1);
  assert.equal(files.filter(f => f.endsWith('.lock')).length, 1);
  assert.deepEqual(await readdir(join(directory, '.cue-released-lock')), ['occupied']);
});

test('an active lock is never retired in a restricted host', async t => {
  const { directory } = await setup(t);
  await mkdir(directory);
  const path = join(directory, 'active.key');
  await mkdir(path + '.lock');
  let ran = false;
  await assert.rejects(withSubmissionLock(path, () => { ran = true; }), { code: 'ELOCKED' });
  assert.equal(ran, false);
  assert.deepEqual(await readdir(directory), ['active.key.lock']);
});

test('a delayed stale observer cannot retire a replacement lock', async t => {
  const { directory } = await setup(t);
  if (process.platform === 'win32') t.mock.restoreAll();
  const { lockFs } = await import('../bin/lock-fs.js');
  const { promisify } = await import('node:util');
  const staleObserver = lockFs();
  const path = join(directory, 'example.key');
  await mkdir(path + '.lock', { recursive: true });
  await utimes(path + '.lock', 1, 1);
  await promisify(staleObserver.stat)(path + '.lock');
  await withSubmissionLock(path, async () => {
    await assert.rejects(promisify(staleObserver.rmdir)(path + '.lock'), { code: 'ELOCKED' });
    assert.ok((await readdir(directory)).includes('example.key.lock'));
  });
});

test('overlapping stale removals serialize before directory replacement', { skip: process.platform === 'win32' }, async t => {
  const { directory } = await setup(t);
  const { lockFs } = await import('../bin/lock-fs.js');
  const { promisify } = await import('node:util');
  const path = join(directory, 'example.key.lock');
  await mkdir(path, { recursive: true });
  await utimes(path, 1, 1);
  const a = lockFs(), b = lockFs();
  await Promise.all([a, b].map(adapter => promisify(adapter.stat)(path)));
  const denied = fs.rmdir;
  let second;
  t.mock.method(fs, 'rmdir', (name, done) => {
    second = assert.rejects(promisify(b.rmdir)(path), { code: 'ELOCKED' });
    second.finally(() => denied(name, done));
  }, { times: 1 });
  await promisify(a.rmdir)(path);
  await second;
  assert.deepEqual(await readdir(directory), ['.cue-released-lock']);
});

test('a killed releaser leaves its original submission recoverable', async t => {
  const { directory, args } = await setup(t);
  if (process.platform === 'win32') t.mock.restoreAll();
  const original = await reserveSubmission(args);
  const key = (await readdir(directory)).find(name => name.endsWith('.key'));
  const lock = join(directory, key + '.lock');
  await mkdir(lock);
  await utimes(lock, 1, 1);
  const { lstat, writeFile } = await import('node:fs/promises');
  const { ino, birthtimeMs } = await lstat(lock);
  const { spawnSync } = await import('node:child_process');
  const child = spawnSync(process.execPath, ['-e', '']);
  assert.equal(child.status, 0);
  await writeFile(join(directory, `.cue-retiring-${ino}-${birthtimeMs}-${child.pid}-abandoned`), '');
  const retry = await reserveSubmission(args);
  assert.equal(original.idempotencyKey, retry.idempotencyKey);
  await retry.confirmDelivery();
  assert.ok((await readdir(directory)).length <= 1);
});

for (const mode of ['callback', 'throw']) {
  test(`device login can relock when a host denies removal without a code (${mode})`, { skip: process.platform === 'win32' }, async t => {
    const { args } = await setup(t);
    const { default: lockfile } = await import('proper-lockfile');
    const { lockFs } = await import('../bin/lock-fs.js');
    const { syncBuiltinESMExports } = await import('node:module');
    const home = args.env.CUE_HOME;
    const lockfilePath = join(home, '.cue-device-login.lock');
    t.mock.method(fs, 'rmdir', (path, done) => {
      const error = new Error('host refused directory removal');
      if (mode === 'throw') throw error;
      done(error);
    });
    const unlink = fs.promises.unlink;
    t.mock.method(fs.promises, 'unlink', async path => {
      if (path.includes('.cue-retiring-')) throw new Error('host refused marker cleanup');
      return unlink(path);
    });
    syncBuiltinESMExports();
    try {
      for (let i = 0; i < 2; i++) {
        const release = await lockfile.lock(home, { fs: lockFs(), lockfilePath });
        await release();
        assert.equal(fs.existsSync(lockfilePath), false);
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test('a plain host error cannot retire a successor created during release', async t => {
  const { directory, args } = await setup(t);
  t.mock.method(fs, 'rmdir', (path, done) => {
    fs.renameSync(path, path + '.previous');
    fs.mkdirSync(path);
    done(new Error('host refused removal'));
  });
  await assert.rejects(reserveSubmission(args), { submissionStage: 'unlock' });
  const files = await readdir(directory);
  assert.equal(files.filter(name => name.endsWith('.lock')).length, 1);
  assert.equal(files.includes('.cue-released-lock'), false);
});

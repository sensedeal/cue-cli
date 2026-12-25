import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reserveSubmission } from '../bin/task-submission.js';
import { findReaderOperation, rememberReaderOperation } from '../bin/reader-recovery.js';
import { stateTransaction } from '../bin/managed-state.js';

const [major, minor] = process.versions.node.split('.').map(Number);
const skip = major < 22 || major === 22 && minor < 13;
const apiKey = 'sk-synthetic-state-test';
const query = 'example document contents';
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cue-managed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { CUE_HOME: dir, CUE_STATE_STORE: 'sqlite' };
}

test('isolated profile keeps recovery across processes and late confirmations', { skip }, async t => {
  const env = await setup(t);
  const input = { apiKey, query, kind: 'reader', env };
  const module = new URL('../bin/task-submission.js', import.meta.url).href;
  const source = `import { reserveSubmission } from '${module}';
    const entry = await reserveSubmission(${JSON.stringify(input)});
    console.log(entry.idempotencyKey);`;
  const submit = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source]);
    let out = '', diagnostic = '';
    child.stderr.on('data', data => { diagnostic += data; });
    child.stdout.on('data', data => { out += data; });
    child.on('error', reject);
    child.on('close', code => code ? reject(new Error('child failed: ' + code + ' ' + diagnostic)) : resolve(out.trim()));
  });
  const ids = await Promise.all([submit(), submit(), submit()]);
  const first = await reserveSubmission(input);
  assert.deepEqual(ids, Array(3).fill(first.idempotencyKey));
  await first.confirmDelivery();
  const next = await reserveSubmission(input);
  assert.notEqual(first.idempotencyKey, next.idempotencyKey);
  await first.confirmDelivery();
  assert.equal(await submit(), next.idempotencyKey);
  const dir = join(env.CUE_HOME, 'state');
  for (const file of await readdir(dir)) {
    const bytes = await readFile(join(dir, file));
    assert.ok(!bytes.includes(query) && !bytes.includes(apiKey));
  }
});

test('managed locking releases on error and retains signed Reader operation', { skip }, async t => {
  const env = await setup(t);
  await assert.rejects(stateTransaction(env, () => { throw new Error('interrupted'); }), /interrupted/);
  const binding = { taskId: 'task_abc', operationId: null, detail: 'layout', uploadRef: 'ref1',
    cacheMode: 'default', cacheId: 'b'.repeat(64) };
  await rememberReaderOperation(apiKey, env, binding);
  const completed = { ...binding, operationId: 'op_' + 'a'.repeat(32) };
  await rememberReaderOperation(apiKey, env, completed);
  assert.deepEqual(await findReaderOperation(apiKey, binding.taskId, env), completed);
  assert.equal(await findReaderOperation('other', binding.taskId, env), undefined);
  await assert.rejects(rememberReaderOperation(apiKey, env, { ...completed, uploadRef: 'ref2' }));
});

test('managed storage never falls back to another profile', { skip }, async () => {
  await assert.rejects(reserveSubmission({ apiKey, query, env: { CUE_STATE_STORE: 'sqlite' } }));
});

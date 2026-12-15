import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const question = 'How many sample units did the account ship?';
const testKey = 'sk-synthetic-search-recovery';

test('recovers an unacknowledged submission in a fresh CLI process before allowing a new submission', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'cue-search-recovery-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fixture = join(home, 'fake-api.mjs');
  const callsFile = join(home, 'calls.jsonl');
  writeFileSync(fixture, `import { appendFileSync } from 'node:fs';
globalThis.fetch = async (url, options) => {
  if (url.pathname !== '/api/v1/cue/tasks' || options.method !== 'POST') process.exit(97);
  appendFileSync(process.env.CUE_TEST_CALLS, JSON.stringify(options.headers['idempotency-key']) + '\\n');
  if (process.env.CUE_TEST_MODE === 'lost') throw new TypeError('response did not arrive');
  return Response.json({ id: 'task_fixture', kind: 'search', status: 'running' }, { status: 202 });
};
`);
  const submit = (mode) => spawnSync(process.execPath,
    ['--import', fixture, entry, 'search', question, '--no-wait', '--json'], {
      encoding: 'utf8', timeout: 10000,
      env: { CUE_HOME: home, CUE_API_KEY: testKey, CUE_TEST_CALLS: callsFile, CUE_TEST_MODE: mode },
    });

  const lost = submit('lost');
  assert.equal(lost.status, 1, lost.stdout || lost.stderr);
  const records = join(home, 'pending-search');
  const files = readdirSync(records);
  assert.equal(files.length, 1);
  const path = join(records, files[0]);
  const stored = readFileSync(path, 'utf8');
  for (const value of [question, testKey]) assert.ok(!stored.includes(value) && !files[0].includes(value));

  writeFileSync(path, 'incomplete');
  const unreadable = submit('retry');
  assert.equal(unreadable.status, 1);
  assert.equal(JSON.parse(unreadable.stdout).error.code, 'submission_state_unavailable');
  writeFileSync(path, stored);

  const recovered = submit('retry');
  assert.equal(recovered.status, 0, recovered.stdout || recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).id, 'task_fixture');
  assert.deepEqual(readdirSync(records), []);

  assert.equal(submit('new').status, 0);
  const keys = readFileSync(callsFile, 'utf8').trim().split('\n').map(item => JSON.parse(item));
  assert.equal(keys.length, 4);
  assert.match(keys[0], /^[a-f0-9-]{36}$/);
  assert.deepEqual(keys.slice(0, 3), Array(3).fill(keys[0]));
  assert.notEqual(keys[3], keys[0]);
});

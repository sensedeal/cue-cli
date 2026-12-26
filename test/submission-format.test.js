import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { apiBase } from '../bin/api.js';
import { reserveSubmission } from '../bin/task-submission.js';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const query = 'Which example opened first?';
const apiKey = 'sk-fixture-recovery';
const [major, minor] = process.versions.node.split('.').map(Number);
const fixture = `import { writeSync } from 'node:fs';
globalThis.fetch = async (url, request) => {
  if (url.pathname !== '/api/v1/cue/tasks' || request.method !== 'POST') process.exit(91);
  const body = JSON.parse(request.body);
  writeSync(3, JSON.stringify([request.headers['idempotency-key'], body]) + '\\n');
  if (process.env.LOST_RESPONSE) return new Response(null, { status: 503, headers: { 'retry-after': '30' } });
  const kind = body.kind ?? 'search';
  return Response.json({ id: 'task_fixture', kind, status: 'running', ...(!body.kind && { resolved_kind: kind }) });
};`;

for (const store of ['file', 'sqlite']) {
  const skip = store === 'sqlite' && (major < 22 || major === 22 && minor < 13);
  function profile(t) {
    const home = mkdtempSync(join(tmpdir(), 'cue-format-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const env = { CUE_HOME: home, CUE_API_KEY: apiKey, ...(store === 'sqlite' && { CUE_STATE_STORE: store }) };
    const mock = join(home, 'transport.mjs');
    writeFileSync(mock, fixture);
    function submit(args, json, lost = false) {
      const result = spawnSync(process.execPath,
        ['--import', mock, entry, ...args, '--no-wait', ...(json ? ['--json'] : [])], {
          encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          env: { ...env, ...(lost && { LOST_RESPONSE: '1' }) },
        });
      assert.equal(result.status, lost ? 1 : 0, result.stdout || result.stderr);
      const calls = result.output[3].trim().split('\n').map(line => JSON.parse(line));
      const [call] = calls;
      for (const retry of calls) assert.deepEqual(retry, call);
      assert.ok(call[0]);
      if (!lost) {
        if (json) assert.equal(JSON.parse(result.stdout).id, 'task_fixture');
        else assert.match(result.stdout, /task_fixture/);
      }
      return call;
    }
    return { home, env, submit };
  }

  for (const [kind, args] of [
    ['auto', [query]], ['search', ['search', query]], ['research', ['research', query, '--clarify']],
  ]) {
    test(store + ' ' + kind + ' replays the original body but renders with current flags', { skip }, t => {
      for (const firstJson of [false, true]) {
        const { submit } = profile(t);
        const [key, body] = submit(args, firstJson, true);
        assert.equal(body.output_format, firstJson ? 'json' : undefined);
        assert.deepEqual(submit(args, !firstJson), [key, body]);
        const [freshKey, freshBody] = submit(args, !firstJson);
        assert.notEqual(freshKey, key);
        assert.equal(freshBody.output_format, firstJson ? undefined : 'json');
      }
    });
  }

  test(store + ' reuses a 2.0.8 reservation with no output_format, even for --json', { skip }, async t => {
    const { home, env, submit } = profile(t);
    const identity = [apiBase, 'search', query];
    const fingerprint = createHmac('sha256', apiKey).update(JSON.stringify(identity)).digest('hex');
    const key = randomUUID();
    if (store === 'sqlite') {
      const { stateTransaction } = await import('../bin/managed-state.js');
      await stateTransaction(env, db => {
        db.exec('CREATE TABLE pending (fingerprint TEXT PRIMARY KEY, operation TEXT NOT NULL)');
        db.prepare('INSERT INTO pending VALUES (?, ?)').run(fingerprint, key);
      });
    } else {
      const dir = join(home, 'pending-search');
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, fingerprint + '.key'), key + '\n', { mode: 0o600 });
    }
    assert.deepEqual(submit(['search', query], true), [key, { kind: 'search', input: { query } }]);
  });

  test(store + ' late delivery cannot remove the newer submission format', { skip }, async t => {
    const { env } = profile(t);
    const load = requestJson => reserveSubmission({ apiKey, query, env, requestJson });
    const old = await load(false);
    await old.confirmDelivery();
    const next = await load(true);
    await old.confirmDelivery();
    const retry = await load(false);
    assert.equal(retry.idempotencyKey, next.idempotencyKey);
    assert.equal(retry.requestJson, true);
  });
}

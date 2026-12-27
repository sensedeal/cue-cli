import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const key = 'skcue_synthetic_delivery';
const searchTask = { id: 'search_fixture', kind: 'search', status: 'completed', result: {
  type: 'answer', answer: 'Fixture quick answer', sources: [], outcome: 'answered',
} };
const researchTask = { id: 'research_fixture', kind: 'research', status: 'completed', result: {
  type: 'report', report: {
    schema_version: 1, title: 'Fixture report', content: { media_type: 'text/markdown', markdown: '# Fixture content' }, sources: [],
  },
} };
const dgtsTask = JSON.parse(readFileSync(new URL('./fixtures/t13-dgts-markdown-string.json', import.meta.url), 'utf8'));
const artifactUrl = 'https://example.com/report.md';
const artifactTask = { ...researchTask, result: { ...researchTask.result, report: {
  ...researchTask.result.report, content: { media_type: 'text/markdown', artifact: {
    media_type: 'text/markdown', url: artifactUrl,
  } },
} } };
const api = '/api/v1/cue/';
const resume = task => api + 'tasks/' + task.id;

const transport = String.raw`
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));
const { task, key, stdout, stderr, trace } = fixture;
Object.defineProperty(process.stdout, 'isTTY', { value: stdout });
Object.defineProperty(process.stderr, 'isTTY', { value: stderr });
globalThis.fetch = async (url, request) => {
  const path = url.pathname;
  appendFileSync(trace, JSON.stringify([request.method, path]) + '\n');
  assert.equal(url.origin, 'https://cuecue.cn');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers.authorization, 'Bearer ' + key);
  if (path === '/api/v1/cue/tasks' || path === '/api/v1/cue/tasks/' + task.id) {
    if (task.kind === 'search' && request.method === 'POST') {
      assert.deepEqual(JSON.parse(request.body), { kind: 'search', input: { query: 'fixture query' } });
    }
    return Response.json(task);
  }
  if (path.endsWith('/billing')) return new Response(null, { status: 404 });
  if (path === '/api/v1/cue/credits/balance') return new Response(null, { status: 404 });
  throw new Error('Unexpected HTTP request');
};
`;

async function cli(task, {
  args = ['--task', task.id, '--no-wait'], stdout = true, stderr = true,
  credential = key, brokenOutput = false,
} = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'cue-test-delivery-'));
  try {
    const found = join(temp, 'stdout');
    const error = join(temp, 'stderr');
    const trace = join(temp, 'trace');
    const preload = join(temp, 'preload.mjs');
    writeFileSync(trace, '');
    writeFileSync(preload, transport + (brokenOutput ? `
      import { Writable } from 'node:stream';
      Object.defineProperty(process, 'stdout', { value: new Writable({
        write(chunk, encoding, done) { done(new Error('closed output')); },
      }) });
    ` : ''));
    writeFileSync(join(temp, 'fixture.json'), JSON.stringify({
      task, stdout, stderr, trace, key: credential,
    }));
    const fdOut = openSync(found, 'w');
    const fdErr = openSync(error, 'w');
    let child;
    try {
      child = spawn(process.execPath, ['--import', preload, entry, task.kind, ...args], {
        cwd: temp, stdio: ['ignore', fdOut, fdErr], timeout: 4000,
        env: { HOME: temp, CUE_HOME: temp, CUE_API_KEY: credential },
      });
    } finally {
      closeSync(fdOut);
      closeSync(fdErr);
    }
    const [code, signal] = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (...status) => resolve(status));
    });
    assert.equal(signal, null, 'CLI must exit without hitting the harness deadline');
    return {
      code, stdout: readFileSync(found, 'utf8'), stderr: readFileSync(error, 'utf8'),
      calls: readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    };
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

test('submits a Search task and delivers the answer without a legacy conversation lookup', async () => {
  const result = await cli(searchTask, { args: ['fixture query'] });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^Fixture quick answer\n/);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.calls, [
    ['POST', api + 'tasks'], ['GET', resume(searchTask) + '/billing'], ['GET', api + 'credits/balance'],
  ]);
});

test('resumes answered and partial Search tasks without a legacy conversation lookup', async () => {
  for (const outcome of ['answered', 'partial']) {
    const task = { ...searchTask, result: { ...searchTask.result, outcome } };
    const result = await cli(task);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Fixture quick answer/);
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(task)]]);
  }
});

test('delivers completed reports with a single read and no supplemental lookup', async () => {
  for (const [task, , output] of [
    [researchTask, '# Fixture content', 'Fixture report\n\n# Fixture content\n'],
    [artifactTask, 'Report: ' + artifactUrl, 'Fixture report\n\nReport: ' + artifactUrl + '\n'],
    [dgtsTask, 'Synthetic report body', 'Synthetic report\n\n# Synthetic report\n\nSynthetic report body\n\nCredits: pending\nCheck charge: cue credit usage --task ' + dgtsTask.id + '\n'],
  ]) {
    const result = await cli(task);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, output);
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(task)]]);
  }
});

test('preserves exact completed and preview JSON bytes even when both output streams are terminals', async () => {
  const preview = {
    id: researchTask.id, kind: 'research', status: 'needs_confirmation',
    confirmation: { plan_revision: 'fixture_revision', choices: [{ id: 'direct', label: 'Direct', scope: 'Fixture' }] },
  };
  for (const task of [searchTask, researchTask, artifactTask, dgtsTask, preview]) {
    const result = await cli(task, { args: ['--task', task.id, '--json', '--no-wait'] });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, JSON.stringify(task) + '\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(task)]]);
  }
});

test('keeps the dgts Markdown string in the existing waited JSON receipt', async () => {
  const result = await cli(dgtsTask, { args: ['--task', dgtsTask.id, '--json'] });
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.stdout, JSON.stringify({ ...dgtsTask, balance: { status: 'unavailable' } }) + '\n');
  assert.equal(result.stderr, '');
  assert.deepEqual(result.calls, [
    ['GET', resume(dgtsTask)], ['GET', resume(dgtsTask) + '/billing'], ['GET', api + 'credits/balance'],
  ]);
});

test('does not look up a hint for either redirected stream or for a non-device key', async () => {
  for (const streams of [{ stdout: false }, { stderr: false }, { stdout: false, stderr: false }, { credential: 'legacy-fixture' }]) {
    const result = await cli(researchTask, { ...streams });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Fixture report\n\n# Fixture content\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(researchTask)]]);
  }
});

test('delivers the dgts Markdown string without a hint when either stream is redirected', async () => {
  for (const streams of [{ stdout: false }, { stderr: false }]) {
    const result = await cli(dgtsTask, { ...streams });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Synthetic report body/);
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(dgtsTask)]]);
  }
});

test('does not query a task without a usable answer or report', async () => {
  const failures = { code: 'fixture', message: 'Fixture failed.', retryable: false };
  const snapshots = [
    [{ ...searchTask, result: { ...searchTask.result, outcome: 'no_data' } }, 0],
    [{ ...searchTask, result: { ...searchTask.result, answer: '   ' } }, 0],
    [{ ...searchTask, status: 'running', result: undefined }, 0],
    [{ ...searchTask, status: 'failed', result: undefined, error: failures }, 1],
    [{ ...dgtsTask, status: 'running' }, 0],
    [{ ...dgtsTask, result: { ...dgtsTask.result, availability: 'expired' } }, 0],
    [{ ...dgtsTask, result: { report: { ...dgtsTask.result.report, content: ' ' } } }, 0],
    [{ ...researchTask, result: { type: 'report', availability: 'expired' } }, 0],
    [{ ...researchTask, status: 'expired', result: undefined }, 1],
  ];
  for (const [task, exit] of snapshots) {
    const result = await cli(task);
    assert.equal(result.code, exit);
    assert.deepEqual(result.calls, [['GET', resume(task)]]);
  }
});

test('rejects dgts reports with a wrong result type or malformed schema without a hint', async () => {
  const { report } = dgtsTask.result;
  for (const invalid of [
    { type: 'answer', report },
    { report: { ...report, schema_version: 2 } },
    { report: { ...report, content: 123 } },
    { report: { ...report, sources: [{}] } },
  ]) {
    const result = await cli({ ...dgtsTask, result: invalid });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cue Research is unavailable\. Check the original task with cue research --task task_research\./);
    assert.deepEqual(result.calls, [['GET', resume(dgtsTask)]]);
  }
});

test('leaves a previously displayable report alone when its alternate representation is malformed', async () => {
  const task = {
    ...researchTask,
    result: { ...researchTask.result, report: { ...researchTask.result.report, content: {
      media_type: 'text/markdown', markdown: ' ', artifact: { media_type: 'text/markdown', url: 123 },
    } } },
  };
  const result = await cli(task);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'Fixture report\n\n \n');
  assert.equal(result.stderr, '');
  assert.deepEqual(result.calls, [['GET', resume(task)]]);
});

test('unsettled tasks show a read-only billing command without starting another request', async () => {
  const reader = { id: 'task_reader', kind: 'reader', status: 'completed',
    result: { detail: 'text', media_type: 'text/markdown', text: '# Parsed text' } };
  for (const original of [searchTask, researchTask, reader]) {
    for (const status of ['pending', 'unavailable']) {
      const task = { ...original, billing: { status } };
      const result = await cli(task);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes('cue credit usage --task ' + task.id));
      assert.doesNotMatch(result.stdout, /Credits charged:/);
      assert.deepEqual(result.calls, [['GET', resume(task)]]);
    }
  }
});

test('Reader output failure gives the original resume command without another submission', async () => {
  const task = { id: 'task_reader', kind: 'reader', status: 'completed',
    result: { detail: 'text', media_type: 'text/markdown', text: 'private content' } };
  for (const args of [['https://example.com', '--json'], ['--task', task.id]]) {
    const result = await cli(task, { args, brokenOutput: true });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /cue reader --task task_reader/);
    assert.doesNotMatch(result.stderr, /closed output|private content|node:|synthetic_delivery/);
    assert.equal(result.calls.filter(([method]) => method === 'POST').length, args.includes('--task') ? 0 : 1);
  }
});

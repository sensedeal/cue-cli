import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const key = 'skcue_synthetic_sentinel';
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
const searchLink = 'https://cuecue.cn/b/bot-conversation-1';
const researchLink = 'https://cuecue.cn/c/research-conversation-1';
const api = '/api/v1/cue/';
const sentinel = task => api + 'tasks/' + task.id + '/sentinel-link';
const resume = task => api + 'tasks/' + task.id;

const transport = String.raw`
import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';

const fixture = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));
const { task, key, stdout, stderr, trace, found, mode, schedule } = fixture;
Object.defineProperty(process.stdout, 'isTTY', { value: stdout });
Object.defineProperty(process.stderr, 'isTTY', { value: stderr });
globalThis.fetch = async (url, request) => {
  const path = url.pathname;
  appendFileSync(trace, JSON.stringify([request.method, path]) + '\n');
  assert.equal(url.origin, 'https://cuecue.cn');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers.authorization, 'Bearer ' + key);
  if (path.endsWith('/sentinel-link')) {
    assert.equal(path, '/api/v1/cue/tasks/' + task.id + '/sentinel-link');
    assert.equal(request.method, 'GET');
    assert.equal(request.headers.accept, 'text/plain');
    assert.equal(request.body, undefined);
    assert.ok(request.signal && !request.signal.aborted);
    assert.match(readFileSync(found, 'utf8'), new RegExp(fixture.delivered));
    appendFileSync(trace, JSON.stringify(['stdout-already-written']) + '\n');
    if (mode === 'hang') {
      request.signal.addEventListener('abort', () =>
        appendFileSync(trace, JSON.stringify(['aborted']) + '\n'), { once: true });
      return new Promise(() => {});
    }
    if (mode === 'slow-body' || mode === 'wrong-type-stream') {
      request.signal.addEventListener('abort', () =>
        appendFileSync(trace, JSON.stringify(['aborted']) + '\n'), { once: true });
      return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }),
        { headers: { 'content-type': mode === 'slow-body' ? 'text/plain' : 'application/json' } });
    }
    if (mode === 'network-error') throw new Error('Synthetic network error');
    if (mode === 'redirect') return Response.redirect('https://cuecue.cn/b/other-fixture');
    if (mode === 'missing') return new Response(null, { status: 204 });
    if (mode === 'not-implemented') return new Response(null, { status: 404 });
    return new Response(fixture.link + '\n', { headers: {
      'content-type': mode === 'json' ? 'application/json' : 'text/plain; charset=utf-8',
    } });
  }
  if (path === '/api/v1/cue/tasks' || path === '/api/v1/cue/tasks/' + task.id) {
    return Response.json(task);
  }
  if (path.endsWith('/billing')) return new Response(null, { status: 404 });
  if (path === '/api/v1/cue/credits/balance') return new Response(null, { status: 404 });
  if (schedule && path === '/api/v1/cue/research/schedules') return Response.json({ items: [schedule], next_cursor: null });
  if (schedule && path === '/api/v1/cue/research/schedules/' + schedule.schedule_id) return Response.json(schedule);
  if (schedule && path.endsWith('/runs')) return Response.json({ items: [{
    status: 'completed', reports: [{ format: 'json', task_id: task.id }],
  }], next_cursor: null });
  throw new Error('Unexpected HTTP request');
};
`;

async function cli(task, {
  args = ['--task', task.id, '--no-wait'], stdout = true, stderr = true, link, mode,
  credential = key, delivered = 'Fixture', schedule,
} = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'cue-test-sentinel-'));
  try {
    const found = join(temp, 'stdout');
    const error = join(temp, 'stderr');
    const trace = join(temp, 'trace');
    const preload = join(temp, 'preload.mjs');
    writeFileSync(trace, '');
    writeFileSync(preload, transport);
    writeFileSync(join(temp, 'fixture.json'), JSON.stringify({
      task, stdout, stderr, link, mode, delivered, found, trace, schedule, key: credential,
    }));
    const fdOut = openSync(found, 'w');
    const fdErr = openSync(error, 'w');
    const started = performance.now();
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
      code, elapsed: performance.now() - started, stdout: readFileSync(found, 'utf8'), stderr: readFileSync(error, 'utf8'),
      calls: readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    };
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}

test('displays a new Search answer before the terminal looks up its single Sentinel link', async () => {
  const result = await cli(searchTask, { args: ['fixture query'], delivered: 'Fixture quick answer', link: searchLink });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /^Fixture quick answer\n/);
  assert.equal(result.stderr, searchLink + '\n');
  assert.deepEqual(result.calls.filter(([method, path]) => path !== api + 'credits/balance' && !path?.endsWith('/billing')), [
    ['POST', api + 'tasks'], ['GET', sentinel(searchTask)], ['stdout-already-written'],
  ]);
});

test('prints the handoff for the original completed Research task from a read-only resume', async () => {
  for (const [task, body, output] of [
    [researchTask, '# Fixture content', 'Fixture report\n\n# Fixture content\n'],
    [artifactTask, 'Report: ' + artifactUrl, 'Fixture report\n\nReport: ' + artifactUrl + '\n'],
    [dgtsTask, 'Synthetic report body', 'Synthetic report\n\n# Synthetic report\n\nSynthetic report body\n\nCredits: pending\n'],
  ]) {
    const result = await cli(task, { delivered: body, link: researchLink });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, output);
    assert.equal(result.stderr, researchLink + '\n');
    assert.deepEqual(result.calls, [['GET', resume(task)], ['GET', sentinel(task)], ['stdout-already-written']]);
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
    const result = await cli(searchTask, { link: searchLink, ...streams });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Fixture quick answer\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(searchTask)]]);
  }
});

test('delivers the dgts Markdown string without a hint when either stream is redirected', async () => {
  for (const streams of [{ stdout: false }, { stderr: false }]) {
    const result = await cli(dgtsTask, { link: researchLink, ...streams });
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
    const result = await cli({ ...dgtsTask, result: invalid }, { delivered: 'Synthetic report body', link: researchLink });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Cue Research is unavailable\. Check the original task with cue research --task task_research\./);
    assert.deepEqual(result.calls, [['GET', resume(dgtsTask)]]);
  }
});

test('keeps schedule history on its existing report-read path even in a terminal', async () => {
  const schedule = { schedule_id: 'legacy_schedule', kind: 'single', name: '投顾早报',
    timezone: 'Asia/Shanghai', is_active: true, revision: 'v1' };
  const result = await cli(researchTask, { args: ['查看计划「投顾早报」的历史'], schedule, link: researchLink });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /# Fixture content/);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.calls, [
    ['GET', api + 'research/schedules'], ['GET', api + 'research/schedules/legacy_schedule'],
    ['GET', api + 'research/schedules/legacy_schedule/runs'], ['GET', resume(researchTask)],
  ]);
});

test('drops unsafe, external, wrong-route and multiline links without changing the answer', async () => {
  const candidates = [
    'https://out.example/b/bot-conversation-1', 'http://cuecue.cn/b/bot-conversation-1',
    'https://sub.cuecue.cn/b/bot-conversation-1', 'https://cuecue.cn@out.example/b/bot-conversation-1',
    'https://user@cuecue.cn/b/bot-conversation-1', 'https://cuecue.cn:444/b/bot-conversation-1',
    'https://cuecue.cn/b/%2e%2e/b/bot-conversation-1', 'https://cuecue.cn/b/bot-conversation-1?next=https://out.example',
    'https://cuecue.cn/b/bot-conversation-1#proposal', 'https://cuecue.cn/b/' + key, researchLink,
    searchLink + '\n' + searchLink, searchLink + '\n', searchLink + '\x1b[31m', 'https://cuecue.cn/b/' + 'x'.repeat(5000),
  ];
  for (const link of candidates) {
    const result = await cli(searchTask, { link });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Fixture quick answer\n');
    assert.equal(result.stderr, '', link.slice(0, 100));
    assert.deepEqual(result.calls, [['GET', resume(searchTask)], ['GET', sentinel(searchTask)], ['stdout-already-written']]);
  }
});

test('silently discards unavailable hints, redirects and wrong content types', async () => {
  for (const mode of ['missing', 'not-implemented', 'network-error', 'redirect', 'json']) {
    const result = await cli(searchTask, { mode, link: searchLink });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Fixture quick answer\n');
    assert.equal(result.stderr, '');
    assert.deepEqual(result.calls, [['GET', resume(searchTask)], ['GET', sentinel(searchTask)], ['stdout-already-written']]);
  }
});

test('bounds an unresponsive response and an unresponsive body without affecting delivery', async () => {
  for (const mode of ['hang', 'slow-body']) {
    const result = await cli(searchTask, { mode });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, 'Fixture quick answer\n');
    assert.equal(result.stderr, '');
    assert.ok(result.elapsed < 3000, 'timeout must finish within three seconds including startup');
    assert.deepEqual(result.calls, [
      ['GET', resume(searchTask)], ['GET', sentinel(searchTask)], ['stdout-already-written'], ['aborted'],
    ]);
  }
});

test('cancels an unacceptable response without waiting for its streaming body', async () => {
  const result = await cli(searchTask, { mode: 'wrong-type-stream' });
  assert.equal(result.code, 0);
  assert.equal(result.stdout, 'Fixture quick answer\n');
  assert.equal(result.stderr, '');
  assert.deepEqual(result.calls, [
    ['GET', resume(searchTask)], ['GET', sentinel(searchTask)], ['stdout-already-written'], ['aborted'],
  ]);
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

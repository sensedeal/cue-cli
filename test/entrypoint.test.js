import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const entrypoint = fileURLToPath(new URL('../bin/cue.js', import.meta.url));
const packageFile = new URL('../package.json', import.meta.url);

function runCue(...args) {
  return spawnSync(process.execPath, [entrypoint, ...args], { encoding: 'utf8' });
}

test('prints the package version on stdout', () => {
  const result = runCue('--version');
  const { version } = JSON.parse(readFileSync(packageFile, 'utf8'));

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), version);
  assert.equal(result.stderr, '');
});

test('shows the top-level commands in the Usage', () => {
  const result = runCue('--help');

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^(Usage|用法): cue /m);
  for (const command of ['research', 'search', 'reader', 'login', 'credit', 'update']) {
    assert.match(result.stdout, new RegExp(`^  ${command} +`, 'm'));
  }
  assert.equal(result.stderr, '');
});

test('rejects unknown arguments with a useful error on stderr', () => {
  const result = runCue('--invalid');

  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--invalid.*cue --help/);
});

test('uses the three Cue capability names in Chinese help', () => {
  const result = spawnSync(process.execPath, [entrypoint, '--help'], {
    encoding: 'utf8', env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^  search +数据快查/m);
  assert.match(result.stdout, /^  research +深度调研/m);
  assert.match(result.stdout, /^  reader +内容解析/m);
});

test('invalid command lines do not echo input or break JSON consumers', () => {
  for (const args of [['--key=private-example'], ['private-example'], ['update', '--key=private-example']]) {
    const result = runCue(...args, '--json');
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).error.code, 'invalid_arguments');
    assert.doesNotMatch(result.stdout, /private-example/);
  }
  const text = runCue('--key=private-example');
  assert.equal(text.status, 2);
  assert.doesNotMatch(text.stderr, /private-example/);
});

test('Chinese help covers all commands without signing in', () => {
  for (const command of ['login', 'login keys', 'search', 'research', 'reader', 'credit', 'update']) {
    const result = spawnSync(process.execPath, [entrypoint, ...command.split(' '), '--help'], {
      encoding: 'utf8', env: { ...process.env, LC_ALL: 'zh_CN.UTF-8' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^用法:/);
    assert.ok(result.stdout.includes('cue ' + command));
    assert.doesNotMatch(result.stdout, /Usage:|Reader accepts|Options:/);
  }
});

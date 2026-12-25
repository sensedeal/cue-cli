import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cueConfigDir } from './credentials.js';

const packageFile = new URL('../package.json', import.meta.url);
const { version, name } = JSON.parse(readFileSync(packageFile, 'utf8'));
const day = 24 * 60 * 60 * 1000;
const stable = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2}$/;

export function isUpgrade(current, latest) {
  if (![current, latest].every(v => typeof v === 'string' && stable.test(v))) return false;
  const parts = current.split('.').map(Number);
  for (const [index, n] of latest.split('.').map(Number).entries()) {
    if (n !== parts[index]) return n > parts[index];
  }
  return false;
}

async function npm(args, timeout) {
  // Use the user's npm configuration, not a project's local .npmrc.
  const windows = process.platform === 'win32';
  const command = windows ? process.execPath : 'npm';
  const argv = windows ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args] : args;
  const { stdout } = await promisify(execFile)(command, argv, { cwd: homedir(), timeout, windowsHide: true });
  return stdout.trim();
}

async function globalPackage() {
  const root = await npm(['root', '-g'], 5000);
  const path = join(root, name, 'package.json');
  if (await realpath(path) !== await realpath(packageFile)) throw new Error('Different npm installation');
  return path;
}

async function install(latest) {
  const path = await globalPackage();
  await npm(['install', '-g', name + '@' + latest], 120000);
  if (JSON.parse(await readFile(path, 'utf8')).version !== latest) throw new Error('Version mismatch');
}

export async function checkUpdate({
  current = version, now = Date.now(), dir = cueConfigDir(process.env), force = false,
  lookup = () => npm(['view', name + '@latest', 'version', '--fetch-retries=0', '--fetch-timeout=2000'], 3500),
} = {}) {
  const file = join(dir, 'update-check.json');
  if (!force) {
    try {
      const last = JSON.parse(await readFile(file, 'utf8'));
      if (last.current === current && now >= last.time && now - last.time < day) {
        return { ...lastResult(current, last.latest), checked: false };
      }
    } catch { /* A missing or unreadable cache is not a task failure. */ }
  }
  let latest;
  try {
    const value = await lookup();
    if (typeof value === 'string' && stable.test(value)) latest = value;
  } catch { /* An unavailable registry must not interrupt a task. */ }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    await writeFile(temp, JSON.stringify({ time: now, current, latest }), { flag: 'wx', mode: 0o600 });
    await rename(temp, file);
  } catch { /* Caching is optional. */ }
  return { ...lastResult(current, latest), checked: true };
}

function lastResult(current, latest) {
  return {
    current, latest: latest ?? null, update_available: isUpgrade(current, latest),
    check_status: latest ? 'ok' : 'failed',
  };
}

export async function offerUpdate(result, ask, zh, upgrade = install) {
  const { current, latest } = result;
  if (!result.checked || !isUpgrade(current, latest)) return;
  const answer = await ask(zh ? '现在更新？[y/N] ' : 'Update now? [y/N] ',
    zh ? `Cue CLI 有新版本 ${latest}，当前为 ${current}。将更新全局 npm 安装。`
      : `Cue CLI ${latest} is available (installed: ${current}). This updates the global npm installation.`);
  if (!/^(y|yes|是|更新)$/i.test(answer ?? '')) return;
  await upgrade(latest);
  return zh ? `Cue CLI 已更新至 ${latest}。` : `Updated Cue CLI to ${latest}.`;
}

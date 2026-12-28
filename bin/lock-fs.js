import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const busy = () => Object.assign(new Error('Lock changed during release'), { code: 'ELOCKED' });

// One adapter per acquisition. proper-lockfile calls stat before taking over
// a stale directory and after acquiring a new one. Never retire a successor.
export function lockFs() {
  let observed;
  let owner;
  let acquired = false;
  return Object.create(fs, {
    mkdir: { value(path, done) {
      fs.mkdir(path, error => {
        acquired = !error;
        observed = owner = undefined;
        done(error);
      });
    } },
    stat: { value(path, done) {
      fs.stat(path, (error, stat) => {
        if (!error) {
          if (owner && !sameDirectory(owner, stat)) return done(busy());
          if (acquired) owner = stat;
          observed = stat;
        }
        done(error, stat);
      });
    } },
    rmdir: { value(path, done) {
      retire(path, observed, owner).then(() => done(), done);
    } },
  });
}

function sameDirectory(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}

async function retire(path, observed, owner) {
  if (!observed) throw busy();
  // Serialize removals before rechecking identity. Two processes may have
  // observed the same stale lock before either reached this callback.
  // Publish before scanning. A killed releaser leaves a marker, but only
  // a live process can still remove the directory. Never evict on age alone.
  const directory = dirname(path);
  const prefix = `.cue-retiring-${observed.ino}-${observed.birthtimeMs}-`;
  const marker = prefix + process.pid + '-' + randomUUID();
  const guard = join(directory, marker);
  await writeFile(guard, '', { flag: 'wx', mode: 0o600 });
  try {
    for (const name of await readdir(directory)) {
      if (name === marker || !name.startsWith(prefix)) continue;
      const pid = Number(name.slice(prefix.length).split('-')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw busy();
      try {
        process.kill(pid, 0);
        throw busy();
      } catch (error) {
        if (error.code !== 'ESRCH') throw busy();
      }
      await unlink(join(directory, name)).catch(() => {});
    }
    const current = await lstat(path);
    if (!current.isDirectory() || !sameDirectory(observed, current)
        || (!owner && current.mtimeMs !== observed.mtimeMs)) throw busy();
    try {
      await new Promise((resolve, reject) => {
        fs.rmdir(path, error => error ? reject(error) : resolve());
      });
      return;
    } catch (error) {
      // Managed hosts can throw or callback with a plain Error (no errno).
      if (process.platform === 'win32' || !(error instanceof Error)
          || ![undefined, 'EPERM', 'EACCES'].includes(error.code)) throw error;
      const latest = await lstat(path);
      if (!latest.isDirectory() || !sameDirectory(current, latest)
          || latest.mtimeMs !== current.mtimeMs || (await readdir(path)).length) throw error;
      await rename(path, join(directory, '.cue-released-lock')).catch(() => { throw error; });
    }
  } finally {
    // This advisory marker belongs to the old inode. Cleanup must not mask
    // a lock failure or turn a completed release into a failed login.
    try { await unlink(guard); } catch { /* same as a killed releaser */ }
  }
}

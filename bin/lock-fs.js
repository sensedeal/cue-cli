import fs from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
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
  const guard = path + ".retiring-" + observed.ino + "-" + observed.birthtimeMs;
  const file = await open(guard, 'wx', 0o600).catch(error => {
    throw error.code === 'EEXIST' ? busy() : error;
  });
  try {
    const current = await lstat(path);
    if (!current.isDirectory() || !sameDirectory(observed, current)
        || (!owner && current.mtimeMs !== observed.mtimeMs)) throw busy();
    const error = await new Promise(resolve => fs.rmdir(path, resolve));
    if (!error) return;
    if (process.platform === 'win32' || !['EPERM', 'EACCES'].includes(error.code)
        || (await readdir(path)).length) throw error;
    // Some hosts deny removing even empty directories but allow renames.
    await rename(path, join(dirname(path), '.cue-released-lock')).catch(() => { throw error; });
  } finally {
    await file.close();
    await unlink(guard);
  }
}

import fs from 'node:fs';
import { lstat, readdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// Keep proper-lockfile's acquisition, heartbeat and stale-lock checks. Some
// hosts allow atomic renames but deny removal of even an empty directory.
export const lockFs = Object.create(fs, {
  rmdir: { value(path, done) {
    fs.rmdir(path, error => {
      if (process.platform === 'win32' || !['EPERM', 'EACCES'].includes(error?.code)) return done(error);
      retireEmptyLock(path).then(() => done(), () => done(error));
    });
  } },
});

async function retireEmptyLock(path) {
  if (!(await lstat(path)).isDirectory() || (await readdir(path)).length) throw new Error('Invalid lock');
  // POSIX rename atomically replaces an empty directory. Bound the fallback
  // to one empty slot per directory, even across different submissions.
  await rename(path, join(dirname(path), '.cue-released-lock'));
}

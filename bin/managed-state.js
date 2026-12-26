// For a dedicated connector profile whose host does not allow disposable
// lock directories. Keys stay in the system vault, never in this database.
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export async function stateTransaction(env, action, name = 'tasks') {
  const dir = env.CUE_HOME;
  if (!dir || !isAbsolute(dir)) throw new Error('A dedicated absolute CUE_HOME is required.');
  const { DatabaseSync } = await import('node:sqlite');
  const root = join(dir, 'state');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || (process.platform !== 'win32' && (info.mode & 0o077))) {
    throw new Error('Invalid state directory.');
  }
  const db = new DatabaseSync(join(root, name + '.sqlite'));
  try {
    // A persistent journal avoids deleting lock files, including on commit.
    db.exec('PRAGMA busy_timeout=200');
    for (let attempt = 0; ; attempt++) {
      try {
        db.exec('PRAGMA journal_mode=PERSIST; BEGIN EXCLUSIVE');
        break;
      } catch (error) {
        if (error.errcode !== 5 || attempt >= 5) throw error;
        await delay(50 * 2 ** attempt);
      }
    }
    const result = await action(db);
    db.exec('COMMIT');
    return result;
  } finally {
    db.close(); // Rolls back unfinished transactions and releases the process lock.
  }
}

export function reserveManaged(env, fingerprint, candidate, requestJson) {
  return stateTransaction(env, db => {
    db.exec('CREATE TABLE IF NOT EXISTS pending (fingerprint TEXT PRIMARY KEY, operation TEXT NOT NULL)');
    // Keep the original two-column table and key. An unmarked operation has
    // no output_format, including pending submissions from 2.0.8.
    db.exec('CREATE TABLE IF NOT EXISTS pending_json (operation TEXT PRIMARY KEY)');
    const { changes } = db.prepare('INSERT OR IGNORE INTO pending VALUES (?, ?)').run(fingerprint, candidate);
    if (changes && requestJson) db.prepare('INSERT INTO pending_json VALUES (?)').run(candidate);
    const { operation } = db.prepare('SELECT operation FROM pending WHERE fingerprint=?').get(fingerprint);
    return {
      idempotencyKey: operation,
      requestJson: Boolean(db.prepare('SELECT 1 FROM pending_json WHERE operation=?').get(operation)),
      confirmDelivery: () => stateTransaction(env, conn => {
        conn.prepare('DELETE FROM pending WHERE fingerprint=? AND operation=?').run(fingerprint, operation);
        conn.prepare('DELETE FROM pending_json WHERE operation=?').run(operation);
      }),
    };
  });
}

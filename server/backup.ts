// Database snapshots. Customer data never goes to GitHub, so the server keeps its own copies:
// one at every start (before migrations touch the schema) and one a day, in a `backups` folder
// next to the database (outside the website folder). The newest KEEP files are kept.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Db } from './db.ts';

const KEEP = 14;

export const backupDir = (dbFile: string) => path.join(path.dirname(dbFile), 'backups');

const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

function prune(dir: string) {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('crm-') && f.endsWith('.db'))
    .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { f } of files.slice(KEEP)) fs.rmSync(path.join(dir, f), { force: true });
}

/** Writes a consistent copy of the database with VACUUM INTO. Returns the file path. */
export function snapshot(db: Db, dbFile: string, reason: string) {
  const dir = backupDir(dbFile);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `crm-${stamp()}-${reason}.db`);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  prune(dir);
  return file;
}

/** Snapshot an existing database file before the app opens and migrates it. No-op for a new database. */
export function snapshotBeforeStart(dbFile: string) {
  if (dbFile === ':memory:' || !fs.existsSync(dbFile) || fs.statSync(dbFile).size === 0) return null;
  const raw = new DatabaseSync(dbFile);
  try {
    return snapshot(raw, dbFile, 'startup');
  } finally {
    raw.close();
  }
}

export function scheduleDailyBackups(db: Db, dbFile: string) {
  jobScheduled(db, 'Daily backup', 24 * 60);
  setInterval(() => {
    try {
      snapshot(db, dbFile, 'daily');
      jobOk(db, 'Daily backup');
    } catch (err) {
      jobFailed(db, 'Daily backup', err);
      console.error('Daily backup failed:', err instanceof Error ? err.message : err);
    }
  }, 24 * 60 * 60_000).unref();
}

export function listBackups(dbFile: string) {
  const dir = backupDir(dbFile);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith('crm-') && f.endsWith('.db'))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

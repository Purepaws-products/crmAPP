import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type Db = DatabaseSync;

export const DEFAULT_DB_PATH = path.resolve(process.env.DATABASE_PATH ?? 'data/crm.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leads (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name          TEXT    NOT NULL,
  last_name           TEXT    NOT NULL,
  email               TEXT    NOT NULL,
  phone               TEXT,
  company             TEXT    NOT NULL,
  title               TEXT,
  source              TEXT    NOT NULL,
  stage               TEXT    NOT NULL,
  value               REAL    NOT NULL DEFAULT 0,
  owner               TEXT    NOT NULL,
  notes               TEXT,
  expected_close_date TEXT,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL,
  stage_changed_at    TEXT    NOT NULL,
  closed_at           TEXT
);

CREATE INDEX IF NOT EXISTS idx_leads_stage   ON leads(stage);
CREATE INDEX IF NOT EXISTS idx_leads_owner   ON leads(owner);
CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);

CREATE TABLE IF NOT EXISTS activities (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id     INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  type        TEXT    NOT NULL,
  description TEXT    NOT NULL,
  created_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activities_lead    ON activities(lead_id);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at);
`;

/** Open (and migrate) a database. Pass ':memory:' for an ephemeral database in tests. */
export function openDb(file: string = DEFAULT_DB_PATH): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}

/** Run `fn` inside a transaction, rolling back if it throws. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

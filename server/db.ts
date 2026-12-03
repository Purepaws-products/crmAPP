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

// Later additions. Each runs once: columns are only added when missing.
const LEAD_COLUMNS: [string, string][] = [
  ['external_source', 'TEXT'], // e.g. 'woocommerce' for leads imported from the online store
  ['external_id', 'TEXT'], // stable id in that system (lower-cased email for WooCommerce)
  ['orders_count', 'INTEGER NOT NULL DEFAULT 0'], // paid store orders
  ['last_order_at', 'TEXT'],
  ['email_opt_out_at', 'TEXT'], // unsubscribed from workflow emails
];

const SCHEMA_V2 = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_external ON leads(external_source, external_id)
  WHERE external_source IS NOT NULL;

CREATE TABLE IF NOT EXISTS store_orders (
  source     TEXT    NOT NULL,
  order_id   INTEGER NOT NULL,
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  number     TEXT    NOT NULL,
  status     TEXT    NOT NULL,
  total      REAL    NOT NULL,
  currency   TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  PRIMARY KEY (source, order_id)
);
CREATE INDEX IF NOT EXISTS idx_store_orders_lead ON store_orders(lead_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Workflows: automated email sequences for re-engaging quiet customers and leads.
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS workflows (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  description   TEXT,
  audience      TEXT    NOT NULL,
  inactive_days INTEGER NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'paused',
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  workflow_id  INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  delay_days   INTEGER NOT NULL,
  subject      TEXT    NOT NULL,
  body         TEXT    NOT NULL,
  button_label TEXT,
  PRIMARY KEY (workflow_id, position)
);

CREATE TABLE IF NOT EXISTS workflow_enrollments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id  INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  lead_id      INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  status       TEXT    NOT NULL,
  next_step    INTEGER NOT NULL DEFAULT 0,
  next_send_at TEXT,
  enrolled_at  TEXT    NOT NULL,
  ended_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_enrollments_due      ON workflow_enrollments(status, next_send_at);
CREATE INDEX IF NOT EXISTS idx_enrollments_lead     ON workflow_enrollments(lead_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_workflow ON workflow_enrollments(workflow_id);

CREATE TABLE IF NOT EXISTS email_sends (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id   INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
  enrollment_id INTEGER REFERENCES workflow_enrollments(id) ON DELETE SET NULL,
  lead_id       INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  step_position INTEGER,
  to_email      TEXT    NOT NULL,
  subject       TEXT    NOT NULL,
  status        TEXT    NOT NULL,
  provider_id   TEXT,
  error         TEXT,
  sent_at       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_sends_time     ON email_sends(sent_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_workflow ON email_sends(workflow_id);
`;

function migrate(db: DatabaseSync) {
  db.exec(SCHEMA);
  const existing = new Set(
    (db.prepare('PRAGMA table_info(leads)').all() as { name: string }[]).map((c) => c.name),
  );
  for (const [name, type] of LEAD_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  }
  db.exec(SCHEMA_V2);
  db.exec(SCHEMA_V3);
}

/** Open (and migrate) a database. Pass ':memory:' for an ephemeral database in tests. */
export function openDb(file: string = DEFAULT_DB_PATH): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function getSetting(db: Db, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(db: Db, key: string, value: string) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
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

// Tables behind profit, job health, customer value, recovery, the website funnel, segments,
// email bounces and competitor watching. All additive; created at start by db.ts.
export const SCHEMA_INSIGHTS = `
-- What a courier actually charged for a parcel, by AWB, from a bill file or a receipt photo.
-- Kept apart from orders so a charge that arrives before the AWB is on the order still applies.
CREATE TABLE IF NOT EXISTS courier_charges (
  awb        TEXT PRIMARY KEY,
  amount     REAL NOT NULL,
  source     TEXT NOT NULL,           -- file | receipt
  created_at TEXT NOT NULL
);
`;

export const SCHEMA_HEALTH = `
-- One row per background job: when it last worked and how often it has failed since.
CREATE TABLE IF NOT EXISTS job_runs (
  job           TEXT PRIMARY KEY,
  every_minutes REAL NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1,  -- scheduled since the last start
  since         TEXT NOT NULL,               -- when it was last scheduled
  last_ok_at    TEXT,
  last_error_at TEXT,
  last_error    TEXT,
  fails         INTEGER NOT NULL DEFAULT 0   -- failures in a row
);
`;

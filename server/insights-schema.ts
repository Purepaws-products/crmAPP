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

export const SCHEMA_RECOVERY = `
-- What visitors did on the store, sent by the CRM's WordPress plugin. No IP addresses. Contact details
-- only when the buyer ticked the reminder box, and they are wiped after 30 days.
CREATE TABLE IF NOT EXISTS checkout_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  session   TEXT NOT NULL,               -- random id in the visitor's cookie
  kind      TEXT NOT NULL,               -- view | cart | checkout | contact | purchase
  product   TEXT,
  value     REAL,
  name      TEXT,
  phone     TEXT,                        -- +91XXXXXXXXXX
  email     TEXT,
  order_ref TEXT,                        -- the store's order number
  at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkout_session ON checkout_events(session);
CREATE INDEX IF NOT EXISTS idx_checkout_at ON checkout_events(at, kind);

-- Reminders sent about unpaid or unfinished orders, to measure what comes back.
CREATE TABLE IF NOT EXISTS recovery_sends (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL,                 -- failed_payment | cart
  ref     TEXT NOT NULL,                 -- order id or visitor session
  channel TEXT NOT NULL,                 -- whatsapp | email
  phone   TEXT,
  email   TEXT,
  value   REAL,
  at      TEXT NOT NULL,
  UNIQUE (kind, ref, channel)
);

-- Addresses that must not be emailed. Kept by hash, so an erased person stays erased without their address.
CREATE TABLE IF NOT EXISTS email_suppressions (
  email_hash TEXT PRIMARY KEY,
  email      TEXT,                       -- NULL once erased
  reason     TEXT NOT NULL,              -- bounce | complaint | unsubscribe | erased
  detail     TEXT,
  at         TEXT NOT NULL
);
`;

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

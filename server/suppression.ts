// Addresses the app must not email: bounced, marked as spam, unsubscribed or erased. Every sender
// goes through guardSender, so no path can email them by mistake.
import crypto from 'node:crypto';
import type { Db } from './db.ts';
import { SendError, type Sender } from './email.ts';

export type SuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'erased';

export const addressHash = (email: string) => crypto.createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export function suppress(db: Db, email: string, reason: SuppressionReason, detail: string | null = null, now = new Date()) {
  const address = email.trim().toLowerCase();
  if (!address) return;
  db.prepare(
    `INSERT INTO email_suppressions (email_hash, email, reason, detail, at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(email_hash) DO UPDATE SET email = excluded.email, reason = excluded.reason, detail = excluded.detail, at = excluded.at`,
  ).run(addressHash(address), reason === 'erased' ? null : address, reason, detail?.slice(0, 300) ?? null, now.toISOString());
  // Workflow sequences and audiences already look at this column.
  db.prepare('UPDATE leads SET email_opt_out_at = COALESCE(email_opt_out_at, ?) WHERE lower(email) = ?').run(now.toISOString(), address);
}

export const isSuppressed = (db: Db, email: string) => !!db.prepare('SELECT 1 FROM email_suppressions WHERE email_hash = ?').get(addressHash(email));

export const guardSender = (db: Db, send: Sender): Sender => async (msg) => {
  if (isSuppressed(db, msg.to)) throw new SendError('Not sent: this address bounced, unsubscribed or was erased', false);
  return send(msg);
};

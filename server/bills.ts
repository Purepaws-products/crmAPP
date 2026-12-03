// Supplier bill photos and PDFs. Stored on disk (outside the website folder) with random names;
// served only through the signed-in API. The file type is checked from its first bytes, not trusted
// from the browser.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import type { PurchaseBill } from '../shared/erp.ts';

export const MAX_BILL_BYTES = 12 * 1024 * 1024;
const MAX_BILLS_PER_PURCHASE = 10;
const ORPHAN_HOURS = 24;

const KINDS: { mime: string; ext: string; test: (b: Buffer) => boolean }[] = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/png', ext: 'png', test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: 'image/webp', ext: 'webp', test: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP' },
  { mime: 'image/heic', ext: 'heic', test: (b) => b.toString('latin1', 4, 8) === 'ftyp' && /^(heic|heix|hevc|mif1|msf1|heim|heis)$/.test(b.toString('latin1', 8, 12)) },
  { mime: 'application/pdf', ext: 'pdf', test: (b) => b.toString('latin1', 0, 5) === '%PDF-' },
];

export const sniffBill = (buf: Buffer) => KINDS.find((k) => buf.length > 12 && k.test(buf)) ?? null;

export const billsDir = (uploadsRoot: string) => path.join(uploadsRoot, 'bills');

const COLS = 'id, purchase_id, original_name, mime, size, created_at';

export function getBill(db: Db, id: number) {
  return (db.prepare(`SELECT ${COLS}, stored_name FROM purchase_bills WHERE id = ?`).get(id) as
    | (PurchaseBill & { stored_name: string })
    | undefined) ?? null;
}

export const billsForPurchase = (db: Db, purchaseId: number) =>
  db.prepare(`SELECT ${COLS} FROM purchase_bills WHERE purchase_id = ? ORDER BY id`).all(purchaseId) as unknown as PurchaseBill[];

/** Saves an uploaded file. It stays unattached until a purchase claims it. */
export function saveBill(db: Db, uploadsRoot: string, buf: Buffer, originalName: string | null): PurchaseBill {
  if (!buf.length) throw new HttpError(400, 'The file is empty');
  if (buf.length > MAX_BILL_BYTES) throw new HttpError(413, 'That file is over 12 MB. Take a photo instead, or pick a smaller file.');
  const kind = sniffBill(buf);
  if (!kind) throw new HttpError(415, 'Upload a photo (JPG, PNG, WebP, HEIC) or a PDF');
  const dir = billsDir(uploadsRoot);
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${new Date().toISOString().slice(0, 10)}-${crypto.randomBytes(12).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(dir, stored), buf);
  const name = originalName?.replace(/[\r\n"\\/]/g, '').slice(0, 120) || null;
  const r = db
    .prepare('INSERT INTO purchase_bills (purchase_id, stored_name, original_name, mime, size, created_at) VALUES (NULL, ?, ?, ?, ?, ?)')
    .run(stored, name, kind.mime, buf.length, new Date().toISOString());
  pruneOrphans(db, uploadsRoot);
  return getBill(db, Number(r.lastInsertRowid))!;
}

/** Links uploaded bills to a purchase. Call inside the purchase's transaction. */
export function attachBills(db: Db, purchaseId: number, ids: number[]) {
  const unique = [...new Set(ids)];
  const existing = (db.prepare('SELECT COUNT(*) AS n FROM purchase_bills WHERE purchase_id = ?').get(purchaseId) as { n: number }).n;
  if (existing + unique.length > MAX_BILLS_PER_PURCHASE) throw new HttpError(400, `At most ${MAX_BILLS_PER_PURCHASE} bills per purchase`);
  const claim = db.prepare('UPDATE purchase_bills SET purchase_id = ? WHERE id = ? AND purchase_id IS NULL');
  for (const id of unique)
    if (claim.run(purchaseId, id).changes === 0) throw new HttpError(400, 'A bill upload was not found. Upload it again.');
}

export function deleteBill(db: Db, uploadsRoot: string, id: number) {
  const bill = getBill(db, id);
  if (!bill) return false;
  db.prepare('DELETE FROM purchase_bills WHERE id = ?').run(id);
  fs.rmSync(path.join(billsDir(uploadsRoot), bill.stored_name), { force: true });
  return true;
}

export const billPath = (uploadsRoot: string, storedName: string) => path.join(billsDir(uploadsRoot), storedName);

/** Uploads that never made it onto a purchase (form abandoned) are removed after a day. */
function pruneOrphans(db: Db, uploadsRoot: string) {
  const cutoff = new Date(Date.now() - ORPHAN_HOURS * 3_600_000).toISOString();
  const old = db.prepare('SELECT id FROM purchase_bills WHERE purchase_id IS NULL AND created_at < ?').all(cutoff) as { id: number }[];
  for (const { id } of old) deleteBill(db, uploadsRoot, id);
}

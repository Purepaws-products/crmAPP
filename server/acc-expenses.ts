// Direct expenses (paid without a supplier bill) and receipt attachments for expenses and documents.
// Expense: Dr expense account / Cr the account it was paid from. Void reverses it.
// Attachment files live under uploads/receipts with random names; the type is checked from the bytes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { audit, postJournal, reverseJournal } from './accounts.ts';
import { sniffBill } from './bills.ts';
import type { Attachment, Expense, ExpenseInput } from '../shared/accounts.ts';

export const MAX_RECEIPT_BYTES = 12 * 1024 * 1024;
const MAX_PER_ENTITY = 10;
const receiptsDir = (root: string) => path.join(root, 'receipts');
const now = () => new Date().toISOString();

const EXP_SQL = `SELECT e.id, e.date, e.party_id, p.name AS party_name, e.account_id, a.name AS account_name, e.paid_from_id, f.name AS paid_from_name,
  e.amount, e.tax, e.description, e.reference, e.journal_id, e.void_journal_id
  FROM acc_expenses e JOIN acc_accounts a ON a.id = e.account_id JOIN acc_accounts f ON f.id = e.paid_from_id LEFT JOIN acc_parties p ON p.id = e.party_id`;

export const listAttachments = (db: Db, entity: string, id: number) =>
  db.prepare('SELECT id, original_name, mime, size FROM acc_attachments WHERE entity = ? AND entity_id = ? ORDER BY id').all(entity, id) as unknown as Attachment[];

const toExpense = (db: Db, r: Record<string, unknown>): Expense => {
  const { void_journal_id, ...rest } = r;
  return { ...(rest as unknown as Expense), void: void_journal_id != null, attachments: listAttachments(db, 'expense', Number(r.id)) };
};

export function getExpense(db: Db, id: number): Expense {
  const r = db.prepare(`${EXP_SQL} WHERE e.id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!r) throw new HttpError(404, 'Expense not found');
  return toExpense(db, r);
}

export function listExpenses(db: Db, from?: string | null, to?: string | null): Expense[] {
  return (db.prepare(`${EXP_SQL} WHERE (? IS NULL OR e.date >= ?) AND (? IS NULL OR e.date <= ?) ORDER BY e.date DESC, e.id DESC LIMIT 1000`)
    .all(from ?? null, from ?? null, to ?? null, to ?? null) as Record<string, unknown>[]).map((r) => toExpense(db, r));
}

export function createExpense(db: Db, input: ExpenseInput, actor: string): Expense {
  if (input.amount <= 0) throw new HttpError(400, 'Amount must be more than zero');
  if ((input.tax ?? 0) < 0 || (input.tax ?? 0) >= input.amount) throw new HttpError(400, 'GST must be less than the amount');
  if (input.account_id === input.paid_from_id) throw new HttpError(400, 'Pick different accounts');
  return transaction(db, () => {
    const party = input.party_id ? (db.prepare('SELECT name FROM acc_parties WHERE id = ?').get(input.party_id) as { name: string } | undefined) : undefined;
    const j = postJournal(db, { date: input.date, narration: `${input.description}${party ? ` · ${party.name}` : ''}${input.reference ? ` · ${input.reference}` : ''}`, lines: [
      { account_id: input.account_id, debit: input.amount, credit: 0, party_id: input.party_id ?? null },
      { account_id: input.paid_from_id, debit: 0, credit: input.amount, party_id: input.party_id ?? null },
    ] }, actor, { source: 'expense' });
    const id = Number(db.prepare('INSERT INTO acc_expenses (date, party_id, account_id, paid_from_id, amount, tax, description, reference, journal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.date, input.party_id ?? null, input.account_id, input.paid_from_id, input.amount, input.tax ?? 0, input.description, input.reference ?? null, j.id, now()).lastInsertRowid);
    audit(db, actor, 'create', 'expense', id, input);
    return getExpense(db, id);
  });
}

export function voidExpense(db: Db, id: number, actor: string): Expense {
  return transaction(db, () => {
    const e = getExpense(db, id);
    if (e.void) throw new HttpError(409, 'Already void');
    const r = reverseJournal(db, e.journal_id!, actor, undefined, 'expense voided');
    db.prepare('UPDATE acc_expenses SET void_journal_id = ? WHERE id = ?').run(r.id, id);
    return getExpense(db, id);
  });
}

// ---------- attachments ----------

export function addAttachment(db: Db, root: string, entity: 'expense' | 'doc', entityId: number, buf: Buffer, originalName: string | null, actor: string): Attachment {
  const table = entity === 'expense' ? 'acc_expenses' : 'acc_docs';
  if (!db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(entityId)) throw new HttpError(404, 'Not found');
  if (!buf.length) throw new HttpError(400, 'The file is empty');
  if (buf.length > MAX_RECEIPT_BYTES) throw new HttpError(413, 'That file is over 12 MB');
  const kind = sniffBill(buf);
  if (!kind) throw new HttpError(415, 'Upload a photo (JPG, PNG, WebP, HEIC) or a PDF');
  if (listAttachments(db, entity, entityId).length >= MAX_PER_ENTITY) throw new HttpError(400, `At most ${MAX_PER_ENTITY} files`);
  fs.mkdirSync(receiptsDir(root), { recursive: true });
  const stored = `${now().slice(0, 10)}-${crypto.randomBytes(12).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(receiptsDir(root), stored), buf, { mode: 0o600 });
  const name = originalName?.replace(/[\r\n"\\/]/g, '').slice(0, 120) || null;
  const id = Number(db.prepare('INSERT INTO acc_attachments (entity, entity_id, stored_name, original_name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(entity, entityId, stored, name, kind.mime, buf.length, now()).lastInsertRowid);
  audit(db, actor, 'attach', entity, entityId, { attachment_id: id, name });
  return { id, original_name: name, mime: kind.mime, size: buf.length };
}

export function attachmentFile(db: Db, root: string, id: number) {
  const r = db.prepare('SELECT stored_name, original_name, mime FROM acc_attachments WHERE id = ?').get(id) as { stored_name: string; original_name: string | null; mime: string } | undefined;
  if (!r) throw new HttpError(404, 'File not found');
  return { path: path.join(receiptsDir(root), r.stored_name), name: r.original_name ?? `receipt-${id}`, mime: r.mime };
}

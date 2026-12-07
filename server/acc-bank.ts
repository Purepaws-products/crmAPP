// Bank accounts and statement import. Original files are kept on disk (outside the website folder) with
// random names and served only through the signed-in API. Re-importing the same file, or an overlapping
// statement, adds only lines not seen before.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { audit } from './accounts.ts';
import { parseStatementText, pdfToLines, PARSERS, type ParsedLine } from './acc-parsers.ts';
import type { BankAccount, BankLine, ImportResult, Statement } from '../shared/accounts.ts';

export const MAX_STATEMENT_BYTES = 15 * 1024 * 1024;
const now = () => new Date().toISOString();
export const statementsDir = (uploadsRoot: string) => path.join(uploadsRoot, 'statements');

// ---------- live feeds ----------

/**
 * A source of bank transactions other than file upload. The Account Aggregator route (Setu / Finvu)
 * implements this later: consent → fetch FI data → map to ParsedLine. Lines go through ingestLines, so
 * dedupe, categorisation and reconciliation work the same as for uploaded statements.
 */
export interface BankFeed {
  id: string; // e.g. 'aa-setu'
  name: string;
  /** Starts or checks consent for an account; returns a URL the owner opens to approve, if needed. */
  connect(bankAccountId: number): Promise<{ status: 'active' | 'pending' | 'failed'; approveUrl?: string }>;
  fetch(bankAccountId: number, from: string, to: string): Promise<ParsedLine[]>;
}
const FEEDS = new Map<string, BankFeed>();
export const registerFeed = (f: BankFeed) => void FEEDS.set(f.id, f);

/** Pulls from a registered feed into the same pipeline as uploads. */
export async function syncFeed(db: Db, bankAccountId: number, feedId: string, from: string, to: string) {
  const feed = FEEDS.get(feedId);
  if (!feed) throw new HttpError(400, 'That bank connection is not set up');
  const lines = await feed.fetch(bankAccountId, from, to);
  return transaction(db, () => ingestLines(db, bankAccountId, null, lines));
}

// ---------- bank accounts ----------

const BANK_SQL = `SELECT b.id, b.account_id, b.bank, b.number_last4, b.feed, a.name, a.code,
  (SELECT COALESCE(SUM(debit - credit), 0) FROM acc_lines WHERE account_id = a.id) AS ledger_balance,
  (SELECT balance FROM acc_bank_lines WHERE bank_account_id = b.id AND balance IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1) AS statement_balance,
  (SELECT MAX(date) FROM acc_bank_lines WHERE bank_account_id = b.id) AS last_line_date,
  (SELECT COUNT(*) FROM acc_bank_lines WHERE bank_account_id = b.id AND status IN ('new','categorized')) AS unposted
  FROM acc_bank_accounts b JOIN acc_accounts a ON a.id = b.account_id`;

export const listBankAccounts = (db: Db) => db.prepare(`${BANK_SQL} ORDER BY a.code`).all() as unknown as BankAccount[];

export function getBankAccount(db: Db, id: number): BankAccount {
  const r = db.prepare(`${BANK_SQL} WHERE b.id = ?`).get(id) as unknown as BankAccount | undefined;
  if (!r) throw new HttpError(404, 'Bank account not found');
  return r;
}

export function createBankAccount(db: Db, input: { name: string; bank: string; number_last4?: string | null }, actor: string): BankAccount {
  if (!PARSERS.some((p) => p.id === input.bank)) throw new HttpError(400, 'Unknown bank');
  return transaction(db, () => {
    const used = new Set((db.prepare("SELECT code FROM acc_accounts WHERE code LIKE '11__'").all() as { code: string }[]).map((r) => r.code));
    let n = 1100;
    while (used.has(String(n))) n++;
    if (n > 1199) throw new HttpError(409, 'No free bank account codes left (1100–1199)');
    const acc = db
      .prepare("INSERT INTO acc_accounts (code, name, type, subtype, created_at) VALUES (?, ?, 'asset', 'bank', ?)")
      .run(String(n), input.name, now());
    const r = db
      .prepare('INSERT INTO acc_bank_accounts (account_id, bank, number_last4, created_at) VALUES (?, ?, ?, ?)')
      .run(Number(acc.lastInsertRowid), input.bank, input.number_last4 ?? null, now());
    const id = Number(r.lastInsertRowid);
    audit(db, actor, 'create', 'bank_account', id, input);
    return getBankAccount(db, id);
  });
}

// ---------- import ----------

const norm = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Same transaction → same fingerprint, whichever file (CSV or PDF) it came from. */
function fingerprints(lines: ParsedLine[]) {
  const seen = new Map<string, number>();
  return lines.map((l) => {
    const base = l.balance != null ? `${l.date}|${l.debit}|${l.credit}|${l.balance}` : `${l.date}|${l.debit}|${l.credit}|${norm(l.description).slice(0, 24)}|${l.ref ?? ''}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n > 1 ? `${base}#${n}` : base;
  });
}

/** Inserts lines not already present for this bank account. Returns how many were new. */
export function ingestLines(db: Db, bankAccountId: number, statementId: number | null, lines: ParsedLine[]) {
  const fps = fingerprints(lines);
  const ins = db.prepare(
    `INSERT OR IGNORE INTO acc_bank_lines (bank_account_id, statement_id, date, value_date, description, ref, debit, credit, balance, fingerprint, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let added = 0;
  const at = now();
  lines.forEach((l, i) => {
    const r = ins.run(bankAccountId, statementId, l.date, l.value_date, l.description.slice(0, 500), l.ref, l.debit, l.credit, l.balance, fps[i], at);
    added += Number(r.changes);
  });
  ignoreBeforeStart(db);
  return { total: lines.length, added };
}

/** Lines dated before the books start (setting acc_autopost_from) are history: the opening balance covers them. */
export function ignoreBeforeStart(db: Db) {
  const from = (db.prepare("SELECT value FROM settings WHERE key = 'acc_autopost_from'").get() as { value: string } | undefined)?.value;
  if (from) db.prepare("UPDATE acc_bank_lines SET status = 'ignored' WHERE status IN ('new','categorized') AND date < ?").run(from);
}

export async function importStatement(
  db: Db,
  uploadsRoot: string,
  bankAccountId: number,
  buf: Buffer,
  originalName: string | null,
  password?: string,
): Promise<ImportResult> {
  const bank = getBankAccount(db, bankAccountId);
  if (!buf.length) throw new HttpError(400, 'The file is empty');
  if (buf.length > MAX_STATEMENT_BYTES) throw new HttpError(413, 'That file is over 15 MB');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const dup = db.prepare('SELECT id, imported_at FROM acc_statements WHERE bank_account_id = ? AND sha256 = ?').get(bankAccountId, sha256) as
    | { id: number; imported_at: string }
    | undefined;
  if (dup) throw new HttpError(409, `This exact file was already imported on ${dup.imported_at.slice(0, 10)}`);

  const isPdf = buf.toString('latin1', 0, 5) === '%PDF-';
  let text: string;
  if (isPdf) {
    try {
      text = await pdfToLines(buf, password || undefined);
    } catch (e) {
      const status = (e as { status?: number }).status;
      throw new HttpError(status ?? 422, status ? (e as Error).message : "Couldn't read that PDF");
    }
  } else {
    text = buf.toString('utf8').replace(/^﻿/, '');
    if (text.includes('\u0000')) throw new HttpError(415, 'Upload the CSV, TXT or PDF statement. Save Excel (.xls/.xlsx) downloads as CSV first.');
  }
  const parsed = parseStatementText(text, isPdf ? 'pdf' : 'csv', bank.bank);
  if (!parsed.lines.length) throw new HttpError(422, parsed.warnings[0] ?? 'No transactions found');

  const dir = statementsDir(uploadsRoot);
  fs.mkdirSync(dir, { recursive: true });
  const stored = `${now().slice(0, 10)}-${crypto.randomBytes(12).toString('hex')}.${isPdf ? 'pdf' : 'csv'}`;
  fs.writeFileSync(path.join(dir, stored), buf, { mode: 0o600 });
  const name = originalName?.replace(/[\r\n"\\/]/g, '').slice(0, 120) || null;
  const dates = parsed.lines.map((l) => l.date).sort();

  try {
    return transaction(db, () => {
      const r = db
        .prepare(
          `INSERT INTO acc_statements (bank_account_id, original_name, stored_name, mime, size, sha256, parser, period_from, period_to, lines_total, lines_new, balance_breaks, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(bankAccountId, name, stored, isPdf ? 'application/pdf' : 'text/csv', buf.length, sha256, parsed.parser, dates[0], dates[dates.length - 1], parsed.lines.length, parsed.balance_breaks, now());
      const statementId = Number(r.lastInsertRowid);
      const { added } = ingestLines(db, bankAccountId, statementId, parsed.lines);
      db.prepare('UPDATE acc_statements SET lines_new = ? WHERE id = ?').run(added, statementId);
      audit(db, 'owner', 'import', 'statement', statementId, { bank_account_id: bankAccountId, name, parser: parsed.parser, lines: parsed.lines.length, added });
      return {
        statement_id: statementId,
        parser: parsed.parser,
        period_from: dates[0],
        period_to: dates[dates.length - 1],
        total: parsed.lines.length,
        added,
        duplicates: parsed.lines.length - added,
        balance_breaks: parsed.balance_breaks,
        warnings: parsed.warnings,
      };
    });
  } catch (e) {
    fs.rmSync(path.join(dir, stored), { force: true });
    throw e;
  }
}

export const listStatements = (db: Db, bankAccountId: number) =>
  db
    .prepare('SELECT id, original_name, mime, size, parser, period_from, period_to, lines_total, lines_new, balance_breaks, imported_at FROM acc_statements WHERE bank_account_id = ? ORDER BY id DESC')
    .all(bankAccountId) as unknown as Statement[];

export function statementFile(db: Db, uploadsRoot: string, id: number) {
  const r = db.prepare('SELECT stored_name, original_name, mime FROM acc_statements WHERE id = ?').get(id) as
    | { stored_name: string; original_name: string | null; mime: string }
    | undefined;
  if (!r) throw new HttpError(404, 'Statement not found');
  return { path: path.join(statementsDir(uploadsRoot), r.stored_name), name: r.original_name ?? `statement-${id}`, mime: r.mime };
}

export interface BankLineFilter {
  bank_account_id?: number | null;
  status?: string | null;
  from?: string | null;
  to?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
}

export function listBankLines(db: Db, f: BankLineFilter): { total: number; lines: BankLine[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.bank_account_id) (where.push('l.bank_account_id = ?'), args.push(f.bank_account_id));
  if (f.status) (where.push('l.status = ?'), args.push(f.status));
  if (f.from) (where.push('l.date >= ?'), args.push(f.from));
  if (f.to) (where.push('l.date <= ?'), args.push(f.to));
  if (f.q) (where.push('l.description LIKE ?'), args.push(`%${f.q}%`));
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM acc_bank_lines l ${w}`).get(...args) as { n: number }).n;
  const lines = db
    .prepare(
      `SELECT l.id, l.bank_account_id, l.date, l.value_date, l.description, l.ref, l.debit, l.credit, l.balance, l.status,
              l.category_id, a.name AS category_name, l.party_id, l.rule_id, l.journal_id
       FROM acc_bank_lines l LEFT JOIN acc_accounts a ON a.id = l.category_id ${w}
       ORDER BY l.date DESC, l.id DESC LIMIT ? OFFSET ?`,
    )
    .all(...args, f.limit ?? 100, f.offset ?? 0) as unknown as BankLine[];
  return { total, lines };
}

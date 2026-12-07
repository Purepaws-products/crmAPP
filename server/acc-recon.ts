// Bank reconciliation: pair statement lines with ledger lines on the bank's ledger account.
//  - Lines posted from the statement are matched automatically (method 'posted').
//  - Entries made elsewhere (manual journals, auto-posted sales or purchase payments) are matched by
//    amount and direction within a date window; text overlap (reference numbers, names) breaks ties.
//  - The summary explains any gap between the statement balance and the books.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { audit } from './accounts.ts';
import { getBankAccount } from './acc-bank.ts';
import { normText } from './acc-rules.ts';
import type { ReconCandidate, ReconSummary } from '../shared/accounts.ts';

const WINDOW_DAYS = 7;
const AUTO_DAYS = 3;
const dayDiff = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

interface OpenBank { id: number; date: string; description: string; ref: string | null; debit: number; credit: number }
interface OpenLedger { id: number; date: string; narration: string; memo: string | null; debit: number; credit: number; journal_id: number }

function openBankLines(db: Db, bankId: number, asOf?: string) {
  return db
    .prepare(
      `SELECT id, date, description, ref, debit, credit FROM acc_bank_lines
       WHERE bank_account_id = ? AND status IN ('new','categorized') AND (? IS NULL OR date <= ?)
       ORDER BY date, id`,
    )
    .all(bankId, asOf ?? null, asOf ?? null) as unknown as OpenBank[];
}

function openLedgerLines(db: Db, accountId: number, asOf?: string) {
  return db
    .prepare(
      `SELECT l.id, j.date, j.narration, l.memo, l.debit, l.credit, j.id AS journal_id
       FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id
       WHERE l.account_id = ? AND (? IS NULL OR j.date <= ?)
         AND NOT EXISTS (SELECT 1 FROM acc_recon r WHERE r.ledger_line_id = l.id)
         -- a journal and its reversal cancel out: neither needs a statement line
         AND NOT EXISTS (SELECT 1 FROM acc_journals x WHERE x.reverses_id = j.id)
         AND j.reverses_id IS NULL
         AND j.source <> 'opening' -- opening balance stands for statement history before the first import
       ORDER BY j.date, l.id`,
    )
    .all(accountId, asOf ?? null, asOf ?? null) as unknown as OpenLedger[];
}

function textScore(a: string, b: string) {
  const wa = new Set(normText(a).trim().split(' ').filter((w) => w.length > 2));
  const wb = normText(b).trim().split(' ').filter((w) => w.length > 2);
  return wb.filter((w) => wa.has(w)).length;
}

/** Candidate ledger lines for each open statement line, best first. */
export function suggestMatches(db: Db, bankId: number): { bank_line_id: number; candidates: ReconCandidate[] }[] {
  const bank = getBankAccount(db, bankId);
  const ledger = openLedgerLines(db, bank.account_id);
  const out: { bank_line_id: number; candidates: ReconCandidate[] }[] = [];
  for (const b of openBankLines(db, bankId)) {
    // A withdrawal on the statement is a credit to the bank account in the books, and vice versa.
    const cands = ledger
      .filter((l) => l.debit === b.credit && l.credit === b.debit && dayDiff(l.date, b.date) <= WINDOW_DAYS)
      .map((l) => ({
        ledger_line_id: l.id,
        journal_id: l.journal_id,
        date: l.date,
        narration: l.memo ? `${l.narration} · ${l.memo}` : l.narration,
        amount: l.debit || l.credit,
        days_apart: Math.round(dayDiff(l.date, b.date)),
        score: textScore(`${b.description} ${b.ref ?? ''}`, `${l.narration} ${l.memo ?? ''}`) * 2 - dayDiff(l.date, b.date),
      }))
      .sort((x, y) => y.score - x.score);
    if (cands.length) out.push({ bank_line_id: b.id, candidates: cands.slice(0, 5) });
  }
  return out;
}

export function matchLine(db: Db, bankLineId: number, ledgerLineId: number, method: 'auto' | 'manual', actor: string) {
  transaction(db, () => {
    const b = db.prepare('SELECT bl.id, bl.status, bl.debit, bl.credit, ba.account_id FROM acc_bank_lines bl JOIN acc_bank_accounts ba ON ba.id = bl.bank_account_id WHERE bl.id = ?').get(bankLineId) as
      | { id: number; status: string; debit: number; credit: number; account_id: number }
      | undefined;
    if (!b) throw new HttpError(404, 'Statement line not found');
    if (b.status !== 'new' && b.status !== 'categorized') throw new HttpError(409, 'That statement line is already posted, matched or ignored');
    const l = db.prepare('SELECT id, journal_id, account_id, debit, credit FROM acc_lines WHERE id = ?').get(ledgerLineId) as
      | { id: number; journal_id: number; account_id: number; debit: number; credit: number }
      | undefined;
    if (!l || l.account_id !== b.account_id) throw new HttpError(400, 'That entry is not on this bank account');
    if (l.debit !== b.credit || l.credit !== b.debit) throw new HttpError(400, 'Amounts or direction differ');
    if (db.prepare('SELECT 1 FROM acc_recon WHERE ledger_line_id = ?').get(ledgerLineId)) throw new HttpError(409, 'That entry is already matched');
    db.prepare('INSERT INTO acc_recon (bank_line_id, ledger_line_id, method, matched_at) VALUES (?, ?, ?, ?)').run(bankLineId, ledgerLineId, method, new Date().toISOString());
    db.prepare("UPDATE acc_bank_lines SET status = 'matched', journal_id = ? WHERE id = ?").run(l.journal_id, bankLineId);
    audit(db, actor, 'match', 'bank_line', bankLineId, { ledger_line_id: ledgerLineId, method });
  });
}

export function unmatchLine(db: Db, bankLineId: number, actor: string) {
  transaction(db, () => {
    const b = db.prepare('SELECT status, category_id FROM acc_bank_lines WHERE id = ?').get(bankLineId) as { status: string; category_id: number | null } | undefined;
    if (!b || b.status !== 'matched') throw new HttpError(409, 'That line is not matched');
    db.prepare('DELETE FROM acc_recon WHERE bank_line_id = ?').run(bankLineId);
    db.prepare('UPDATE acc_bank_lines SET status = ?, journal_id = NULL WHERE id = ?').run(b.category_id ? 'categorized' : 'new', bankLineId);
    audit(db, actor, 'unmatch', 'bank_line', bankLineId, {});
  });
}

/** Matches lines with exactly one candidate close in date, where that candidate isn't wanted by another line. */
export function autoMatch(db: Db, bankId: number, actor: string) {
  const sugg = suggestMatches(db, bankId);
  const wanted = new Map<number, number>();
  for (const s of sugg) for (const c of s.candidates) wanted.set(c.ledger_line_id, (wanted.get(c.ledger_line_id) ?? 0) + 1);
  let n = 0;
  return transaction(db, () => {
    for (const s of sugg) {
      const close = s.candidates.filter((c) => c.days_apart <= AUTO_DAYS);
      if (close.length !== 1 || wanted.get(close[0].ledger_line_id) !== 1) continue;
      matchLine(db, s.bank_line_id, close[0].ledger_line_id, 'auto', actor);
      n++;
    }
    return n;
  });
}

/**
 * Reconciliation statement as on a date:
 *   statement balance − books balance = (in statement, not in books) − (in books, not on statement)
 */
export function reconSummary(db: Db, bankId: number, asOf: string): ReconSummary {
  const bank = getBankAccount(db, bankId);
  const stmt = db
    .prepare('SELECT balance FROM acc_bank_lines WHERE bank_account_id = ? AND date <= ? AND balance IS NOT NULL ORDER BY date DESC, id DESC LIMIT 1')
    .get(bankId, asOf) as { balance: number } | undefined;
  const books = (
    db.prepare('SELECT COALESCE(SUM(l.debit - l.credit), 0) AS b FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id WHERE l.account_id = ? AND j.date <= ?').get(bank.account_id, asOf) as { b: number }
  ).b;
  const bankOnly = openBankLines(db, bankId, asOf);
  const bookOnly = openLedgerLines(db, bank.account_id, asOf);
  const bankOnlyNet = bankOnly.reduce((s, l) => s + l.credit - l.debit, 0);
  const bookOnlyNet = bookOnly.reduce((s, l) => s + l.debit - l.credit, 0);
  const statement = stmt?.balance ?? null;
  const unexplained = statement == null ? null : statement - books - bankOnlyNet + bookOnlyNet;
  return {
    as_of: asOf,
    statement_balance: statement,
    books_balance: books,
    bank_only: { count: bankOnly.length, net: bankOnlyNet },
    books_only: bookOnly.map((l) => ({ ledger_line_id: l.id, journal_id: l.journal_id, date: l.date, narration: l.narration, amount: l.debit - l.credit })),
    books_only_net: bookOnlyNet,
    unexplained,
  };
}

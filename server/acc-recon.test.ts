// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, postJournal, setOpeningBalances } from './accounts.ts';
import { createBankAccount, ingestLines } from './acc-bank.ts';
import { postLines, setCategory, unpostLine } from './acc-rules.ts';
import { autoMatch, reconSummary, suggestMatches, unmatchLine } from './acc-recon.ts';

test('reconciliation: posted lines, auto-match, book-only entries and the summary', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  const bank = createBankAccount(db, { name: 'HDFC Current', bank: 'hdfc' }, 'test');
  const id = (k: string) => accountByKey(db, k).id;
  setOpeningBalances(db, '2026-10-31', [{ account_id: bank.account_id, debit: 5000000, credit: 0 }], 'test');
  // Books: a B2B receipt entered by hand, and a cheque that hasn't cleared yet.
  postJournal(db, { date: '2026-11-04', narration: 'Receipt from Wholesale Buyer inv 1042', lines: [
    { account_id: bank.account_id, debit: 4000000, credit: 0 }, { account_id: id('receivable'), debit: 0, credit: 4000000 },
  ] }, 'test');
  postJournal(db, { date: '2026-11-28', narration: 'Cheque 000123 to landlord', lines: [
    { account_id: id('misc_expense'), debit: 1500000, credit: 0 }, { account_id: bank.account_id, debit: 0, credit: 1500000 },
  ] }, 'test');
  ingestLines(db, bank.id, null, [
    { date: '2026-11-02', value_date: null, description: 'NEFT CR-ICIC0000001-WHOLESALE BUYER-INV1042', ref: null, debit: 0, credit: 4000000, balance: 9000000 },
    { date: '2026-11-05', value_date: null, description: 'POS 4160XXXX AMAZON WEB SERVICES', ref: null, debit: 199900, credit: 0, balance: 8800100 },
    { date: '2026-11-30', value_date: null, description: 'SMS CHARGES', ref: null, debit: 1770, credit: 0, balance: 8798330 },
  ]);
  const line = (d: string) => (db.prepare('SELECT id, status FROM acc_bank_lines WHERE description LIKE ?').get(`%${d}%`) as { id: number; status: string });

  assert.equal(suggestMatches(db, bank.id).length, 1);
  assert.equal(autoMatch(db, bank.id, 'test'), 1);
  assert.equal(line('WHOLESALE').status, 'matched');

  setCategory(db, [line('AMAZON').id], id('misc_expense'), false, 'test');
  postLines(db, [line('AMAZON').id], 'test');

  let s = reconSummary(db, bank.id, '2026-11-30');
  assert.equal(s.statement_balance, 8798330);
  assert.equal(s.bank_only.count, 1); // SMS charges not yet in books
  assert.equal(s.books_only.length, 1); // uncleared cheque
  assert.equal(s.unexplained, 0);

  unpostLine(db, line('AMAZON').id, 'test');
  unmatchLine(db, line('WHOLESALE').id, 'test');
  s = reconSummary(db, bank.id, '2026-11-30');
  assert.equal(s.unexplained, 0);
  assert.equal(s.bank_only.count, 3);
});

// Synthetic sample data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, setLockDate, trialBalance } from './accounts.ts';
import { createBankAccount, ingestLines } from './acc-bank.ts';
import { autoCategorize, counterparty, ensureBuiltinRules, postLines, setCategory, unpostLine } from './acc-rules.ts';
import type { ParsedLine } from './acc-parsers.ts';

const L = (date: string, description: string, debit: number, credit: number, balance: number): ParsedLine => ({ date, value_date: null, description, ref: null, debit, credit, balance });

function setup() {
  const db = openDb(':memory:');
  ensureChart(db);
  ensureBuiltinRules(db);
  const bank = createBankAccount(db, { name: 'HDFC Current', bank: 'hdfc' }, 'test');
  ingestLines(db, bank.id, null, [
    L('2026-11-01', 'RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 1876025, 6876025),
    L('2026-11-02', 'NEFT DR-HDFC0000123-KSEB LTD-ELECTRICITY', 342050, 0, 6533975),
    L('2026-11-03', 'UPI-ABC SPICES-abcspices@okhdfc-HDFC0000123-630812345678-PAYMENT', 1250000, 0, 5283975),
    L('2026-11-10', 'UPI-ABC SPICES-abcspices@okhdfc-HDFC0000123-630899998888-PAYMENT', 800000, 0, 4483975),
    L('2026-11-12', 'UPI-UNKNOWN PERSON-xyz@ybl-SBIN0001234-630877776666-UPI', 50000, 0, 4433975),
  ]);
  const line = (desc: string) => db.prepare('SELECT * FROM acc_bank_lines WHERE description LIKE ? ORDER BY id').get(`%${desc}%`) as { id: number; category_id: number | null; status: string; journal_id: number | null };
  return { db, bank, line };
}

describe('categorisation', () => {
  test('counterparty from Indian narrations', () => {
    assert.equal(counterparty('UPI-ABC SPICES-abcspices@okhdfc-HDFC0000123-630812345678-PAYMENT'), 'ABC SPICES');
    assert.equal(counterparty('NEFT DR-HDFC0000123-KSEB LTD-ELECTRICITY'), 'KSEB LTD');
    assert.equal(counterparty('POS 416021XXXXXX1234 AMAZON WEB SERVICES'), 'AMAZON WEB SERVICES');
  });

  test('built-in rules, learning from a correction, and posting', () => {
    const { db, line } = setup();
    assert.equal(autoCategorize(db), 2); // Razorpay, KSEB
    assert.equal(line('RAZORPAY').category_id, accountByKey(db, 'gateway_clearing').id);
    const raw = accountByKey(db, 'purchases_raw').id;
    const first = line('630812345678');
    const res = setCategory(db, [first.id], raw, true, 'test');
    assert.equal(res.rules_learned, 1);
    assert.equal(res.similar_updated, 1); // the second ABC SPICES payment
    assert.equal(line('630899998888').category_id, raw);
    assert.equal(line('UNKNOWN PERSON').status, 'new');

    const ids = (db.prepare("SELECT id FROM acc_bank_lines WHERE status = 'categorized'").all() as { id: number }[]).map((r) => r.id);
    const p = postLines(db, ids, 'test');
    assert.deepEqual([p.posted, p.errors.length], [4, 0]);
    const tb = trialBalance(db, null);
    assert.equal(tb.find((r) => r.account_id === raw)?.balance, 2050000);
    assert.equal(tb.reduce((s, r) => s + r.balance, 0), 0);

    // Correcting a posted line: unpost reverses the journal; lines in a locked period reverse today.
    setLockDate(db, '2026-11-30', 'test');
    unpostLine(db, first.id, 'test');
    assert.equal(line('630812345678').status, 'categorized');
    assert.equal(trialBalance(db, null).find((r) => r.account_id === raw)?.balance, 800000);
  });
});

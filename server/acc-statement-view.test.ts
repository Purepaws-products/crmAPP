// Synthetic sample data only: no real bank data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart } from './accounts.ts';
import { createBankAccount, ingestLines } from './acc-bank.ts';
import { ensureBuiltinRules } from './acc-rules.ts';
import { setAutopostFrom } from './acc-autopost.ts';
import { sortPayee, statementView } from './acc-statement-view.ts';

function setup(drop?: number) {
  const db = openDb(':memory:');
  ensureChart(db);
  ensureBuiltinRules(db);
  const bank = createBankAccount(db, { name: 'Sample', bank: 'hdfc' }, 'test').id;
  let balance = 1000000;
  const line = (date: string, description: string, net: number) => {
    balance += net;
    return { date, value_date: date, description, ref: null, debit: net < 0 ? -net : 0, credit: net > 0 ? net : 0, balance };
  };
  const lines = [
    line('2026-09-05', 'UPI-SAMPLE SPICES-spices@okaxis-PAYMENT', -200000),
    line('2026-10-03', 'UPI-SAMPLE SPICES-spices@okaxis-PAYMENT', -100000),
    line('2026-10-20', 'NEFT CR-HDFC0001-SAMPLE BUYER-INV', 500000),
    line('2026-11-02', 'UPI-SAMPLE SPICES-spices@okaxis-PAYMENT', -150000),
    line('2026-11-06', 'UPI-TEST PERSON-person@okaxis-X', -50000),
  ];
  ingestLines(db, bank, null, lines.filter((_, i) => i !== drop));
  return { db, bank };
}

test('months, part-month comparison and the missing-statement reminder', () => {
  const { db, bank } = setup();
  const v = statementView(db, bank, null, '2026-12-10');
  assert.deepEqual(v.months.map((m) => [m.month, m.money_in, m.money_out, m.opening, m.closing, m.complete, m.gap]), [
    ['2026-09', 0, 200000, 1000000, 800000, true, false],
    ['2026-10', 500000, 100000, 800000, 1200000, true, false],
    ['2026-11', 0, 200000, 1200000, 1000000, false, false],
  ]);
  assert.equal(v.month, '2026-11');
  assert.equal(v.due, '2026-11');
  assert.deepEqual(v.detail!.previous, { money_in: 0, money_out: 100000 }); // 1-6 Oct only, not the whole of October
  assert.deepEqual(v.detail!.lowest, { date: '2026-11-06', balance: 1000000 });
  const all = statementView(db, bank, 'all', '2026-11-20');
  assert.equal(all.due, null);
  assert.equal(all.detail!.money_out, 500000);
});

test('a missing transaction between months is flagged', () => {
  const { db, bank } = setup(2);
  assert.deepEqual(statementView(db, bank, null, '2026-12-10').months.map((m) => m.gap), [false, false, true]);
});

test('sorting a payee covers every month, and leaves history out of the books', () => {
  const { db, bank } = setup();
  setAutopostFrom(db, '2026-10-01');
  const raw = accountByKey(db, 'purchases_raw').id;
  assert.equal(sortPayee(db, bank, { name: 'SAMPLE SPICES', direction: 'debit', account_id: raw }, 'test').updated, 3);
  assert.equal(statementView(db, bank, '2026-09', '2026-12-10').detail!.out_categories[0].account_id, raw);
  const st = db.prepare('SELECT status FROM acc_bank_lines WHERE category_id = ? ORDER BY date').all(raw) as { status: string }[];
  assert.deepEqual(st.map((x) => x.status), ['ignored', 'categorized', 'categorized']);
  assert.ok(!statementView(db, bank, 'all', '2026-12-10').detail!.unsorted.some((u) => u.name === 'SAMPLE SPICES'));
});

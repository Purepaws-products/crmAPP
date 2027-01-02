import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { ensureChart, listAccounts, postJournal, setOpeningBalances } from './accounts.ts';
import { createExpense, voidExpense } from './acc-expenses.ts';
import { createDoc, saveParty } from './acc-docs.ts';
import { createBankAccount, ingestLines } from './acc-bank.ts';
import { postLines, setCategory } from './acc-rules.ts';
import { matchTypedExpenses, moneyOverview, setRules, similarPayments, suggestRules } from './money.ts';
import { DEFAULT_RULES } from '../shared/money.ts';

const AS_OF = '2027-01-15';
const L = (rupees: number) => rupees * 100;

function books() {
  const db = openDb(':memory:');
  ensureChart(db);
  const id = (key: string) => listAccounts(db).find((a) => a.system_key === key || a.code === key)!.id;
  const move = (date: string, dr: string, cr: string, rupees: number) =>
    postJournal(db, { date, narration: `${dr} from ${cr}`, lines: [{ account_id: id(dr), debit: L(rupees), credit: 0 }, { account_id: id(cr), debit: 0, credit: L(rupees) }] }, 'test');
  return { db, id, move };
}

/** Three full months: sales 100,000, materials 50,000, ads 20,000, rent 10,000 each. */
function threeMonths() {
  const b = books();
  setOpeningBalances(b.db, '2026-10-01', [{ account_id: b.id('cash'), debit: L(100000), credit: 0 }], 'test');
  for (const m of ['2026-10', '2026-11', '2026-12']) {
    b.move(`${m}-05`, 'cash', 'sales_online', 100000);
    b.move(`${m}-06`, 'purchases_raw', 'cash', 50000);
    b.move(`${m}-07`, 'advertising', 'cash', 20000);
    b.move(`${m}-08`, '5400', 'cash', 10000);
  }
  return b;
}

test('empty books: no numbers invented', () => {
  const { db } = books();
  const m = moneyOverview(db, AS_OF);
  assert.equal(m.cash, 0);
  assert.equal(m.safe.amount, 0);
  assert.ok(m.gaps.length >= 2);
  assert.ok(m.results.filter((r) => r.key !== 'collect').every((r) => r.status === 'unknown'));
  assert.equal(suggestRules(db, AS_OF).months, 0);
});

test('safe to spend holds back bills, tax and the reserve', () => {
  const { db, id, move } = threeMonths();
  move('2027-01-03', '5900', 'gst_payable', 3000);
  const vendor = saveParty(db, { kind: 'vendor', name: 'Meat Co', gstin: null, pan: null, phone: null, email: null, state_code: '32', tds_section: null, notes: null }, 'test');
  createDoc(db, { kind: 'bill', number: 'M1', party_id: vendor.id, date: '2027-01-10', due_date: '2027-01-20', notes: null, lines: [{ description: 'Beef', qty: 1, rate: L(15000), account_id: id('purchases_raw') }] }, 'test');
  const m = moneyOverview(db, AS_OF);
  assert.equal(m.cash, L(160000));
  assert.equal(m.safe.bills, L(15000));
  assert.equal(m.safe.tax, L(3000));
  assert.equal(m.safe.cushion, L(20000)); // 2 months × 10,000 rent
  assert.equal(m.safe.amount, L(160000 - 15000 - 3000 - 20000));
});

test('rules are judged on the last three months and suggestions tighten gently', () => {
  const { db } = threeMonths();
  const status = Object.fromEntries(moneyOverview(db, AS_OF).results.map((r) => [r.key, r.status]));
  assert.equal(status.materials, 'broken'); // 50% against 40%
  assert.equal(status.ads, 'broken'); // 20% against 15%
  assert.equal(status.running, 'ok');
  assert.equal(status.ad_return, 'ok'); // 5× against a 2× break-even
  assert.equal(status.growth, 'broken');
  const s = suggestRules(db, AS_OF);
  assert.equal(s.months, 3);
  assert.equal(s.rules.materials_pct, 47);
  assert.equal(s.rules.ads_pct, 17);
  setRules(db, { ...DEFAULT_RULES, materials_pct: 55, ads_pct: 25 }, 'test');
  const m = moneyOverview(db, AS_OF);
  assert.equal(m.results.find((r) => r.key === 'materials')!.status, 'ok');
  assert.equal(m.plan.expected_sales, L(100000));
  assert.equal(m.plan.buckets[0].planned, L(55000));
});

test('a voided expense leaves no money in or out', () => {
  const { db, id } = books();
  const e = createExpense(db, { date: new Date().toISOString().slice(0, 10), account_id: id('5400'), paid_from_id: id('cash'), amount: L(500), description: 'Rent' }, 'test');
  voidExpense(db, e.id, 'test');
  const m = moneyOverview(db, new Date().toISOString().slice(0, 10));
  assert.deepEqual(m.month, { money_in: 0, money_out: 0 });
});

test('a typed expense is matched, not booked again, when its statement line is posted', () => {
  const { db, id } = books();
  const bank = createBankAccount(db, { name: 'HDFC', bank: 'hdfc', number_last4: null }, 'test');
  createExpense(db, { date: '2027-01-10', account_id: id('5400'), paid_from_id: bank.account_id, amount: L(500), description: 'Rent' }, 'test');
  assert.equal(similarPayments(db, L(500), '2027-01-11').length, 1);
  ingestLines(db, bank.id, null, [
    { date: '2027-01-11', value_date: null, description: 'UPI-LANDLORD', ref: null, debit: L(500), credit: 0, balance: null },
    { date: '2027-01-12', value_date: null, description: 'UPI-LANDLORD AGAIN', ref: null, debit: L(500), credit: 0, balance: null },
  ]);
  const lines = (db.prepare('SELECT id FROM acc_bank_lines ORDER BY date').all() as { id: number }[]).map((x) => x.id);
  setCategory(db, lines, id('5400'), false, 'test');
  assert.equal(matchTypedExpenses(db, lines, 'test'), 1);
  assert.equal(postLines(db, lines, 'test').posted, 1); // only the second, real, payment
  const rent = db.prepare('SELECT SUM(debit - credit) AS n FROM acc_lines WHERE account_id = ?').get(id('5400')) as { n: number };
  assert.equal(rent.n, L(1000));
});

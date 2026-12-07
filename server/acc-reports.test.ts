// Synthetic sample data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, postJournal, setOpeningBalances } from './accounts.ts';
import { balanceSheet, cashFlow, profitAndLoss } from './acc-reports.ts';
import { splitPeriods } from '../shared/accounts.ts';

function books() {
  const db = openDb(':memory:');
  ensureChart(db);
  const id = (k: string) => accountByKey(db, k).id;
  const j = (date: string, narration: string, dr: string, cr: string, amt: number) =>
    postJournal(db, { date, narration, lines: [{ account_id: id(dr), debit: amt, credit: 0 }, { account_id: id(cr), debit: 0, credit: amt }] }, 'test');
  setOpeningBalances(db, '2026-03-31', [{ account_id: id('cash'), debit: 10000000, credit: 0 }], 'test');
  j('2025-12-10', 'Last year sale', 'cash', 'sales_b2b', 500000); // earlier FY, before opening (sample)
  j('2026-04-05', 'Sale', 'cash', 'sales_online', 3000000);
  j('2026-04-20', 'Meat', 'purchases_raw', 'cash', 1200000);
  j('2026-05-02', 'Sale', 'gateway_clearing', 'sales_online', 2000000);
  j('2026-05-04', 'Settlement', 'cash', 'gateway_clearing', 2000000);
  j('2026-05-10', 'Ads', 'advertising', 'cash', 300000);
  j('2026-07-01', 'Loan in', 'cash', 'capital', 5000000);
  return db;
}

const row = (r: { rows: { label: string; total: number }[] }, label: string) => r.rows.find((x) => x.label === label)?.total;

describe('reports', () => {
  test('period splitting', () => {
    assert.deepEqual(splitPeriods('2026-04-01', '2027-03-31', 'quarter').map((c) => c.label), ['Q1 26-27', 'Q2 26-27', 'Q3 26-27', 'Q4 26-27']);
    assert.equal(splitPeriods('2027-01-15', '2027-02-10', 'quarter')[0].to, '2027-02-10');
    assert.equal(splitPeriods('2026-04-01', '2026-06-30', 'month').length, 3);
    const w = splitPeriods('2026-12-02', '2026-12-14', 'week');
    assert.deepEqual([w.length, w[0].from, w[1].from], [3, '2026-12-02', '2026-12-07']);
  });

  test('P&L by month', () => {
    const pl = profitAndLoss(books(), '2026-04-01', '2026-06-30', 'month');
    assert.equal(pl.columns.length, 3);
    assert.equal(row(pl, 'Total sales'), 5000000);
    assert.equal(row(pl, 'Gross profit'), 3800000);
    const net = pl.rows.find((r) => r.label === 'Net profit')!;
    assert.deepEqual(net.values, [1800000, 1700000, 0]);
  });

  test('balance sheet balances, with earlier-year profit carried forward', () => {
    const bs = balanceSheet(books(), '2026-09-30');
    assert.equal(bs.checks[0].ok, true);
    assert.equal(row(bs, 'Profit this year'), 3500000);
    assert.equal(row(bs, 'Profit and loss b/f (earlier years)'), 500000);
    const q = balanceSheet(books(), '2026-09-30', 'quarter', '2026-04-01');
    assert.equal(q.checks[0].ok, true);
  });

  test('cash flow ties to the ledger', () => {
    const cf = cashFlow(books(), '2026-04-01', '2026-09-30', 'quarter');
    assert.equal(cf.checks[0].ok, true);
    assert.equal(row(cf, 'Net cash from financing activities'), 5000000);
    assert.equal(row(cf, 'Net cash from operating activities'), 3500000);
  });
});

// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, trialBalance } from './accounts.ts';
import { createAsset, depreciationSchedule, listAssets, postDepreciation } from './acc-assets.ts';

test('WDV depreciation with the half-year rule, posted once per year', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  const plant = (db.prepare("SELECT id FROM acc_accounts WHERE code = '1510'").get() as { id: number }).id;
  const cash = accountByKey(db, 'cash').id;
  createAsset(db, { name: 'Dehydrator', account_id: plant, purchase_date: '2026-05-10', cost: 20000000, method: 'wdv', rate: 15, paid_from_id: cash }, 'test');
  createAsset(db, { name: 'Vacuum sealer', account_id: plant, purchase_date: '2026-12-01', cost: 4000000, method: 'wdv', rate: 15 }, 'test');
  const s = depreciationSchedule(db, '2026-04-01');
  assert.deepEqual(s.map((l) => [l.amount, l.half_year]), [[3000000, false], [300000, true]]);
  assert.equal(postDepreciation(db, '2026-04-01', 'test'), 2);
  assert.equal(postDepreciation(db, '2026-04-01', 'test'), 0);
  assert.equal(depreciationSchedule(db, '2027-04-01')[0].amount, 2550000); // 15% of 1,70,000
  assert.equal(listAssets(db)[0].book_value, 17000000);
  assert.equal(trialBalance(db, null).find((r) => r.account_id === accountByKey(db, 'depreciation').id)?.balance, 3300000);
});

test('budgets: set, compare with actuals, fill from last year', async () => {
  const { budgetFromLastYear, budgetVsActual, setBudgets } = await import('./acc-budgets.ts');
  const { postJournal } = await import('./accounts.ts');
  const db = openDb(':memory:');
  ensureChart(db);
  const ads = accountByKey(db, 'advertising').id;
  const cash = accountByKey(db, 'cash').id;
  postJournal(db, { date: '2025-06-15', narration: 'Ads', lines: [{ account_id: ads, debit: 1000000, credit: 0 }, { account_id: cash, debit: 0, credit: 1000000 }] }, 'test');
  postJournal(db, { date: '2026-06-15', narration: 'Ads', lines: [{ account_id: ads, debit: 1500000, credit: 0 }, { account_id: cash, debit: 0, credit: 1500000 }] }, 'test');
  setBudgets(db, [{ account_id: ads, month: '2026-06', amount: 1200000 }], 'test');
  const row = budgetVsActual(db, '2026-06-01').find((r) => r.account_id === ads)!;
  assert.deepEqual([row.budget[2], row.actual[2]], [1200000, 1500000]);
  budgetFromLastYear(db, '2026-06-01', 10, 'test');
  assert.equal(budgetVsActual(db, '2026-06-01').find((r) => r.account_id === ads)!.budget[2], 1100000);
});

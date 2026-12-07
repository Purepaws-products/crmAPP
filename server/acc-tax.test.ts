// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, postJournal, trialBalance } from './accounts.ts';
import { addPayment, createDoc, saveParty } from './acc-docs.ts';
import { bookCompositionTax, gstr4, tdsSummary } from './acc-tax.ts';

test('composition GST prep, booking, inward supplies and TDS', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  const id = (k: string) => accountByKey(db, k).id;
  const blank = { gstin: null, pan: null, phone: null, email: null, state_code: null, tds_section: null, notes: null };
  postJournal(db, { date: '2026-05-10', narration: 'Online sales', lines: [{ account_id: id('gateway_clearing'), debit: 50000000, credit: 0 }, { account_id: id('sales_online'), debit: 0, credit: 50000000 }] }, 'test');
  const t = '2026-05-01T00:00:00Z';
  db.prepare(`INSERT INTO orders (channel, number, customer_name, state, stage, payment_status, total, placed_at, created_at, updated_at) VALUES ('website', 'X1', 'Out of state', 'TN', 'delivered', 'paid', 900, '2026-05-02T05:00:00Z', '${t}', '${t}')`).run();

  const local = saveParty(db, { ...blank, kind: 'vendor', name: 'Kochi Meats', gstin: '32ABCDE1234F1Z5' }, 'test');
  const tn = saveParty(db, { ...blank, kind: 'vendor', name: 'Chennai Pouches', gstin: '33ABCDE1234F1Z5' }, 'test');
  const ca = saveParty(db, { ...blank, kind: 'vendor', name: 'CA Firm', pan: 'ABCDE1234F', tds_section: '194J' }, 'test');
  createDoc(db, { kind: 'bill', number: 'K1', party_id: local.id, date: '2026-05-05', lines: [{ description: 'Beef', hsn: '0202', qty: 1, rate: 1000000, gst_rate: 0, account_id: id('purchases_raw') }] }, 'test');
  createDoc(db, { kind: 'bill', number: 'C1', party_id: tn.id, date: '2026-05-06', lines: [{ description: 'Pouches', hsn: '39232990', qty: 1000, rate: 500, gst_rate: 18, account_id: id('purchases_packaging') }] }, 'test');
  const fee = createDoc(db, { kind: 'bill', number: 'CA/1', party_id: ca.id, date: '2026-06-01', lines: [{ description: 'Audit fee', qty: 1, rate: 5000000, account_id: id('misc_expense') }] }, 'test');
  addPayment(db, fee.id, { date: '2026-06-10', amount: 5000000, tds: 500000, tds_section: '194J', account_id: id('cash') }, 'test');

  const g = gstr4(db, '2026-06-01');
  assert.equal(g.quarters[0].turnover, 50000000);
  assert.equal(g.quarters[0].total, 500000); // 1% of 5 lakh
  assert.equal(g.quarters[0].out_of_state.count, 1);
  assert.ok(g.warnings.some((w) => w.includes('outside Kerala')));
  const chennai = g.inward_registered.find((s) => s.name === 'Chennai Pouches')!;
  assert.deepEqual([chennai.inter_state, chennai.igst, chennai.taxable], [true, 90000, 500000]);
  assert.equal(g.hsn_inward.length, 2 + 1);

  bookCompositionTax(db, '2026-04-01', 'test');
  assert.throws(() => bookCompositionTax(db, '2026-04-01', 'test'), /Already booked/);
  assert.equal(trialBalance(db, null).find((r) => r.account_id === id('gst_payable'))?.balance, -500000);

  const tds = tdsSummary(db, '2026-06-01');
  assert.deepEqual([tds.deducted[0].section, tds.deducted[0].tds, tds.deducted[0].due], ['194J', 500000, '2026-07-07']);
  assert.equal(tds.payable_balance, 500000);
  assert.equal(tds.deductees[0].pan, 'ABCDE1234F');
});

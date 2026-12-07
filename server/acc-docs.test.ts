// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, trialBalance } from './accounts.ts';
import { addPayment, ageing, createDoc, saveParty, voidDoc } from './acc-docs.ts';

test('invoices and bills post to the ledger; payments with TDS; ageing; void', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  const id = (k: string) => accountByKey(db, k).id;
  const bal = (k: string) => trialBalance(db, null).find((r) => r.account_id === id(k))?.balance ?? 0;
  const blank = { gstin: null, pan: null, phone: null, email: null, state_code: null, tds_section: null, notes: null };
  const buyer = saveParty(db, { ...blank, kind: 'customer', name: 'Wholesale Buyer Pvt Ltd', gstin: '32AAACW1234B1Z5' }, 'test');
  assert.equal(buyer.state_code, '32');
  const vendor = saveParty(db, { ...blank, kind: 'vendor', name: 'ABC Spices' }, 'test');

  const inv = createDoc(db, { kind: 'invoice', party_id: buyer.id, date: '2026-10-01', lines: [
    { description: 'Beef jerky 100g', hsn: '16025000', qty: 100, rate: 25000, account_id: id('sales_b2b') },
  ] }, 'test');
  assert.equal(inv.number, 'BOS/26-27/0001');
  assert.equal(inv.total, 2500000);
  assert.equal(inv.tax_total, 0); // bill of supply

  const bill = createDoc(db, { kind: 'bill', number: 'AS/552', party_id: vendor.id, date: '2026-10-03', lines: [
    { description: 'Chilli powder', hsn: '09042110', qty: 10, rate: 30000, gst_rate: 5, account_id: id('purchases_raw') },
  ] }, 'test');
  assert.equal(bill.total, 315000); // GST is part of the cost
  assert.equal(bal('purchases_raw'), 315000);

  addPayment(db, inv.id, { date: '2026-10-20', amount: 1000000, tds: 10000, tds_section: '194Q', account_id: id('cash') }, 'test');
  assert.equal(bal('tds_receivable'), 10000);
  assert.equal(bal('receivable'), 1500000);

  const age = ageing(db, 'invoice', '2026-11-20'); // due 16 Oct → 35 days overdue
  assert.deepEqual(age[0].buckets, [0, 0, 1500000, 0, 0]);

  voidDoc(db, inv.id, 'test');
  assert.equal(bal('receivable'), 0);
  assert.equal(bal('sales_b2b'), 0);
  assert.equal(trialBalance(db, null).reduce((s, r) => s + r.balance, 0), 0);
  assert.throws(() => createDoc(db, { kind: 'bill', number: 'AS/552', party_id: vendor.id, date: '2026-10-05', lines: [{ description: 'x', qty: 1, rate: 100, account_id: id('purchases_raw') }] }, 'test'), /already exists/);
});

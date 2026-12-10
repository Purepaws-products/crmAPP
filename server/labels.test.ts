import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { openDb } from './db.ts';
import { insertOrder } from './orders.ts';
import { orderLabels } from './labels.ts';
import { labelPhone, labelsPdf, wrap } from '../shared/label-pdf.ts';

// All names, numbers and addresses are made up.
const asset = (p: string) => new Uint8Array(fs.readFileSync(new URL(p, import.meta.url)));
const assets = {
  regular: asset('../node_modules/@fontsource/barlow/files/barlow-latin-500-normal.woff'),
  bold: asset('../node_modules/@fontsource/barlow/files/barlow-latin-700-normal.woff'),
};

function setup() {
  const db = openDb(':memory:');
  const add = (number: string, over: object = {}) =>
    insertOrder(db, {
      channel: 'website', number, lead_id: null, customer_name: 'Asha Test', phone_raw: '98470 12345', email: null,
      address_1: '12 Rose Street', address_2: 'Near the park', city: 'Kochi', state: 'KL', postcode: '682001', stage: 'new',
      payment_status: 'paid', payment_method: null, total: 600, currency: 'INR', history_only: false, notes: null,
      placed_at: '2026-12-09T20:00:00Z', items: [{ item_id: null, sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 2, unit_price: 300, line_total: 600 }],
      ...over,
    });
  return { db, add };
}

describe('shipping labels', () => {
  test('label details: full state name, items, and the order asked for', () => {
    const { db, add } = setup();
    const a = add('4801');
    const b = add('4802', { state: 'OR', items: [{ item_id: null, sku: '', name: 'Gift card', quantity: 1, unit_price: 0, line_total: 0 }] });
    const l = orderLabels(db, [b, a, b, 9999]);
    assert.deepEqual(l.map((x) => x.number), ['4802', '4801']);
    assert.equal(l[0].state, 'Odisha');
    assert.equal(l[1].state, 'Kerala');
    assert.equal(l[0].items[0].sku, 'Gift card'); // no SKU on record
    assert.deepEqual({ ...l[1].items[0] }, { sku: 'OGB', quantity: 2 });
  });

  test('one 150 × 100 mm page per order, even with a very long address', async () => {
    const { db, add } = setup();
    const ids = [add('4801'), add('4802', { address_1: 'Flat 12B, Tower 4, Very Long Residency Name, '.repeat(7), payment_status: 'cod' })];
    const pdf = await PDFDocument.load(await labelsPdf(orderLabels(db, ids), assets));
    assert.equal(pdf.getPageCount(), 2);
    const { width, height } = pdf.getPage(0).getSize();
    assert.equal(Math.round((width / 72) * 25.4), 150);
    assert.equal(Math.round((height / 72) * 25.4), 100);
  });

  test('wrapping never loses text', () => {
    const m = (s: string) => s.length;
    assert.deepEqual(wrap('one two three', 7, m), ['one two', 'three']);
    assert.equal(wrap('abcdefghijklmnop', 5, m).join(''), 'abcdefghijklmnop');
    assert.equal(labelPhone('+919847012345'), '+91 98470 12345');
  });
});

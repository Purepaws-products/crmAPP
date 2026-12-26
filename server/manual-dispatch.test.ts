import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { getOrder } from './orders.ts';
import { applyAwbs, awbSegments, markManualDispatch, matchAwbs } from './manual-dispatch.ts';

// All names, phones, pincodes and AWBs below are made up.
const NOW = new Date('2026-12-25T06:00:00Z');
let wooId = 7000;
function sell(db: Db, who: { first: string; last: string; phone: string; pin: string; city: string }, over: Partial<WooOrderFull> = {}) {
  const id = wooId++;
  importWooOrders(db, [{
    id, number: String(id), status: 'processing', currency: 'INR', total: '600', date_created_gmt: '2026-12-24T10:00:00', payment_method: 'razorpay', transaction_id: `p${id}`,
    billing: { first_name: who.first, last_name: who.last, email: `s${id}@example.com`, phone: who.phone, city: who.city, postcode: who.pin },
    shipping: { first_name: who.first, last_name: who.last, address_1: '1 Sample Road', city: who.city, postcode: who.pin, state: 'KL' },
    meta_data: [], line_items: [{ sku: 'FHB', name: 'Flaming Hot', quantity: 1, price: 600, total: '600' }], ...over,
  } as WooOrderFull], NOW);
  return (db.prepare('SELECT id FROM orders WHERE external_id = ?').get(id) as { id: number }).id;
}
function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const anu = sell(db, { first: 'Anu', last: 'Varghese', phone: '98470 11111', pin: '682030', city: 'Kochi' });
  const ravi = sell(db, { first: 'Ravi', last: 'Kumar', phone: '99000 22222', pin: '560038', city: 'Bengaluru' });
  const meera = sell(db, { first: 'Meera', last: 'Nair', phone: '97440 33333', pin: '695001', city: 'Thiruvananthapuram' });
  return { db, anu, ravi, meera };
}

describe('manual dispatch', () => {
  test('ships the order with no AWB and marks it; orders still awaiting payment are skipped', () => {
    const { db, anu } = setup();
    const unpaid = sell(db, { first: 'Joby', last: 'Paul', phone: '98950 44444', pin: '686001', city: 'Kottayam' }, { status: 'on-hold', payment_method: 'bacs', transaction_id: '' });
    const out = markManualDispatch(db, [anu, unpaid]);
    assert.equal(out.shipped.length, 1);
    assert.equal(out.skipped.length, 1);
    const o = getOrder(db, anu)!;
    assert.equal(o.stage, 'shipped');
    assert.equal(o.awb, null);
    assert.equal(o.manual_dispatch, true);
    assert.equal(getOrder(db, unpaid)!.stage, 'new');
  });

  test('one receipt: its AWB goes to the order whose pincode, phone and name are on it', () => {
    const { db, anu, ravi } = setup();
    markManualDispatch(db, [anu, ravi]);
    const receipt = 'DTDC EXPRESS LIMITED\nConsignment No. D12345678\nTo: ANU VARGHESE\n1 Sample Road, Kochi 682 030\nPh 9847011111\nWeight 0.5 kg';
    const out = matchAwbs(db, [receipt], NOW);
    assert.deepEqual(out.saved.map((s) => [s.order_id, s.awb, s.courier]), [[anu, 'D12345678', 'DTDC']]);
    assert.ok(out.saved[0].why.includes('pincode') && out.saved[0].why.includes('phone'));
    const o = getOrder(db, anu)!;
    assert.equal(o.awb, 'D12345678');
    assert.equal(o.courier_name, 'DTDC');
    // The same receipt again changes nothing.
    const again = matchAwbs(db, [receipt], NOW);
    assert.deepEqual(again.already, ['D12345678']);
    assert.equal(again.saved.length, 0);
  });

  test('a booking list: each row goes to its own order; a row with only a city waits to be picked', () => {
    const { db, anu, ravi, meera } = setup();
    markManualDispatch(db, [anu, ravi, meera]);
    const list = [
      'DTDC booking list 24-12-2026',
      'AWB Consignee Pincode',
      'D20000001 RAVI KUMAR 560038',
      'D20000002 MEERA NAIR 695001 9744033333',
      'D20000003 KOCHI',
    ].join('\n');
    assert.equal(awbSegments(list).length, 3);
    const out = matchAwbs(db, [list], NOW);
    assert.deepEqual(out.saved.map((s) => [s.order_id, s.awb]).sort(), [[meera, 'D20000002'], [ravi, 'D20000001']].sort());
    assert.equal(out.check.length, 1);
    assert.equal(out.check[0].awb, 'D20000003');
    assert.equal(out.check[0].options[0]?.order_id, anu, 'its city is offered first');
    assert.equal(getOrder(db, anu)!.awb, null, 'not saved without a pick');
    applyAwbs(db, [{ order_id: anu, awb: 'D20000003', courier: 'DTDC' }]);
    assert.equal(getOrder(db, anu)!.awb, 'D20000003');
    assert.throws(() => applyAwbs(db, [{ order_id: ravi, awb: 'D20000003', courier: null }]), /already/);
  });

  test('two orders to the same pincode with no other sign are not guessed', () => {
    const { db } = setup();
    const a = sell(db, { first: 'Sam', last: 'Joseph', phone: '98471 55555', pin: '682030', city: 'Kochi' });
    const b = sell(db, { first: 'Tom', last: 'Mathew', phone: '98472 66666', pin: '682030', city: 'Kochi' });
    markManualDispatch(db, [a, b]);
    const out = matchAwbs(db, ['DTDC\nAWB D30000001\nKochi 682030'], NOW);
    assert.equal(out.saved.length, 0);
    assert.equal(out.check.length, 1);
  });
});

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { adjustStock, ensureCatalogue, getItemBySku } from './inventory.ts';
import { createOfflineOrder, setException, shipOrder } from './orders.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { importCharges, parseCharges, setOrderCourierCost } from './courier-charges.ts';
import { profitReport } from './profit.ts';

// All names, phones and numbers below are made up.
const NOW = new Date('2026-12-03T06:00:00Z');

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const id = getItemBySku(db, 'OGB')!.id;
  adjustStock(db, id, { change: 20, reason: 'opening', note: null, lot_code: 'OGB001', expires_at: '2027-05-01', unit_cost: 80 });
  return db;
}

let next = 500;
const woo = (over: Partial<WooOrderFull> = {}): WooOrderFull => ({
  id: next++,
  number: String(next),
  status: 'processing',
  total: '600',
  date_created_gmt: '2026-12-02T05:00:00',
  date_paid_gmt: '2026-12-02T05:01:00',
  billing: { first_name: 'Test', last_name: 'Buyer', email: 'buyer@example.com', phone: '9000000001' },
  line_items: [{ sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 2, total: '600', price: 300 }],
  ...over,
});
const ship = (db: Db) => {
  const o = db.prepare("SELECT id FROM orders WHERE stage = 'new' ORDER BY id DESC").get() as { id: number };
  shipOrder(db, o.id, { source: 'woocommerce', courier: 'other', courier_name: 'DTDC', awb: `D${10000000 + o.id}`, at: NOW.toISOString() });
  return o.id;
};
const report = (db: Db) => profitReport(db, '2026-12-01', '2026-12-31');

describe('Profit per order', () => {
  test('uses the cost of the lots shipped, not later average costs', () => {
    const db = setup();
    importWooOrders(db, [woo()], NOW);
    ship(db);
    db.prepare('UPDATE items SET unit_cost = 500').run();
    const [row] = report(db).rows;
    assert.equal(row.product, 160);
    assert.equal(row.product_basis, 'actual');
    assert.equal(row.gross, 440);
  });

  test('a courier bill replaces the estimate, and a typed charge beats the bill', () => {
    const db = setup();
    importWooOrders(db, [woo()], NOW);
    const id = ship(db);
    assert.equal(report(db).rows[0].courier_actual, false);
    const res = importCharges(db, `AWB Code,Order Value,Total Charges\nD${10000000 + id},600,"1,0${'0'}"\nD99999999,600,45`, true);
    assert.deepEqual([res.count, res.matched], [2, 1]);
    assert.equal(report(db).rows[0].courier, 100);
    setOrderCourierCost(db, id, 72);
    assert.equal(report(db).rows[0].courier, 72);
    assert.equal(report(db).rows[0].courier_actual, true);
  });

  test('bill rows: forward and return charges add up; headerless lines work', () => {
    assert.deepEqual(parseCharges('D12345678, 40\nD12345678 35\nnot a row').rows, [{ awb: 'D12345678', amount: 75 }]);
    assert.deepEqual(parseCharges('Consignment No\tWeight Charge\tFreight\nD1234567X\t500\t62').rows, [{ awb: 'D1234567X', amount: 62 }]);
  });

  test('a parcel that came back earns nothing but still costs; a partial refund comes off', () => {
    const db = setup();
    importWooOrders(db, [woo()], NOW);
    const back = ship(db);
    setException(db, back, 'rto', null, 'app');
    const kept = woo({ refunds: [{ total: '-150.00' }] });
    importWooOrders(db, [kept], NOW);
    ship(db);
    const r = report(db);
    const rto = r.rows.find((x) => x.id === back)!;
    assert.equal(rto.outcome, 'rto');
    assert.equal(rto.revenue, 0);
    assert.ok(rto.profit < -160);
    assert.equal(r.rows.find((x) => x.id !== back)!.revenue, 450);
    assert.deepEqual([r.totals.orders, r.totals.returned, r.totals.refunded], [1, 1, 150]);
  });

  test('cash on delivery counts only once delivered', () => {
    const db = setup();
    createOfflineOrder(db, { channel: 'direct', customer_name: 'Test Buyer', phone: '9000000002', email: null, address_1: null, address_2: null, city: null, state: null, postcode: null, payment_status: 'cod', notes: null, lead_id: null, items: [{ item_id: getItemBySku(db, 'OGB')!.id, quantity: 1, unit_price: 300 }] });
    db.prepare("UPDATE orders SET placed_at = '2026-12-02T05:00:00Z'").run();
    assert.equal(report(db).rows.length, 0);
    db.prepare("UPDATE orders SET stage = 'delivered', delivered_at = '2026-12-04T05:00:00Z'").run();
    assert.equal(report(db).rows.length, 1);
  });
});

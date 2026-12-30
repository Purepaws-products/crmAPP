import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { adjustStock, ensureCatalogue, getItemBySku, onHand } from './inventory.ts';
import {
  autoDeliver,
  confirmPayment,
  createOfflineOrder,
  getOrder,
  listOrders,
  setException,
  shipOrder,
  webhookToken,
} from './orders.ts';
import { importWooOrders, processWooOutbox, recheckPayments, wooPayment, wooWriteState, type WooOrderFull, type WooWriter } from './order-sync.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';

// All names, phones and numbers below are made up.
const NOW = new Date('2026-12-03T06:00:00Z');
const id = (db: Db, sku: string) => getItemBySku(db, sku)!.id;

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const stock = (sku: string, n: number, lot: string, exp: string | null = null) =>
    adjustStock(db, id(db, sku), { change: n, reason: 'opening', note: null, lot_code: lot, expires_at: exp, unit_cost: 50 });
  stock('OGB', 3, 'OGB001', '2027-03-01');
  stock('OGB', 10, 'OGB002', '2027-05-01');
  stock('FHB', 10, 'FHB001', '2027-04-01');
  stock('SBB', 10, 'SBB001', '2027-04-01');
  stock('COURIER-S', 50, 'CS1');
  stock('COURIER-M', 50, 'CM1');
  stock('SHIP-LABEL', 100, 'SL1');
  return db;
}

let nextWooId = 1000;
const woo = (over: Partial<WooOrderFull> = {}): WooOrderFull => ({
  id: nextWooId++,
  number: String(nextWooId),
  status: 'processing',
  currency: 'INR',
  total: '600',
  date_created_gmt: '2026-12-02T10:00:00',
  payment_method: 'razorpay',
  payment_method_title: 'Razorpay',
  billing: { first_name: 'Asha', last_name: 'Test', email: 'asha@example.com', phone: '98470 12345', city: 'Kochi', address_1: '1 Test Road', postcode: '682001' },
  shipping: {},
  line_items: [{ sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 2, price: 300, total: '600' }],
  meta_data: [],
  ...over,
});

const orderOf = (db: Db, wooId: number) =>
  getOrder(db, (db.prepare("SELECT id FROM orders WHERE external_id = ?").get(wooId) as { id: number }).id)!;

describe('phones', () => {
  test('normalises Indian mobiles to +91 and rejects the rest', () => {
    assert.equal(normalizeIndianPhone('98470 12345'), '+919847012345');
    assert.equal(normalizeIndianPhone('+91 98470-12345'), '+919847012345');
    assert.equal(normalizeIndianPhone('098470 12345'), '+919847012345');
    assert.equal(normalizeIndianPhone('919847012345'), '+919847012345');
    assert.equal(normalizeIndianPhone('0484 2345678'), null, 'landline');
    assert.equal(normalizeIndianPhone('12345'), null);
    assert.equal(normalizeIndianPhone(null), null);
  });
});

describe('WooCommerce import', () => {
  test('recent unshipped orders enter New; older and completed ones are history', () => {
    const db = setup();
    const recent = woo();
    const old = woo({ date_created_gmt: '2026-11-01T10:00:00' });
    const done = woo({ status: 'completed', date_created_gmt: '2026-12-01T10:00:00' });
    const onHold = woo({ status: 'on-hold', payment_method: 'wc-upi' });
    const abandoned = woo({ status: 'pending' });
    importWooOrders(db, [recent, old, done, onHold, abandoned], NOW);
    const r = orderOf(db, recent.id);
    assert.equal(r.stage, 'new');
    assert.equal(r.phone, '+919847012345');
    assert.equal(r.history_only, false);
    assert.equal(orderOf(db, old.id).stage, 'delivered');
    assert.equal(orderOf(db, old.id).history_only, true);
    assert.equal(orderOf(db, done.id).history_only, true);
    assert.equal(orderOf(db, onHold.id).payment_status, 'pending');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders WHERE external_id = ?').get(abandoned.id)!.n, 0);
    assert.equal(onHand(db, id(db, 'OGB')), 13, 'importing takes no stock');
    // History orders send nothing; the live order queues an order_confirmed message (logged, not sent).
    assert.deepEqual(r.notifications.map((n) => [n.event, n.status]), [['order_confirmed', 'logged']]);
    assert.equal(orderOf(db, old.id).notifications.length, 0);
  });

  test('tracking added in the store ships the order: pouches FEFO, combos split, packing taken', () => {
    const db = setup();
    const o = woo({ line_items: [{ sku: 'OGB', name: 'OGB', quantity: 3, price: 300, total: '900' }, { sku: 'CMBO_BEEF', name: 'Bold Beef Trio', quantity: 1, price: 850, total: '850' }] });
    importWooOrders(db, [o], NOW);
    assert.equal(orderOf(db, o.id).stage, 'new');
    const shipped = { ...o, status: 'shipped', meta_data: [{ key: '_bt_shipping_provider', value: 'nimbuspost' }, { key: '_bt_shipping_awb', value: 'AWB123000000' }] };
    importWooOrders(db, [shipped], NOW);
    const after = orderOf(db, o.id);
    assert.equal(after.stage, 'shipped');
    assert.equal(after.courier, 'nimbuspost');
    assert.equal(after.awb, 'AWB123000000');
    assert.equal(after.stock_status, 'ok');
    // 3 OGB + 1 from the combo = 4: all 3 from OGB001 (expires first) then 1 from OGB002.
    assert.equal(onHand(db, id(db, 'OGB')), 9);
    assert.deepEqual(after.batches.sort(), ['FHB001', 'OGB001', 'OGB002', 'SBB001']);
    assert.equal(onHand(db, id(db, 'COURIER-M')), 49, '6 pouches → medium cover');
    assert.equal(onHand(db, id(db, 'SHIP-LABEL')), 99);
    // A shipped status set by our own write-back doesn't do anything twice.
    importWooOrders(db, [{ ...shipped, status: 'shipped' }], NOW);
    assert.equal(onHand(db, id(db, 'OGB')), 9);
    importWooOrders(db, [{ ...shipped, status: 'completed' }], NOW);
    assert.equal(orderOf(db, o.id).stage, 'delivered');
    assert.equal(orderOf(db, o.id).delivered_by, 'woocommerce');
  });

  test('a store cancellation cancels a New order', () => {
    const db = setup();
    const o = woo();
    importWooOrders(db, [o], NOW);
    importWooOrders(db, [{ ...o, status: 'cancelled' }], NOW);
    assert.equal(orderOf(db, o.id).stage, 'cancelled');
  });
});

describe('pipeline', () => {
  test('payment-pending orders can’t be shipped from the app until confirmed', () => {
    const db = setup();
    const o = woo({ status: 'on-hold' });
    importWooOrders(db, [o], NOW);
    const ord = orderOf(db, o.id);
    assert.throws(() => shipOrder(db, ord.id, { source: 'app', courier: 'shiprocket', awb: 'X1000000' }), /Payment is still pending/);
    confirmPayment(db, ord.id, 'app');
    const s = shipOrder(db, ord.id, { source: 'app', courier: 'shiprocket', awb: 'X1000000' });
    assert.equal(s.stage, 'shipped');
    assert.deepEqual(s.notifications.map((n) => n.event), ['order_confirmed', 'order_shipped']);
    // Each change is queued for the store: processing (payment), then shipped.
    assert.deepEqual(
      (db.prepare('SELECT action FROM woo_outbox WHERE order_id = ? ORDER BY id').all(ord.id) as { action: string }[]).map((r) => r.action),
      ['processing', 'shipped'],
    );
  });

  test('short stock still ships and is flagged', () => {
    const db = setup();
    const o = woo({ line_items: [{ sku: 'GJB', name: 'Ghost Jerky', quantity: 2, price: 199, total: '398' }] });
    importWooOrders(db, [o], NOW);
    const board = listOrders(db, { now: NOW });
    assert.equal(board.orders.find((x) => x.number === o.number)!.stock_ready, false);
    const s = shipOrder(db, orderOf(db, o.id).id, { source: 'app', courier: 'other', courier_name: 'DTDC', awb: 'D1000000' });
    assert.equal(s.stock_status, 'short');
    assert.match(s.events.at(-1)!.note!, /Short 2 GJB/);
  });

  test('New orders reserve stock oldest first', () => {
    const db = setup();
    const a = woo({ date_created_gmt: '2026-12-01T10:00:00', line_items: [{ sku: 'FHB', name: 'FHB', quantity: 8, price: 300, total: '2400' }] });
    const b = woo({ date_created_gmt: '2026-12-02T10:00:00', line_items: [{ sku: 'FHB', name: 'FHB', quantity: 3, price: 300, total: '900' }] });
    importWooOrders(db, [a, b], NOW);
    const board = listOrders(db, { now: NOW });
    assert.equal(board.orders.find((x) => x.number === a.number)!.stock_ready, true);
    assert.equal(board.orders.find((x) => x.number === b.number)!.stock_ready, false);
    assert.deepEqual(board.orders.find((x) => x.number === a.number)!.batches, ['FHB001']);
  });

  test('auto-delivers 96 hours after shipping unless flagged', () => {
    const db = setup();
    const x = createOfflineOrder(db, { ...offline(db), customer_name: 'Shop A' });
    const y = createOfflineOrder(db, { ...offline(db), customer_name: 'Shop B' });
    shipOrder(db, x.id, { source: 'app', courier: 'shiprocket', awb: 'A1000000', at: '2026-12-01T06:00:00.000Z' });
    shipOrder(db, y.id, { source: 'app', courier: 'shiprocket', awb: 'A2000000', at: '2026-12-01T06:00:00.000Z' });
    setException(db, y.id, 'ndr', 'Customer not reachable', 'app');
    assert.equal(autoDeliver(db, new Date('2026-12-05T05:59:00Z')), 0, 'not yet 96 hours');
    assert.equal(autoDeliver(db, new Date('2026-12-05T06:01:00Z')), 1);
    const dx = getOrder(db, x.id)!;
    assert.equal(dx.stage, 'delivered');
    assert.equal(dx.delivered_by, 'auto');
    assert.equal(dx.delivered_at, '2026-12-05T06:00:00.000Z');
    assert.equal(getOrder(db, y.id)!.stage, 'shipped');
    assert.deepEqual(getOrder(db, y.id)!.notifications.map((n) => n.event), ['order_confirmed', 'order_shipped', 'ndr_alert']);
  });
});

const offline = (db: Db) => ({
  channel: 'whatsapp' as const,
  customer_name: 'Ravi',
  phone: '9876543210',
  email: null,
  address_1: null,
  address_2: null,
  city: 'Kochi',
  state: null,
  postcode: null,
  payment_status: 'paid' as const,
  notes: null,
  lead_id: null,
  items: [{ item_id: id(db, 'SBB'), quantity: 1, unit_price: 300 }],
});

describe('offline orders', () => {
  test('numbered per channel, with +91 phone and no message without a valid phone', () => {
    const db = setup();
    const a = createOfflineOrder(db, offline(db));
    const b = createOfflineOrder(db, offline(db));
    const c = createOfflineOrder(db, { ...offline(db), channel: 'offline_retail', payment_status: 'credit', phone: '0484 123' });
    assert.deepEqual([a.number, b.number, c.number], ['WA-0001', 'WA-0002', 'B2B-0001']);
    assert.equal(a.phone, '+919876543210');
    assert.equal(a.total, 300);
    assert.equal(c.phone, null);
    assert.deepEqual(c.notifications.map((n) => n.status), ['skipped']);
    const payload = a.notifications[0].payload as { to: string; template: { name: string } };
    assert.equal(payload.to, '919876543210');
    assert.equal(payload.template.name, 'kj_order_confirmed');
  });
});

describe('WooCommerce write-back', () => {
  test('a read-only key leaves changes waiting; a write key sends them', async () => {
    const db = setup();
    const o = woo();
    importWooOrders(db, [o], NOW);
    const ord = orderOf(db, o.id);
    shipOrder(db, ord.id, { source: 'app', courier: 'shiprocket', awb: 'S1000000', tracking_url: 'https://track.example/S1000000' });
    const denied: WooWriter = async () => ({ status: 401, body: null });
    assert.equal(await processWooOutbox(db, denied), 0);
    assert.equal(wooWriteState(db).state, 'denied');
    assert.equal(getOrder(db, ord.id)!.woo_pending, 1);
    const calls: string[] = [];
    const ok: WooWriter = async (method, path, body) => {
      calls.push(`${method} ${path} ${JSON.stringify(body)}`);
      return { status: 200, body: {} };
    };
    assert.equal(await processWooOutbox(db, ok), 1);
    assert.equal(wooWriteState(db).state, 'ok');
    assert.equal(calls.length, 2);
    assert.match(calls[0], new RegExp(`POST orders/${o.id}/notes .*AWB S1000000`));
    assert.equal(calls[1], `PUT orders/${o.id} {"status":"shipped"}`);
    assert.equal(getOrder(db, ord.id)!.woo_pending, 0);
  });
});

describe('courier webhook', () => {
  test('needs the secret token and moves orders by AWB', async () => {
    const db = setup();
    const secret = 'test-secret';
    const server = createApp(db, { auth: { secret } }).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (token: string, body: unknown) =>
      fetch(`${base}/hooks/logistics/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const o = createOfflineOrder(db, offline(db));
      shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR999000000' });
      assert.equal((await post('wrong-token', { awb: 'SR999000000', current_status: 'DELIVERED' })).status, 404);
      assert.equal(getOrder(db, o.id)!.stage, 'shipped');
      const token = webhookToken(secret);
      await post(token, { awb: 'SR999000000', current_status: 'OUT FOR DELIVERY' });
      assert.ok(getOrder(db, o.id)!.events.some((e) => e.kind === 'out_for_delivery'));
      const res = await post(token, { awb: 'SR999000000', current_status: 'DELIVERED' });
      assert.equal(res.status, 200);
      assert.equal(getOrder(db, o.id)!.stage, 'delivered');
      assert.equal(getOrder(db, o.id)!.delivered_by, 'courier');
      // Unknown AWBs are logged and answered 200 so the courier doesn't retry forever.
      const unknown = await post(token, { awb: 'NOPE', current_status: 'DELIVERED' });
      assert.deepEqual(await unknown.json(), { ok: true, matched: false, result: 'no matching order' });
    } finally {
      server.close();
    }
  });
});

describe('store payments', () => {
  const upi = (over: Partial<WooOrderFull> = {}, meta: Record<string, string> = {}) =>
    woo({
      status: 'on-hold',
      payment_method: 'wc-upi',
      payment_method_title: 'Pay with UPI QR Code',
      meta_data: Object.entries({ _upiwc_order_paid: 'yes', _transaction_upi_id: '412345678901', _upiwc_order_attachment_id: '77', ...meta }).map(([key, value]) => ({ key, value })),
      ...over,
    });
  const razorpay = (over: Partial<WooOrderFull> = {}) =>
    woo({ status: 'processing', payment_method: 'razorpay', payment_method_title: 'UPI/GPay, Cards', transaction_id: 'pay_TEST123', date_paid_gmt: '2026-12-02T10:01:00', ...over });

  test('reads each plugin the way it records a payment', () => {
    assert.deepEqual(wooPayment(upi()), { status: 'paid', ref: 'UPI · ref 412345678901 · screenshot sent' });
    assert.equal(wooPayment(upi({}, { _upiwc_order_paid: 'no', _transaction_upi_id: '', _upiwc_order_attachment_id: '' })).status, 'pending');
    assert.equal(wooPayment(upi({ status: 'cancelled' }, { _upiwc_order_paid: 'no', _transaction_upi_id: '' , _upiwc_order_attachment_id: '' })).status, 'unpaid');
    assert.equal(wooPayment(upi({ status: 'shipped' }, { _upiwc_order_paid: 'no' })).status, 'paid', 'the store moved it on');
    assert.deepEqual(wooPayment(razorpay()), { status: 'paid', ref: 'Razorpay pay_TEST123' });
    assert.equal(wooPayment(razorpay({ status: 'failed', transaction_id: '', date_paid_gmt: null })).status, 'unpaid');
    assert.equal(wooPayment(razorpay({ status: 'cancelled', transaction_id: '', date_paid_gmt: null })).status, 'unpaid');
    assert.equal(wooPayment(razorpay({ status: 'refunded' })).status, 'refunded');
    assert.equal(wooPayment(woo({ payment_method: 'cod', status: 'processing' })).status, 'cod');
  });

  test('a paid UPI order on hold enters New as paid, ready to ship, with its ref', () => {
    const db = setup();
    const o = upi();
    importWooOrders(db, [o], NOW);
    const ord = orderOf(db, o.id);
    assert.equal(ord.payment_status, 'paid');
    assert.equal(ord.payment_ref, 'UPI · ref 412345678901 · screenshot sent');
    assert.equal(shipOrder(db, ord.id, { source: 'app', courier: 'nimbuspost', awb: 'X1000000' }).stage, 'shipped');
  });

  test('an unpaid UPI order turns paid when the customer confirms; a cancelled unpaid one is not paid', () => {
    const db = setup();
    const o = upi({}, { _upiwc_order_paid: 'no', _transaction_upi_id: '', _upiwc_order_attachment_id: '' });
    importWooOrders(db, [o], NOW);
    assert.equal(orderOf(db, o.id).payment_status, 'pending');
    importWooOrders(db, [{ ...o, meta_data: upi().meta_data }], NOW);
    assert.equal(orderOf(db, o.id).payment_status, 'paid');
    assert.ok(orderOf(db, o.id).events.some((e) => e.kind === 'payment_confirmed'));

    const c = razorpay({ status: 'pending', transaction_id: '', date_paid_gmt: null });
    importWooOrders(db, [{ ...c, status: 'on-hold' }], NOW);
    importWooOrders(db, [{ ...c, status: 'cancelled' }], NOW);
    assert.equal(orderOf(db, c.id).payment_status, 'unpaid');
  });

  test('a payment confirmed in the app is not undone by the store', () => {
    const db = setup();
    const o = woo({ status: 'on-hold', payment_method: 'bacs' });
    importWooOrders(db, [o], NOW);
    confirmPayment(db, orderOf(db, o.id).id, 'app');
    importWooOrders(db, [{ ...o, status: 'cancelled' }], NOW);
    assert.equal(orderOf(db, o.id).payment_status, 'paid');
  });

  test('the one-time recheck fixes orders imported the old way', async () => {
    const db = setup();
    const hold = upi();
    const gone = razorpay({ status: 'cancelled', transaction_id: '', date_paid_gmt: null });
    importWooOrders(db, [hold, gone], NOW);
    // As the old rule left them:
    db.prepare("UPDATE orders SET payment_status = 'pending', payment_ref = NULL WHERE external_id = ?").run(hold.id);
    db.prepare("UPDATE orders SET payment_status = 'paid' WHERE external_id = ?").run(gone.id);
    const asked: string[] = [];
    const fetcher = async (path: string) => {
      asked.push(path);
      return { items: [hold, gone], totalPages: 1 };
    };
    await recheckPayments(db, fetcher, NOW);
    assert.equal(orderOf(db, hold.id).payment_status, 'paid');
    assert.equal(orderOf(db, gone.id).payment_status, 'unpaid');
    assert.equal(asked.length, 1);
    await recheckPayments(db, fetcher, NOW);
    assert.equal(asked.length, 1, 'runs once');
  });
});

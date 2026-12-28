import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { getOrder } from './orders.ts';
import { markManualDispatch } from './manual-dispatch.ts';
import { checkAwb, matchSlips, nameMatch, normaliseAwb, readSlipPhoto, s10Valid } from './awb-vision.ts';
import type { ContentCaller } from './content-ai.ts';
import type { AwbSlip } from '../shared/orders.ts';

// All names, phones, pincodes and AWBs below are made up.
const NOW = new Date('2026-12-25T06:00:00Z');
let wooId = 9000;
function sell(db: Db, who: { first: string; last: string; phone: string; pin: string; city: string }) {
  const id = wooId++;
  importWooOrders(db, [{
    id, number: String(id), status: 'processing', currency: 'INR', total: '600', date_created_gmt: '2026-12-24T10:00:00', payment_method: 'razorpay', transaction_id: `p${id}`,
    billing: { first_name: who.first, last_name: who.last, email: `s${id}@example.com`, phone: who.phone, city: who.city, postcode: who.pin },
    shipping: { first_name: who.first, last_name: who.last, address_1: '1 Sample Road', city: who.city, postcode: who.pin, state: 'KL' },
    meta_data: [], line_items: [{ sku: 'FHB', name: 'Flaming Hot', quantity: 1, price: 600, total: '600' }],
  } as WooOrderFull], NOW);
  return (db.prepare('SELECT id FROM orders WHERE external_id = ?').get(id) as { id: number }).id;
}
function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const anu = sell(db, { first: 'Anu', last: 'Varghese', phone: '98470 11111', pin: '682030', city: 'Kochi' });
  const ravi = sell(db, { first: 'Ravi', last: 'Kumar', phone: '99000 22222', pin: '560038', city: 'Bengaluru' });
  const meera = sell(db, { first: 'Meera', last: 'Nair', phone: '97440 33333', pin: '695001', city: 'Thiruvananthapuram' });
  const meera2 = sell(db, { first: 'Meera', last: 'Nair', phone: '97440 44444', pin: '695001', city: 'Thiruvananthapuram' });
  markManualDispatch(db, [anu, ravi, meera, meera2]);
  return { db, anu, ravi, meera, meera2 };
}
const slip = (over: Partial<AwbSlip>): AwbSlip => ({
  awb: 'D12345678', awb_clear: true, format_ok: true, format_note: null, courier: 'DTDC',
  name: null, phone: null, pincode: null, city: null, order_ref: null, photo: null, ...over,
});

describe('AWB checks', () => {
  test('India Post check digit catches a misread digit', () => {
    assert.equal(s10Valid('EE123456785IN'), true);
    assert.equal(s10Valid('EE123456786IN'), false);
    assert.equal(checkAwb('EE123456786IN', 'India Post').ok, false);
    assert.equal(checkAwb('D12345678', 'DTDC').ok, true);
    assert.equal(checkAwb('D1234', 'DTDC').ok, false);
    assert.equal(checkAwb('12345', null).ok, false);
    assert.equal(normaliseAwb(' d 1234-5678 '), 'D12345678');
  });

  test('names match through spelling slips, initials and word order', () => {
    assert.equal(nameMatch('ANU VARGHESE', 'Anu Varghese'), 1);
    assert.ok(nameMatch('Anu Vargese', 'Anu Varghese') >= 0.99, 'one letter off');
    assert.ok(nameMatch('Varghese Anu', 'Anu Varghese') >= 0.99, 'word order');
    assert.ok(nameMatch('A. Varghese', 'Anu Varghese') >= 0.5, 'initial');
    assert.ok(nameMatch('Mr Ravi K', 'Ravi Kumar') >= 0.5);
    assert.ok(nameMatch('Meera', 'Ravi Kumar') < 0.5);
  });
});

describe('AWBs from receipt photos', () => {
  test('a clear slip is saved to its order and the customer is messaged', () => {
    const { db, anu } = setup();
    const out = matchSlips(db, [slip({ name: 'ANU VARGESE', pincode: '682030', city: 'Kochi' })]);
    assert.deepEqual(out.saved.map((s) => [s.order_id, s.awb]), [[anu, 'D12345678']]);
    assert.match(out.saved[0].told ?? '', /turn on order updates/, 'switches off in a fresh database: said so');
    assert.equal(getOrder(db, anu)!.awb, 'D12345678');
    const wa = db.prepare("SELECT COUNT(*) n FROM notifications WHERE order_id = ? AND event = 'order_shipped'").get(anu) as { n: number };
    assert.equal(wa.n, 1, 'WhatsApp shipping message queued');
    const em = db.prepare("SELECT COUNT(*) n FROM order_emails WHERE order_id = ? AND event = 'order_shipped'").get(anu) as { n: number };
    assert.equal(em.n, 1, 'shipping email queued');
    assert.deepEqual(matchSlips(db, [slip({ name: 'Anu Varghese', pincode: '682030' })]).already, [{ awb: 'D12345678', number: getOrder(db, anu)!.number }]);
  });

  test('a pincode alone, an unclear AWB or two equal orders wait to be checked by hand', () => {
    const { db, ravi } = setup();
    const out = matchSlips(db, [
      slip({ awb: 'D11111111', pincode: '560038' }),
      slip({ awb: 'D22222222', awb_clear: false, name: 'Ravi Kumar', pincode: '560038', phone: '9900022222' }),
      slip({ awb: 'D33333333', name: 'Meera Nair', pincode: '695001' }),
    ]);
    assert.equal(out.saved.length, 0);
    const by = Object.fromEntries(out.check.map((c) => [c.slip.awb, c]));
    assert.match(by.D11111111.reason, /not enough to be sure/);
    assert.match(by.D22222222.reason, /hard to read/);
    assert.equal(by.D22222222.options[0].order_id, ravi, 'best guess offered first');
    assert.match(by.D33333333.reason, /same or a close name/);
    assert.equal(getOrder(db, ravi)!.awb, null);
  });

  test('the phone tells two people with the same name apart', () => {
    const { db, meera2 } = setup();
    const out = matchSlips(db, [slip({ awb: 'D44444444', name: 'Meera Nair', pincode: '695001', phone: '9744044444' })]);
    assert.deepEqual(out.saved.map((s) => s.order_id), [meera2]);
  });

  test('Claude\'s reading is cleaned and checked', async () => {
    const caller = (async () => ({
      slips: [
        { awb: 'd 1234 5678', awb_clear: true, courier: 'dtdc express', receiver_name: ' Anu Varghese ', receiver_phone: '+91 98470 11111', receiver_pincode: '682 030', receiver_city: 'Kochi', order_ref: '#9000' },
        { awb: 'D12345678', awb_clear: true, courier: 'DTDC', receiver_name: null, receiver_phone: null, receiver_pincode: null, receiver_city: null, order_ref: null },
        { awb: 'EE123456786IN', awb_clear: true, courier: 'India Post', receiver_name: 'Ravi', receiver_phone: null, receiver_pincode: null, receiver_city: null, order_ref: null },
      ],
    })) as unknown as ContentCaller;
    const slips = await readSlipPhoto(caller, Buffer.from('x'));
    assert.equal(slips.length, 2, 'the repeated AWB is dropped');
    assert.deepEqual([slips[0].awb, slips[0].courier, slips[0].phone, slips[0].pincode, slips[0].name], ['D12345678', 'DTDC', '9847011111', '682030', 'Anu Varghese']);
    assert.equal(slips[1].format_ok, false);
  });
});

describe('AWB photo routes', () => {
  test('a photo is read, matched and saved; without Claude the server says so', async () => {
    const { createApp } = await import('./app.ts');
    const { db, ravi } = setup();
    const caller = (async () => ({
      slips: [{ awb: 'D87654321', awb_clear: true, courier: 'DTDC', receiver_name: 'Ravi Kumar', receiver_phone: '9900022222', receiver_pincode: '560038', receiver_city: 'Bengaluru', order_ref: null }],
    })) as unknown as ContentCaller;
    const server = createApp(db, { metaEnv: {}, contentCaller: caller }).listen(0);
    const off = createApp(openDb(':memory:'), { metaEnv: {}, contentCaller: null }).listen(0);
    try {
      const url = (s: typeof server) => `http://127.0.0.1:${(s.address() as { port: number }).port}/api/orders/awbs`;
      assert.deepEqual(await (await fetch(`${url(server)}/reader`)).json(), { ready: true });
      const read = (await (await fetch(`${url(server)}/photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([0xff, 0xd8, 0xff, 0xe0]) })).json()) as { slips: AwbSlip[] };
      assert.equal(read.slips[0].awb, 'D87654321');
      assert.ok(read.slips[0].photo, 'the photo is held to attach');
      const res = await fetch(`${url(server)}/match-slips`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slips: read.slips }) });
      const out = (await res.json()) as { saved: { order_id: number }[] };
      assert.deepEqual(out.saved.map((s) => s.order_id), [ravi]);
      assert.equal((await fetch(`${url(off)}/photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([1]) })).status, 400);
    } finally {
      server.close();
      off.close();
    }
  });
});

describe('AWBs from a booking list (names only)', () => {
  test('full names save, a paid order still in New moves to Shipped, the courier is filled in', () => {
    const db = openDb(':memory:');
    ensureCatalogue(db);
    const gagan = sell(db, { first: 'Gagan', last: 'Guptha', phone: '98200 10101', pin: '400022', city: 'Mumbai' });
    const karan = sell(db, { first: 'Karan', last: 'Rao', phone: '98200 20202', pin: '400025', city: 'Mumbai' });
    const denver = sell(db, { first: 'Denver', last: 'Misquitta', phone: '98200 30303', pin: '400056', city: 'Mumbai' });
    markManualDispatch(db, [karan]);
    const row = (awb: string, name: string, city: string) => slip({ awb, courier: null, name, city });
    const out = matchSlips(db, [row('R1003925403', 'GAGAN GUPTA', 'SION EAST'), row('R1003925404', 'KARAN RAO', 'PRABHADEVI'), row('R1003925407', 'DENVER MISWUITTA', 'VILE PARLE WEST')], { courier: 'DTDC' });
    const saved = Object.fromEntries(out.saved.map((s) => [s.awb, s.order_id]));
    assert.equal(saved.R1003925403, gagan, 'one letter off in a long surname still counts as the full name');
    assert.equal(saved.R1003925404, karan);
    assert.equal(saved.R1003925407, denver);
    const g = getOrder(db, gagan)!;
    assert.equal(g.stage, 'shipped', 'moved from New to Shipped');
    assert.equal(g.awb, 'R1003925403');
    assert.equal(g.courier_name, 'DTDC');
    const wa = db.prepare("SELECT COUNT(*) n FROM notifications WHERE event = 'order_shipped'").get() as { n: number };
    assert.equal(wa.n, 3, 'each customer gets the shipping message');
  });

  test('a name alone that two open orders share waits for a pick', () => {
    const db = openDb(':memory:');
    ensureCatalogue(db);
    const a = sell(db, { first: 'Anu', last: 'Sebastian', phone: '98470 10101', pin: '682001', city: 'Kochi' });
    sell(db, { first: 'Anu', last: 'Sebastian', phone: '98470 20202', pin: '686001', city: 'Kottayam' });
    const out = matchSlips(db, [slip({ awb: 'R1003925375', courier: null, name: 'Anu Sebastian' })], { courier: 'DTDC' });
    assert.equal(out.saved.length, 0);
    assert.match(out.check[0].reason, /same or a close name/);
    assert.ok(out.check[0].options.some((o) => o.order_id === a && o.unshipped));
  });
});

import { bulkOrders } from './order-bulk.ts';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb, setSetting, type Db } from './db.ts';
import { createApp } from './app.ts';
import { adjustStock, ensureCatalogue, getItemBySku } from './inventory.ts';
import { applyCourierUpdate, autoDeliver, createOfflineOrder, deliverOrder, getOrder, moveOrder, outForDelivery, setException, shipOrder, updateTracking, webhookToken } from './orders.ts';
import { wooStage } from './order-sync.ts';
import { validAwb } from '../shared/orders.ts';
import { runShippingSync, readDate, type ShippingProvider, type Shipment } from './shipping-sync.ts';
import { renderOrderEmail, sendOrderEmails, setOrderEmails } from './order-email.ts';
import { trackingPageUrl, trackingReplyText } from './tracking.ts';
import { handleWebhook, setAutomation } from './whatsapp.ts';
import { awbCandidates, guessCourier, safeLink } from '../shared/shipping.ts';

// All names, phones, emails and AWBs below are made up.
process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
process.env.PUBLIC_URL = 'https://crm.example.com';

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  for (const sku of ['SBB', 'COURIER-S', 'SHIP-LABEL'])
    adjustStock(db, getItemBySku(db, sku)!.id, { change: 50, reason: 'opening', note: null, lot_code: `${sku}1`, expires_at: null, unit_cost: 10 });
  return db;
}

let phoneN = 0;
const newOrder = (db: Db, over: { email?: string | null; phone?: string } = {}) =>
  createOfflineOrder(db, {
    channel: 'whatsapp',
    customer_name: 'Meera Test',
    phone: over.phone ?? `98470${String(10000 + phoneN++).slice(-5)}`,
    email: over.email === undefined ? 'meera@example.com' : over.email,
    address_1: '12 Test Lane',
    address_2: null,
    city: 'Kochi',
    state: null,
    postcode: '682001',
    payment_status: 'paid',
    notes: null,
    lead_id: null,
    items: [{ item_id: getItemBySku(db, 'SBB')!.id, quantity: 2, unit_price: 300 }],
  });

const waEvents = (db: Db, orderId: number) => getOrder(db, orderId)!.notifications.map((n) => n.event);
const emailEvents = (db: Db, orderId: number) => getOrder(db, orderId)!.emails.map((e) => `${e.event}:${e.status}`);

describe('reading the AWB from a slip', () => {
  test('finds the tracking number and the courier, skipping phones, PIN codes and dates', () => {
    const text = [
      'DTDC Express Ltd',
      'Booking date 20261203   Ph: 9847012345',
      'Consignment No.',
      'D1234 5678 9',
      'To: Kochi 682001',
      'Ref 4471',
    ].join('\n');
    const found = awbCandidates(text);
    assert.equal(found[0], 'D123456789');
    assert.ok(!found.includes('9847012345'));
    assert.ok(!found.includes('20261203'));
    assert.equal(guessCourier(text)?.name, 'DTDC');
    assert.deepEqual(awbCandidates('nothing here 1234'), []);
    // As read from a photo: label and number apart, with a reference number elsewhere.
    const ocr = 'DTDC Express Limited\nBooking: 03/12/2026\nConsignment No.\n\nD5512 3487 9\n\nInvoice 4471002233\nPh: 98470 12345\n';
    assert.equal(awbCandidates(ocr)[0], 'D551234879');
  });

  test('reads India-time dates from the aggregators', () => {
    assert.equal(readDate('2026-12-03 14:20:05'), '2026-12-03T08:50:05.000Z');
    assert.equal(readDate('3 Dec 2026, 05:02 PM'), '2026-12-03T11:32:00.000Z');
    assert.equal(readDate('14 Nov 2026, 12:46 AM'), '2026-11-13T19:16:00.000Z');
    assert.equal(readDate('not a date'), null);
  });
});

describe('shipping details to the customer', () => {
  test('wait for the AWB, then go out once by WhatsApp and email', () => {
    const db = setup();
    setOrderEmails(db, true);
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'DTDC' });
    assert.ok(!waEvents(db, o.id).includes('order_shipped'), 'no AWB yet: nothing sent');
    assert.deepEqual(getOrder(db, o.id)!.emails, []);

    updateTracking(db, o.id, { awb: 'D123456789' }, 'app');
    assert.equal(waEvents(db, o.id).filter((e) => e === 'order_shipped').length, 1);
    // Email is "logged" here because Resend isn't configured in tests; it shows what would go out.
    assert.deepEqual(emailEvents(db, o.id), ['order_shipped:logged']);
    const wa = getOrder(db, o.id)!.notifications.find((n) => n.event === 'order_shipped')!;
    const params = (wa.payload as any).template.components[0].parameters.map((p: any) => p.text);
    assert.deepEqual(params.slice(2, 4), ['DTDC', 'D123456789']);
    assert.match(params[4], /^https:\/\/crm\.example\.com\/t\/[\w-]{12}$/, 'our tracking page when there is no courier link');

    updateTracking(db, o.id, { tracking_url: 'https://track.example.com/D123456789' }, 'app');
    assert.equal(waEvents(db, o.id).filter((e) => e === 'order_shipped').length, 1, 'only once');
  });

  test('no email address: skipped, and the WhatsApp still goes', () => {
    const db = setup();
    const o = newOrder(db, { email: null });
    shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR1000000' });
    assert.deepEqual(emailEvents(db, o.id), ['order_shipped:skipped']);
    assert.ok(waEvents(db, o.id).includes('order_shipped'));
  });

  test('the email carries the courier, AWB, tracking button and slip photo', async () => {
    const db = setup();
    setOrderEmails(db, true);
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'Trackon', awb: 'TK5550001' });
    db.prepare("UPDATE order_emails SET status = 'queued'").run();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kj-awb-'));
    fs.mkdirSync(path.join(dir, 'awb'));
    fs.writeFileSync(path.join(dir, 'awb', 'slip.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]));
    db.prepare("UPDATE orders SET tracking_photo = 'slip.jpg' WHERE id = ?").run(o.id);
    const sent: any[] = [];
    const r = await sendOrderEmails(db, { from: 'x@example.com', brand: 'Kochin Jerky Co.', pauseMs: 0 } as any, async (m) => {
      sent.push(m);
      return { id: 'em_1' };
    }, dir);
    assert.equal(r.sent, 1);
    assert.equal(sent[0].to, 'meera@example.com');
    assert.match(sent[0].subject, /on its way/);
    assert.match(sent[0].html, /TK5550001/);
    assert.match(sent[0].html, /Track your order/);
    assert.equal(sent[0].attachments.length, 1);
    assert.deepEqual(emailEvents(db, o.id), ['order_shipped:sent']);
    const { html } = renderOrderEmail(db, { ...getOrder(db, o.id)!, tracking_photo: null } as any, 'ndr_alert');
    assert.match(html, /couldn&#39;t deliver|couldn't deliver/);
  });
});

function fakeProvider(key: 'shiprocket' | 'nimbuspost', recent: Shipment[] | null, tracks: Record<string, Partial<Shipment>> = {}) {
  const tracked: string[] = [];
  const p: ShippingProvider = {
    key,
    recent: recent ? async () => recent : null,
    async track(awb) {
      tracked.push(awb);
      const t = tracks[awb];
      return t ? { awb, order_ref: null, phone: null, courier_name: null, status: null, status_at: null, tracking_url: null, ...t } : null;
    },
  };
  return { p, tracked };
}

const shipment = (over: Partial<Shipment>): Shipment => ({
  awb: null,
  order_ref: null,
  phone: null,
  courier_name: 'Delhivery Surface',
  status: 'PICKED UP',
  status_at: null,
  tracking_url: null,
  ...over,
});

describe('Shiprocket / Nimbuspost sync', () => {
  test('ships New orders from their AWB, matched by order number or a unique phone', async () => {
    const db = setup();
    const a = newOrder(db);
    const b = newOrder(db, { phone: '9000000001' });
    const c = newOrder(db, { phone: '9000000002' });
    newOrder(db, { phone: '9000000002' }); // same number twice: not guessed
    const { p } = fakeProvider('shiprocket', [
      shipment({ awb: 'SRA1000000', order_ref: `#${a.number}` }),
      shipment({ awb: 'SRB1000000', phone: '+91 90000 00001' }),
      shipment({ awb: 'SRC1000000', phone: '9000000002' }),
      shipment({ awb: 'NOPE', order_ref: '99999' }),
    ]);
    const r = await runShippingSync(db, [p]);
    assert.equal(r.unmatched, 2);
    const oa = getOrder(db, a.id)!;
    assert.equal(oa.stage, 'shipped');
    assert.equal(oa.courier, 'shiprocket');
    assert.equal(oa.courier_name, 'Delhivery Surface');
    assert.equal(oa.awb, 'SRA1000000');
    assert.equal(oa.carrier_status, 'PICKED UP');
    assert.ok(waEvents(db, a.id).includes('order_shipped'));
    assert.equal(getOrder(db, b.id)!.awb, 'SRB1000000');
    assert.equal(getOrder(db, c.id)!.stage, 'new');
  });

  test('keeps tracking shipped orders until delivered, without overwriting typed details', async () => {
    const db = setup();
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'nimbuspost', courier_name: 'Blue Dart', awb: 'NP77000000' });
    const { p, tracked } = fakeProvider('nimbuspost', null, {
      NP77000000: { status: 'Out For Delivery', courier_name: 'Xpressbees', tracking_url: 'https://track.example.com/NP77000000' },
    });
    await runShippingSync(db, [p]);
    let d = getOrder(db, o.id)!;
    assert.deepEqual(tracked, ['NP77000000']);
    assert.equal(d.courier_name, 'Blue Dart', 'typed by the team: kept');
    assert.equal(d.tracking_url, 'https://track.example.com/NP77000000', 'missing: filled in');
    assert.ok(d.events.some((e) => e.kind === 'out_for_delivery'));
    assert.ok(waEvents(db, o.id).includes('out_for_delivery'));

    await runShippingSync(db, [p]);
    assert.equal(tracked.length, 1, 'checked again only after a few hours');

    db.prepare('UPDATE orders SET carrier_checked_at = NULL').run();
    const later = fakeProvider('nimbuspost', null, { NP77000000: { status: 'Delivered' } });
    await runShippingSync(db, [later.p]);
    d = getOrder(db, o.id)!;
    assert.equal(d.stage, 'delivered');
    assert.equal(d.delivered_by, 'courier');
  });

  test('an order first heard of as delivered gets no "on its way" message', async () => {
    const db = setup();
    const o = newOrder(db);
    const { p } = fakeProvider('shiprocket', [shipment({ awb: 'SRD1000000', order_ref: o.number, status: 'DELIVERED' })]);
    await runShippingSync(db, [p]);
    assert.equal(getOrder(db, o.id)!.stage, 'delivered');
    assert.ok(!waEvents(db, o.id).includes('order_shipped'));
    assert.ok(waEvents(db, o.id).includes('order_delivered'));
  });

  test('orders the courier is still reporting on wait for the courier, not the 96-hour rule', () => {
    const db = setup();
    const x = newOrder(db);
    const y = newOrder(db);
    shipOrder(db, x.id, { source: 'app', courier: 'shiprocket', awb: 'X1000000', at: '2026-12-01T06:00:00.000Z' });
    shipOrder(db, y.id, { source: 'app', courier: 'shiprocket', awb: 'Y1000000', at: '2026-12-01T06:00:00.000Z' });
    db.prepare("UPDATE orders SET carrier_status = 'IN TRANSIT', carrier_status_at = '2026-12-04T20:00:00.000Z' WHERE id = ?").run(y.id);
    assert.equal(autoDeliver(db, new Date('2026-12-05T07:00:00Z')), 1);
    assert.equal(getOrder(db, x.id)!.stage, 'delivered');
    assert.equal(getOrder(db, y.id)!.stage, 'shipped');
  });
});

describe('packing, and nothing about the parcel without an AWB', () => {
  const after = new Date('2026-12-20T00:00:00Z');

  test('Packing tells the customer once; a booking stays in Packing until the parcel is collected', () => {
    const db = setup();
    setOrderEmails(db, true);
    const o = newOrder(db);
    moveOrder(db, o.id, 'packing', 'app');
    assert.deepEqual(waEvents(db, o.id), ['order_confirmed', 'order_packing']);
    assert.deepEqual(emailEvents(db, o.id), ['order_packing:logged']);

    for (const status of ['AWB ASSIGNED', 'PICKUP SCHEDULED', 'OUT FOR PICKUP', 'Manifest generated']) applyCourierUpdate(db, o.id, { awb: 'D123456789', status });
    let d = getOrder(db, o.id)!;
    assert.deepEqual([d.stage, d.awb], ['packing', 'D123456789']);
    assert.ok(!waEvents(db, o.id).includes('order_shipped'));
    assert.equal(d.tracking_page, null);
    assert.doesNotMatch(trackingReplyText(db, d.phone!)!, /Shipped|D123456789/);

    applyCourierUpdate(db, o.id, { status: 'IN TRANSIT' });
    d = getOrder(db, o.id)!;
    assert.equal(d.stage, 'shipped');
    assert.deepEqual(waEvents(db, o.id), ['order_confirmed', 'order_packing', 'order_shipped']);
  });

  test('shipped without an AWB: no parcel messages and never delivered by itself', () => {
    const db = setup();
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'DTDC', at: '2026-12-01T06:00:00.000Z' });
    assert.equal(autoDeliver(db, after), 0);
    setException(db, o.id, 'ndr', null, 'app');
    outForDelivery(db, o.id, 'courier');
    deliverOrder(db, o.id, 'app');
    assert.deepEqual(waEvents(db, o.id), ['order_confirmed']);
    assert.deepEqual(getOrder(db, o.id)!.emails, []);
  });

  test('the 96-hour rule moves the board but does not claim the parcel arrived', () => {
    const db = setup();
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR12345678', at: '2026-12-01T06:00:00.000Z' });
    assert.equal(autoDeliver(db, after), 1);
    assert.equal(getOrder(db, o.id)!.stage, 'delivered');
    assert.ok(!waEvents(db, o.id).includes('order_delivered'));
  });

  test('"Out for delivery" and "Undelivered" are not deliveries, and junk is not an AWB', () => {
    const t = { courier: null, courier_name: null, awb: 'D123456789', tracking_url: null };
    for (const status of ['Out for delivery', 'Undelivered', 'Delivery scheduled'])
      assert.notEqual(wooStage({ status: 'processing' } as never, { ...t, status }), 'delivered', status);
    for (const bad of ['', 'NA', 'PENDING', 'packed', '00000000', '12345', '9847012345']) assert.equal(validAwb(bad, '+919847012345'), false, bad);
    for (const good of ['D123456789', 'EK123456789IN', '1234 5678 9012']) assert.equal(validAwb(good), true, good);
    const db = setup();
    const o = newOrder(db);
    assert.throws(() => shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'na' }), /doesn't look like an AWB/);
  });

  test('a shipped order goes back to Packing with its stock returned and its AWB kept', () => {
    const db = setup();
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR12345678' });
    const d = moveOrder(db, o.id, 'packing', 'app');
    assert.deepEqual([d.stage, d.awb, d.shipped_at, d.allocations.length], ['packing', 'SR12345678', null, 0]);
  });
});

describe('courier webhook and tracking page', () => {
  test('a webhook with an order number ships it; the tracking page shows progress without personal details', async () => {
    const db = setup();
    const secret = 'test-secret';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kj-up-'));
    const server = createApp(db, { auth: { secret }, uploadsDir: dir, shipping: [] }).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const o = newOrder(db);
      const res = await fetch(`${base}/hooks/logistics/${webhookToken(secret)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ awb: 'SRW1000000', order_id: o.number, sr_order_id: 1, courier_name: 'Ekart', current_status: 'PICKED UP' }),
      });
      assert.deepEqual(await res.json(), { ok: true, matched: true, result: 'shipped' });
      const d = getOrder(db, o.id)!;
      assert.equal(d.courier, 'shiprocket');
      assert.ok(d.tracking_page);
      const page = await fetch(base + new URL(d.tracking_page!).pathname);
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /SRW1000000/);
      assert.match(html, /Ekart/);
      assert.match(html, /On its way/);
      assert.ok(!html.includes('Test Lane') && !html.includes('98470') && !html.includes('meera@'), 'no address, phone or email');
      assert.equal((await fetch(`${base}/t/not-a-real-code`)).status, 404);
      assert.equal((await fetch(`${base}/t/${'x'.repeat(12)}/slip`)).status, 404);
    } finally {
      server.close();
    }
  });
});

describe('WhatsApp tracking replies', () => {
  const inbound = (from: string, text: string) => ({
    entry: [{ changes: [{ field: 'messages', value: { messages: [{ from, id: crypto.randomUUID(), timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }],
  });
  const replies = (db: Db) =>
    (db.prepare("SELECT status, payload FROM notifications WHERE event = 'tracking_reply'").all() as { status: string; payload: string }[]).map((r) => ({
      status: r.status,
      body: JSON.parse(r.payload).text.body as string,
    }));

  test('answers "where is my order" with the status, AWB and link, at most every 6 hours', () => {
    const db = setup();
    setSetting(db, 'wa_auto_menu_bot', '0'); // the old reply; the chat menu answers this when it is on
    const o = newOrder(db, { phone: '9847055555' });
    shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'DTDC', awb: 'D99887766' });

    handleWebhook(db, inbound('919847055555', 'Hi, where is my order?'));
    assert.equal(replies(db).length, 0, 'switch is off');

    setAutomation(db, 'tracking_reply', true);
    handleWebhook(db, inbound('919847055555', 'Thanks!'));
    assert.equal(replies(db).length, 0, 'not a tracking question');
    handleWebhook(db, inbound('919847055555', 'Parcel ippo evide aanu?'));
    const [r] = replies(db);
    assert.equal(r.status, 'queued');
    assert.match(r.body, /Shipped on/);
    assert.match(r.body, /Courier: DTDC/);
    assert.match(r.body, /Tracking number: D99887766/);
    assert.match(r.body, /Track it: https:\/\/crm\.example\.com\/t\//);

    handleWebhook(db, inbound('919847055555', 'tracking please'));
    assert.equal(replies(db).length, 1, 'once per 6 hours');
    handleWebhook(db, inbound('919999999999', 'where is my order'));
    assert.equal(replies(db).length, 1, 'no recent order: left for the team');
  });

  test('a New order says it is being packed', () => {
    const db = setup();
    newOrder(db, { phone: '9847066666' });
    assert.match(trackingReplyText(db, '+919847066666')!, /Received\. We'll send the tracking details/);
  });
});

describe('settings', () => {
  test('base64: values are decoded', async () => {
    const { envValue } = await import('./shipping-sync.ts');
    process.env.KJ_TEST_SECRET = `base64:${Buffer.from('a#b$c&d').toString('base64')}`;
    assert.equal(envValue('KJ_TEST_SECRET'), 'a#b$c&d');
    process.env.KJ_TEST_SECRET = 'plain';
    assert.equal(envValue('KJ_TEST_SECRET'), 'plain');
    delete process.env.KJ_TEST_SECRET;
  });
});

describe('tracking from the store (Shipment Tracker plugin)', async () => {
  const { importWooOrders } = await import('./order-sync.ts');
  let wooId = 5000;
  const wooOrder = (status: string, tracking: Record<string, unknown> | null, over: Record<string, unknown> = {}) => ({
    id: wooId,
    number: String(wooId),
    status,
    currency: 'INR',
    total: '600',
    date_created_gmt: new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 19),
    date_modified_gmt: new Date().toISOString().slice(0, 19),
    payment_method: 'razorpay',
    payment_method_title: 'Razorpay',
    billing: { first_name: 'Asha', last_name: 'Test', email: 'asha@example.com', phone: '98470 77777', city: 'Kochi' },
    shipping: {},
    line_items: [{ sku: 'SBB', name: 'Sweet BBQ Beef Jerky', quantity: 1, price: 600, total: '600' }],
    meta_data: [
      { key: '_bt_shipping_provider', value: 'nimbuspost' },
      ...(tracking ? [{ key: '_bt_shipment_tracking', value: { shipping_provider: 'nimbuspost', awb: null, current_status: 'new', courier_name: null, tracking_url: null, ...tracking } }] : []),
    ],
    ...over,
  });

  test('AWB, courier and status from the plugin ship, announce and deliver the order', () => {
    const db = setup();
    const id = wooId++;
    const at = (o: any) => ({ ...o, id, number: String(id) });
    importWooOrders(db, [at(wooOrder('processing', null))] as any);
    const orderId = (db.prepare('SELECT id FROM orders WHERE external_id = ?').get(id) as { id: number }).id;
    assert.equal(getOrder(db, orderId)!.stage, 'new');

    // Shipped in the store by hand: no AWB yet, so the customer isn't told.
    importWooOrders(db, [at(wooOrder('shipped', null))] as any);
    assert.equal(getOrder(db, orderId)!.stage, 'shipped');
    assert.ok(!waEvents(db, orderId).includes('order_shipped'));

    // The plugin gets the AWB from Nimbuspost.
    importWooOrders(db, [at(wooOrder('shipped', { awb: '361234567890', courier_name: 'Amazon Shipping Surface 1kg', current_status: 'in-transit' }))] as any);
    let d = getOrder(db, orderId)!;
    assert.equal(d.awb, '361234567890');
    assert.equal(d.courier, 'nimbuspost');
    assert.equal(d.courier_name, 'Amazon Shipping Surface 1kg');
    assert.equal(d.carrier_status, 'in-transit');
    assert.equal(waEvents(db, orderId).filter((e) => e === 'order_shipped').length, 1);
    const woo = db.prepare('SELECT COUNT(*) AS n FROM woo_outbox WHERE order_id = ?').get(orderId) as { n: number };
    assert.equal(woo.n, 0, 'nothing written back: the store already has it');

    importWooOrders(db, [at(wooOrder('shipped', { awb: '361234567890', courier_name: 'Amazon Shipping Surface 1kg', current_status: 'out-for-delivery' }))] as any);
    assert.ok(waEvents(db, orderId).includes('out_for_delivery'));
    importWooOrders(db, [at(wooOrder('shipped', { awb: '361234567890', current_status: 'delivered' }))] as any);
    d = getOrder(db, orderId)!;
    assert.equal(d.stage, 'delivered');
    assert.equal(d.delivered_by, 'woocommerce');
  });

  test('a failed delivery reported by the plugin flags NDR', () => {
    const db = setup();
    const id = wooId++;
    importWooOrders(db, [{ ...wooOrder('processing', null), id, number: String(id) }] as any);
    importWooOrders(db, [{ ...wooOrder('shipped', { awb: 'NP1000000000', current_status: 'ndr' }), id, number: String(id) }] as any);
    const orderId = (db.prepare('SELECT id FROM orders WHERE external_id = ?').get(id) as { id: number }).id;
    const d = getOrder(db, orderId)!;
    assert.equal(d.stage, 'shipped');
    assert.equal(d.exception, 'ndr');
  });
});

describe('courier webhook log', () => {
  test('keeps header names and field names, never cookies or values', async () => {
    const db = setup();
    const secret = 'test-secret';
    const server = createApp(db, { auth: { secret }, shipping: [] }).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const o = newOrder(db);
      await fetch(`${base}/hooks/logistics/${webhookToken(secret)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-np-signature': 'abc123', cookie: 'session=zzz' },
        body: JSON.stringify({ awb_number: 'NPW1000000', order_number: o.number, status: 'in transit', customer: { phone: '9847012345' } }),
      });
      const { recentWebhooks } = await import('./orders.ts');
      const [w] = recentWebhooks(db);
      assert.equal(w.matched, true);
      assert.ok(w.header_names.includes('x-np-signature'));
      assert.ok(!w.header_names.includes('cookie'));
      assert.deepEqual(w.fields, ['awb_number', 'order_number', 'status', 'customer', 'customer.phone']);
      assert.ok(!JSON.stringify(w).includes('9847012345'));
      assert.equal(getOrder(db, o.id)!.courier, 'nimbuspost');
      assert.equal(getOrder(db, o.id)!.awb, 'NPW1000000');
    } finally {
      server.close();
    }
  });
});

describe('Nimbuspost signature', () => {
  test('recognises an HMAC-SHA256 of the raw body, in hex or base64', async () => {
    const { nimbusSignature } = await import('./order-routes.ts');
    const raw = Buffer.from('{"awb_number":"1"}');
    const mac = crypto.createHmac('sha256', 's3cret').update(raw).digest();
    assert.equal(nimbusSignature(raw, mac.toString('hex'), 's3cret'), 'valid (hex)');
    assert.equal(nimbusSignature(raw, `sha256=${mac.toString('base64')}`, 's3cret'), 'valid (base64)');
    assert.match(nimbusSignature(raw, 'deadbeef', 's3cret'), /^no match/);
    assert.equal(nimbusSignature(raw, undefined, 's3cret'), 'none');
  });
});

describe('unsafe tracking links', () => {
  test('only plain web links are kept', () => {
    assert.equal(safeLink('https://track.example.com/a?b=1'), 'https://track.example.com/a?b=1');
    assert.equal(safeLink('http://x.example.com'), 'http://x.example.com');
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,hi', ' javascript:alert(1)', 'https://x.example.com/"onmouseover="x', 'ftp://x', '', null])
      assert.equal(safeLink(bad), null, String(bad));
  });

  test('a javascript: link from a courier never reaches the order or the tracking page', async () => {
    const db = setup();
    const o = newOrder(db);
    shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'DTDC', awb: 'D123000000', tracking_url: 'javascript:alert(document.cookie)' });
    assert.equal(getOrder(db, o.id)!.tracking_url, null);
    updateTracking(db, o.id, { tracking_url: 'javascript:alert(1)' }, 'app');
    assert.equal(getOrder(db, o.id)!.tracking_url, null);
    db.prepare('UPDATE orders SET tracking_url = ? WHERE id = ?').run('javascript:alert(1)', o.id); // e.g. stored before this fix
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kj-t-'));
    const app = createApp(db, { uploadsDir: dir });
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    try {
      const url = trackingPageUrl(db, o.id)!.replace('https://crm.example.com', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const res = await fetch(url);
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.ok(!html.includes('javascript:'), 'no javascript: link on the page');
      assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('one action on several selected orders', () => {
  test('each follows the single-order rules; the rest are listed with the reason', () => {
    const db = setup();
    const a = newOrder(db);
    const b = newOrder(db);
    db.prepare("UPDATE orders SET payment_status = 'pending' WHERE id = ?").run(b.id);

    let r = bulkOrders(db, [a.id, b.id, a.id], 'packing');
    assert.deepEqual(r.done, [a.id]);
    assert.match(r.skipped[0].reason, /Payment is still pending/);

    r = bulkOrders(db, [a.id, b.id], 'delivered');
    assert.deepEqual(r.skipped.map((s) => s.reason), ['Not shipped yet', 'Not shipped yet']);

    assert.deepEqual(bulkOrders(db, [a.id], 'packed').done, [a.id]);
    assert.deepEqual(bulkOrders(db, [a.id], 'shipped').done, [a.id]);
    assert.equal(getOrder(db, a.id)!.stage, 'shipped');
    assert.ok(!waEvents(db, a.id).includes('order_shipped'), 'nothing about the parcel without an AWB');
    assert.equal(bulkOrders(db, [a.id], 'shipped').skipped[0].reason, 'Already Shipped');

    assert.deepEqual(bulkOrders(db, [a.id, b.id], 'cancelled').done, [a.id, b.id]);
  });
});

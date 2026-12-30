import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { adjustStock, ensureCatalogue, getItemBySku, onHand } from './inventory.ts';
import { autoDeliver, createOfflineOrder, deliverOrder, getOrder, moveOrder, shipOrder } from './orders.ts';
import { httpZohoSource, runZohoSync, ZOHO_SOURCE, zohoKey, type ZohoConfig, type ZohoInvoice, type ZohoSource } from './zoho.ts';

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
  stock('COURIER-S', 50, 'CS1');
  stock('SHIP-LABEL', 100, 'SL1');
  return db;
}

const offline = (db: Db) =>
  createOfflineOrder(db, {
    channel: 'whatsapp',
    customer_name: 'Test Buyer',
    phone: '9876543210',
    email: null,
    address_1: null,
    address_2: null,
    city: 'Kochi',
    state: null,
    postcode: null,
    payment_status: 'paid',
    notes: null,
    lead_id: null,
    items: [{ item_id: id(db, 'OGB'), quantity: 2, unit_price: 300 }],
  });

describe('moving orders between stages', () => {
  test('back to New returns the stock to its lots; shipping again takes it afresh', () => {
    const db = setup();
    const o = offline(db);
    assert.throws(() => moveOrder(db, o.id, 'shipped', 'app'), /Ship the order first/);
    shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR1000000' });
    assert.equal(onHand(db, id(db, 'OGB')), 11);
    assert.equal(onHand(db, id(db, 'COURIER-S')), 49);

    const back = moveOrder(db, o.id, 'new', 'app');
    assert.equal(back.stage, 'new');
    assert.equal(back.awb, null);
    assert.equal(back.shipped_at, null);
    assert.equal(back.allocations.length, 0);
    assert.equal(onHand(db, id(db, 'OGB')), 13, 'pouches back');
    assert.equal(onHand(db, id(db, 'COURIER-S')), 50, 'packing back');
    assert.ok(back.events.some((e) => e.kind === 'moved_back'));

    const again = shipOrder(db, o.id, { source: 'app', courier: 'other', courier_name: 'DTDC', awb: 'D1000000' });
    assert.equal(onHand(db, id(db, 'OGB')), 11);
    assert.deepEqual(again.batches, ['OGB001']);
    assert.equal(again.allocations.filter((a) => a.sku === 'OGB').reduce((s, a) => s + a.quantity, 0), 2);
  });

  test('Delivered back to Shipped switches off automatic delivery; Delivered to New returns stock', () => {
    const db = setup();
    const o = offline(db);
    shipOrder(db, o.id, { source: 'app', courier: 'shiprocket', awb: 'SR2000000', at: '2026-11-20T06:00:00Z' });
    deliverOrder(db, o.id, 'app');
    const s = moveOrder(db, o.id, 'shipped', 'app');
    assert.equal(s.stage, 'shipped');
    assert.equal(s.auto_deliver_off, true);
    autoDeliver(db, NOW);
    assert.equal(getOrder(db, o.id)!.stage, 'shipped', 'not re-delivered automatically');
    assert.equal(moveOrder(db, o.id, 'delivered', 'app').stage, 'delivered');

    moveOrder(db, o.id, 'new', 'app');
    assert.equal(getOrder(db, o.id)!.stage, 'new');
    assert.equal(onHand(db, id(db, 'OGB')), 13);
  });

  test('HTTP: move endpoint refuses New → Shipped without the ship form', async () => {
    const db = setup();
    const server = createApp(db, { auth: { secret: 's' }, zoho: null }).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/orders`;
    try {
      const o = offline(db);
      const res = await fetch(`${base}/${o.id}/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stage":"shipped"}' });
      assert.equal(res.status, 409);
      shipOrder(db, o.id, { source: 'app', courier: 'shiprocket' });
      const ok = await fetch(`${base}/${o.id}/move`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"stage":"delivered"}' });
      assert.equal(((await ok.json()) as { stage: string }).stage, 'delivered');
    } finally {
      server.close();
    }
  });
});

// ---------- Zoho Books ----------

let nextInv = 1;
const inv = (over: Partial<ZohoInvoice> = {}): ZohoInvoice => {
  const n = nextInv++;
  return {
    invoice_id: `${4635617000000100000n + BigInt(n)}`,
    invoice_number: `INV-${String(n).padStart(5, '0')}`,
    reference_number: `PO-${n}`,
    status: 'sent',
    date: '2026-12-01',
    created_time: '2026-12-01T11:00:00+0530',
    last_modified_time: '2026-12-01T11:00:00+0530',
    customer_id: 'C1',
    customer_name: 'Sample Store',
    total: 2400,
    currency_code: 'INR',
    line_items: [{ sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 10, rate: 240, item_total: 2400 }],
    shipping_address: { address: '1 Test Market', city: 'Thrissur', state: 'Kerala', zip: '680001' },
    ...over,
  };
};

function fakeZoho(invoices: ZohoInvoice[]) {
  const calls = { list: 0, invoice: 0, contact: 0 };
  const src: ZohoSource = {
    async listChanged(since) {
      calls.list++;
      const t = (s: string) => new Date(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')).getTime();
      // The list API has no line items or address.
      return invoices
        .filter((i) => !since || t(i.last_modified_time) >= new Date(since).getTime())
        .map(({ line_items: _l, shipping_address: _s, ...summary }) => summary);
    },
    async invoice(invoiceId) {
      calls.invoice++;
      return invoices.find((i) => i.invoice_id === invoiceId)!;
    },
    async contact() {
      calls.contact++;
      return { mobile: '+91 98470 55555', email: 'store@example.com' };
    },
  };
  return { src, calls };
}

const zohoOrder = (db: Db, invoiceId: string) => {
  const r = db.prepare('SELECT id FROM orders WHERE external_source = ? AND external_id = ?').get(ZOHO_SOURCE, zohoKey(invoiceId)) as { id: number } | undefined;
  return r ? getOrder(db, r.id) : null;
};

describe('Zoho Books invoices', () => {
  test('first sync: recent invoices enter New in full, older ones are history, drafts skipped', async () => {
    const db = setup();
    const recent = inv();
    const nameOnly = inv({ line_items: [{ name: 'original smoked beef jerky', quantity: 1, rate: 300, item_total: 300 }], total: 300 });
    const old = inv({ status: 'paid', date: '2026-09-10', created_time: '2026-09-10T10:00:00+0530', last_modified_time: '2026-09-12T10:00:00+0530' });
    const oldVoid = inv({ status: 'void', date: '2026-08-01', created_time: '2026-08-01T10:00:00+0530', last_modified_time: '2026-08-02T10:00:00+0530' });
    const draft = inv({ status: 'draft' });
    const { src, calls } = fakeZoho([recent, nameOnly, old, oldVoid, draft]);

    const r = await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(r.error, null);
    assert.equal(r.created, 4);

    const a = zohoOrder(db, recent.invoice_id)!;
    assert.equal(a.stage, 'new');
    assert.equal(a.channel, 'offline_retail');
    assert.equal(a.number, recent.invoice_number);
    assert.equal(a.external_ref, 'PO-1');
    assert.equal(a.payment_status, 'credit');
    assert.equal(a.phone, '+919847055555', 'phone from the Zoho contact, as +91');
    assert.equal(a.city, 'Thrissur');
    assert.equal(a.items[0].item_id, id(db, 'OGB'));
    assert.deepEqual(a.notifications.map((n) => n.event), ['order_confirmed']);
    assert.equal(zohoOrder(db, nameOnly.invoice_id)!.items[0].item_id, id(db, 'OGB'), 'matched by product name');

    const h = zohoOrder(db, old.invoice_id)!;
    assert.equal(h.history_only, true);
    assert.equal(h.stage, 'delivered');
    assert.equal(h.payment_status, 'paid');
    assert.equal(h.notifications.length, 0);
    assert.equal(zohoOrder(db, oldVoid.invoice_id)!.stage, 'cancelled');
    assert.equal(zohoOrder(db, draft.invoice_id), null);
    assert.equal(calls.invoice, 2, 'history read from the list only');
    assert.equal(calls.contact, 1, 'contact fetched once per customer');
    assert.equal(onHand(db, id(db, 'OGB')), 13, 'no stock taken until shipped');
  });

  test('re-sync never duplicates; payment and voids in Zoho update the order', async () => {
    const db = setup();
    const a = inv();
    const list = [a];
    const { src } = fakeZoho(list);
    await runZohoSync(db, src, { statuses: null }, NOW);
    const again = await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(again.created, 0);
    assert.equal(again.updated, 0);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n, 1);

    list[0] = { ...a, status: 'paid', last_modified_time: '2026-12-03T12:00:00+0530' };
    const paid = await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(paid.updated, 1);
    assert.equal(zohoOrder(db, a.invoice_id)!.payment_status, 'paid');

    list[0] = { ...a, line_items: [{ sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 12, rate: 240, item_total: 2880 }], total: 2880, last_modified_time: '2026-12-03T12:30:00+0530' };
    await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(zohoOrder(db, a.invoice_id)!.items[0].quantity, 12, 'New orders follow edits in Zoho');

    list[0] = { ...a, status: 'void', last_modified_time: '2026-12-03T13:00:00+0530' };
    await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(zohoOrder(db, a.invoice_id)!.stage, 'cancelled');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n, 1);
  });

  test('invoices that copy a website order (reference = store order number) are skipped', async () => {
    const db = setup();
    db.prepare(
      `INSERT INTO orders (channel, external_source, external_id, number, customer_name, stage, payment_status, total, placed_at, created_at, updated_at)
       VALUES ('website', 'woocommerce', 5001, '5001', 'Web Buyer', 'delivered', 'paid', 600, '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00Z')`,
    ).run();
    const copy = inv({ reference_number: '5001' });
    const own = inv({ reference_number: '7002' });
    const { src } = fakeZoho([copy, own]);
    const r = await runZohoSync(db, src, { statuses: null }, NOW);
    assert.equal(r.created, 1);
    assert.equal(zohoOrder(db, copy.invoice_id), null);
    assert.ok(zohoOrder(db, own.invoice_id));
  });

  test('status filter keeps other invoices out of the pipeline', async () => {
    const db = setup();
    const sent = inv({ date: '2026-12-04', created_time: '2026-12-04T10:00:00+0530', last_modified_time: '2026-12-04T10:00:00+0530' });
    const { src } = fakeZoho([sent]);
    await runZohoSync(db, src, { statuses: ['paid'] }, NOW);
    assert.equal(zohoOrder(db, sent.invoice_id), null);
  });

  test('HTTP client: India data centre, token refreshed after a 401', async () => {
    const cfg: ZohoConfig = { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt-test', orgId: '999', dc: 'in', statuses: null };
    const seen: string[] = [];
    let tokenCalls = 0;
    let invoiceCalls = 0;
    const f = async (url: string, init?: RequestInit) => {
      seen.push(url.split('?')[0]);
      if (url.startsWith('https://accounts.zoho.in/oauth/v2/token')) {
        tokenCalls++;
        return Response.json({ access_token: `tok${tokenCalls}`, expires_in: 3600 });
      }
      invoiceCalls++;
      const auth = new Headers(init?.headers).get('authorization');
      if (auth !== 'Zoho-oauthtoken tok2') return Response.json({ code: 57, message: 'expired' }, { status: 401 });
      assert.ok(url.includes('organization_id=999'));
      return Response.json({ code: 0, invoices: [inv()], page_context: { has_more_page: false } });
    };
    const list = await httpZohoSource(cfg, f).listChanged(null);
    assert.equal(list.length, 1);
    assert.equal(tokenCalls, 2);
    assert.equal(invoiceCalls, 2);
    assert.ok(seen.includes('https://www.zohoapis.in/books/v3/invoices'));
  });

  test('HTTP: sync button runs the sync and settings show the result', async () => {
    const db = setup();
    const cfg: ZohoConfig = { clientId: 'cid', clientSecret: 'cs', refreshToken: 'rt', orgId: '1', dc: 'in', statuses: null };
    const { src } = fakeZoho([inv()]);
    const server = createApp(db, { auth: { secret: 's' }, requirePasswordForSync: false, zoho: { cfg, missing: [] }, zohoSource: src }).listen(0);
    const off = createApp(openDb(':memory:'), { auth: { secret: 's' }, zoho: null }).listen(0);
    await Promise.all([new Promise((r) => server.once('listening', r)), new Promise((r) => off.once('listening', r))]);
    const url = (s: typeof server, p: string) => `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/orders${p}`;
    try {
      const r = await fetch(url(server, '/zoho-sync'), { method: 'POST' });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as { created: number }).created, 1);
      const settings = (await (await fetch(url(server, '/settings'))).json()) as { zoho: { connected: boolean; last: { created: number } } };
      assert.equal(settings.zoho.connected, true);
      assert.equal(settings.zoho.last.created, 1);
      const board = (await (await fetch(url(server, '/'))).json()) as { orders: { external_source: string }[] };
      assert.equal(board.orders[0].external_source, ZOHO_SOURCE);
      assert.equal((await fetch(url(off, '/zoho-sync'), { method: 'POST' })).status, 400, 'not connected');
    } finally {
      server.close();
      off.close();
    }
  });
});

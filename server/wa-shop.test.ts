import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { getOrderRow, insertOrder } from './orders.ts';
import { getThread, handleWebhook } from './whatsapp.ts';
import {
  deliveryCharge,
  expireCarts,
  handleShopWebhook,
  methodRules,
  pollPayments,
  refreshShipping,
  rememberStoreIds,
  saveShopSettings,
  stateCode,
  syncCatalog,
  type ShopApi,
} from './wa-shop.ts';
import type { Fetcher } from './woocommerce.ts';

// All names, numbers and addresses are made up.
process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-07T06:00:00Z');
const PHONE = '919847012345';

// The shapes WooCommerce returns for zones, locations and Flexible Shipping methods.
const flex = (rules: [string, string, string][]) => ({
  method_id: 'flexible_shipping_single',
  enabled: true,
  settings: { method_rules: { value: rules.map(([min, max, cost]) => ({ conditions: [{ condition_id: 'value', min, max }], cost_per_order: cost })) } },
});
const WOO: Record<string, unknown[]> = {
  'shipping/zones': [
    { id: 0, name: 'Everywhere else' },
    { id: 13, name: 'kerala' },
    { id: 8, name: 'Local A' },
  ],
  'shipping/zones/0/locations': [],
  'shipping/zones/0/methods': [],
  'shipping/zones/13/locations': [{ code: 'IN:KL', type: 'state' }],
  'shipping/zones/13/methods': [flex([['0', '500', '70'], ['501', '1000', '130'], ['1001', '2499', '150'], ['2500', '', '0']])],
  'shipping/zones/8/locations': [{ code: 'IN:TN', type: 'state' }, { code: 'IN:KA', type: 'state' }],
  'shipping/zones/8/methods': [flex([['0', '500', '90'], ['501', '2999', '150'], ['3000', '', '0']])],
};
const wooFetcher: Fetcher = async (path) => ({ items: WOO[path] ?? [], totalPages: 1 });

function fakeApi(payments: Record<string, any> = {}) {
  const batches: any[][] = [];
  const api: ShopApi = {
    async catalogBatch(_id, requests) {
      batches.push(requests);
      return [];
    },
    async showShop() {},
    async lookupPayment(_config, ref) {
      return { payments: payments[ref] ? [payments[ref]] : [] };
    },
  };
  return { api, batches };
}

async function shop(): Promise<Db> {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  await refreshShipping(db, wooFetcher, NOW);
  saveShopSettings(db, { catalog_id: '123456789', pay_config: 'kj-razorpay', on: true });
  return db;
}

const hook = (messages: any[] = [], statuses: any[] = []) => ({
  object: 'whatsapp_business_account',
  entry: [{ changes: [{ field: 'messages', value: { contacts: [{ wa_id: PHONE, profile: { name: 'Asha' } }], messages, statuses } }] }],
});
let mid = 1;
const cartMsg = (items: [string, number][], text?: string) => ({
  from: PHONE,
  id: `wamid.cart${mid++}`,
  timestamp: String(NOW.getTime() / 1000),
  type: 'order',
  order: { catalog_id: '123456789', text, product_items: items.map(([sku, quantity]) => ({ product_retailer_id: sku, quantity, item_price: 1, currency: 'INR' })) },
});
const addressMsg = (values: Record<string, string>) => ({
  from: PHONE,
  id: `wamid.addr${mid++}`,
  timestamp: String(NOW.getTime() / 1000),
  type: 'interactive',
  interactive: { type: 'nfm_reply', nfm_reply: { name: 'address_message', body: 'Asha Test\n682001, Kochi', response_json: JSON.stringify({ values }) } },
});
const KOCHI = { name: 'Asha Test', phone_number: '+919847012345', in_pin_code: '682001', address: '12 Rose Street', landmark_area: 'Near the park', city: 'Kochi', state: 'Kerala' };
const paid = (ref: string, value: number) => ({
  id: 'wamid.pay',
  type: 'payment',
  status: 'captured',
  payment: {
    reference_id: ref,
    amount: { value, offset: 100 },
    currency: 'INR',
    transaction: { id: 'order_T1', pg_transaction_id: 'pay_T1', type: 'razorpay', status: 'success', method: { type: 'upi' } },
  },
});

const sent = (db: Db, event: string) =>
  (db.prepare('SELECT payload FROM notifications WHERE event = ? ORDER BY id').all(event) as { payload: string }[]).map((r) => JSON.parse(r.payload));
const cart = (db: Db) => db.prepare('SELECT * FROM wa_carts ORDER BY id DESC LIMIT 1').get() as any;

/** Inbox first, then the shop: the same order as the real webhook. */
function deliver(db: Db, body: any) {
  handleWebhook(db, body);
  return handleShopWebhook(db, body, NOW);
}

describe('WhatsApp shop: delivery charges', () => {
  test('uses the website rules for the state and cart value', async () => {
    const db = openDb(':memory:');
    const { zones } = await refreshShipping(db, wooFetcher, NOW);
    assert.equal(deliveryCharge(zones, 'KL', 300), 70);
    assert.equal(deliveryCharge(zones, 'KL', 600), 130);
    assert.equal(deliveryCharge(zones, 'KL', 2600), 0);
    assert.equal(deliveryCharge(zones, 'TN', 400), 90);
    assert.equal(deliveryCharge(zones, 'SK', 400), null, 'the catch-all zone has no method: the store does not ship there');
  });

  test('flat rate and free shipping methods', () => {
    assert.deepEqual(methodRules({ method_id: 'flat_rate', enabled: true, settings: { cost: { value: '60' } } }), [{ min: 0, max: null, cost: 60 }]);
    assert.deepEqual(methodRules({ method_id: 'free_shipping', enabled: true, settings: { min_amount: { value: '999' } } }), [{ min: 999, max: null, cost: 0 }]);
    assert.deepEqual(methodRules({ method_id: 'flat_rate', enabled: false, settings: {} }), []);
  });

  test('reads state names the way customers type them', () => {
    assert.equal(stateCode('Kerala'), 'KL');
    assert.equal(stateCode(' kerala '), 'KL');
    assert.equal(stateCode('KL'), 'KL');
    assert.equal(stateCode('Tamil Nadu'), 'TN');
    assert.equal(stateCode('Orissa'), 'OD');
    assert.equal(stateCode('Jammu & Kashmir'), 'JK');
    assert.equal(stateCode('New Delhi'), 'DL');
    assert.equal(stateCode('Atlantis'), null);
  });
});

describe('WhatsApp shop: cart to paid order', () => {
  test('cart → address form → order and payment request → paid', async () => {
    const db = await shop();
    // A past order fills in the address form.
    insertOrder(db, {
      channel: 'website', number: '4801', lead_id: null, customer_name: 'Asha Test', phone_raw: PHONE, email: null,
      address_1: '12 Rose Street', address_2: null, city: 'Kochi', state: 'KL', postcode: '682001', stage: 'delivered',
      payment_status: 'paid', payment_method: null, total: 370, currency: 'INR', history_only: true, notes: null,
      placed_at: '2026-11-01T06:00:00Z', items: [],
    });

    assert.equal(deliver(db, hook([cartMsg([['FHB', 2], ['NOPE', 1]], 'Extra spicy please')])).carts, 1);
    let c = cart(db);
    assert.equal(c.status, 'awaiting_address');
    assert.equal(c.subtotal, 600, 'priced from the app, not from the message');
    assert.match(c.problem, /NOPE/);
    const form = sent(db, 'shop_address')[0];
    assert.equal(form.interactive.type, 'address_message');
    assert.equal(form.interactive.action.parameters.country, 'IN');
    assert.equal(form.interactive.action.parameters.values.in_pin_code, '682001');
    assert.equal(form.interactive.action.parameters.values.state, 'Kerala');
    assert.match(form.interactive.body.text, /2× Flaming Hot Beef Jerky/);

    assert.equal(deliver(db, hook([addressMsg(KOCHI)])).addresses, 1);
    c = cart(db);
    assert.equal(c.status, 'awaiting_payment');
    assert.equal(c.shipping, 130);
    assert.equal(c.total, 730);
    const o = getOrderRow(db, c.order_id)!;
    assert.equal(o.channel, 'whatsapp');
    assert.equal(o.number, 'WA-0001');
    assert.equal(o.stage, 'new');
    assert.equal(o.payment_status, 'pending');
    assert.equal(o.total, 730);
    assert.equal(o.state, 'KL');
    assert.equal(o.postcode, '682001');
    assert.match(o.notes!, /Delivery ₹130/);
    assert.match(o.notes!, /Extra spicy please/);

    const pay = sent(db, 'shop_pay')[0];
    assert.equal(pay.interactive.type, 'order_details');
    assert.equal(pay.interactive.action.name, 'review_and_pay');
    const p = pay.interactive.action.parameters;
    assert.equal(p.reference_id, 'WA-0001');
    assert.equal(p.type, 'physical-goods');
    assert.equal(p.currency, 'INR');
    assert.deepEqual(p.total_amount, { value: 73000, offset: 100 });
    assert.equal(p.order.subtotal.value, 60000);
    assert.equal(p.order.shipping.value, 13000);
    assert.equal(p.order.tax.value, 0);
    assert.equal(p.order.subtotal.value + p.order.tax.value + p.order.shipping.value, p.total_amount.value);
    assert.equal(p.order.catalog_id, '123456789');
    assert.deepEqual(p.order.items, [{ retailer_id: 'FHB', name: 'Flaming Hot Beef Jerky', amount: { value: 30000, offset: 100 }, quantity: 2 }]);
    assert.equal(p.payment_settings[0].payment_gateway.type, 'razorpay');
    assert.equal(p.payment_settings[0].payment_gateway.configuration_name, 'kj-razorpay');
    assert.equal(p.beneficiaries[0].state, 'Kerala');
    assert.equal(p.beneficiaries[0].postal_code, '682001');

    assert.equal(deliver(db, hook([], [paid('WA-0001', 73000)])).payments, 1);
    const after = getOrderRow(db, c.order_id)!;
    assert.equal(after.payment_status, 'paid');
    assert.equal(after.stage, 'new');
    assert.match(after.payment_ref!, /pay_T1/);
    assert.equal(cart(db).status, 'paid');
    const receipt = sent(db, 'shop_paid')[0];
    assert.equal(receipt.interactive.type, 'order_status');
    assert.equal(receipt.interactive.action.parameters.order.status, 'processing');

    // The same webhook again changes nothing.
    deliver(db, hook([], [paid('WA-0001', 73000)]));
    assert.equal(sent(db, 'shop_paid').length, 1);

    // The inbox shows the cart and the address in words.
    const t = getThread(db, PHONE)!;
    assert.equal(t.cart?.status, 'paid');
    assert.ok(t.messages.some((m) => m.direction === 'in' && m.text.startsWith('Sent a cart: 2× FHB')));
    assert.ok(t.messages.some((m) => m.direction === 'in' && m.text.startsWith('Delivery address:')));
    assert.ok(t.messages.some((m) => m.direction === 'out' && m.text.startsWith('Order WA-0001')));
  });

  test('a missing PIN code or unknown state sends the form back with the problem', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg({ ...KOCHI, in_pin_code: '68200', state: 'Atlantis' })]));
    assert.equal(cart(db).status, 'awaiting_address');
    const again = sent(db, 'shop_address')[1];
    assert.ok(again.interactive.action.parameters.validation_errors.in_pin_code);
    assert.ok(again.interactive.action.parameters.validation_errors.state);
    assert.equal(again.interactive.action.parameters.values.city, 'Kochi', 'what they typed is kept');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orders WHERE channel = 'whatsapp'").get()!.n, 0);
  });

  test('a state the website does not ship to goes to the team', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg({ ...KOCHI, state: 'Sikkim', city: 'Gangtok', in_pin_code: '737101' })]));
    const c = cart(db);
    assert.equal(c.status, 'needs_help');
    assert.match(c.problem, /Sikkim/);
    assert.equal(c.order_id, null);
    assert.match(sent(db, 'shop_text')[0].text.body, /Our team will reply/);
  });

  test('free delivery above the website limit', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['CMBO_ALL', 2]])]));
    deliver(db, hook([addressMsg(KOCHI)]));
    assert.equal(cart(db).shipping, 0);
    assert.equal(cart(db).total, 2900);
  });

  test('a new cart replaces an unpaid one and cancels its order', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg(KOCHI)]));
    const first = cart(db);
    deliver(db, hook([cartMsg([['FHB', 3]])]));
    assert.equal((db.prepare('SELECT status FROM wa_carts WHERE id = ?').get(first.id) as any).status, 'replaced');
    assert.equal(getOrderRow(db, first.order_id)!.stage, 'cancelled');
    assert.equal(cart(db).status, 'awaiting_address');
  });

  test('paying an order that was cancelled flags it for the team', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg(KOCHI)]));
    const first = cart(db);
    deliver(db, hook([cartMsg([['FHB', 1]])]));
    deliver(db, hook([], [paid('WA-0001', 37000)]));
    const c = db.prepare('SELECT status, problem FROM wa_carts WHERE id = ?').get(first.id) as any;
    assert.equal(c.status, 'needs_help');
    assert.match(c.problem, /refund/);
    assert.equal(getOrderRow(db, first.order_id)!.payment_status, 'paid');
  });

  test('unpaid after 24 hours: the order is cancelled', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg(KOCHI)]));
    const c = cart(db);
    db.prepare("UPDATE wa_carts SET updated_at = '2026-12-06T05:00:00Z' WHERE id = ?").run(c.id);
    assert.equal(expireCarts(db, NOW), 1);
    assert.equal(cart(db).status, 'expired');
    const o = getOrderRow(db, c.order_id)!;
    assert.equal(o.stage, 'cancelled');
  });

  test('a payment the webhook missed is found by asking WhatsApp', async () => {
    const db = await shop();
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    deliver(db, hook([addressMsg(KOCHI)]));
    const c = cart(db);
    const { api } = fakeApi({
      'WA-0001': { reference_id: 'WA-0001', status: 'captured', amount: { value: 37000, offset: 100 }, transactions: [{ id: 'order_T2', status: 'success', method: { type: 'upi' } }] },
    });
    assert.equal(await pollPayments(db, api, new Date(NOW.getTime() + 10 * 60_000)), 1);
    assert.equal(getOrderRow(db, c.order_id)!.payment_status, 'paid');
  });

  test('nothing happens while the shop is off', async () => {
    const db = await shop();
    saveShopSettings(db, { on: false });
    deliver(db, hook([cartMsg([['OGB', 1]])]));
    assert.equal(cart(db), undefined);
  });

  test('the shop can only be switched on once it is set up', () => {
    const db = openDb(':memory:');
    assert.throws(() => saveShopSettings(db, { on: true }), /Catalog ID/);
  });

  test('"menu" gets the catalog; a tracking question does not', async () => {
    const db = await shop();
    setSetting(db, 'wa_auto_menu_bot', '0'); // the old auto-catalog; the chat menu sends it when it is on
    const text = (body: string) => ({ from: PHONE, id: `wamid.t${mid++}`, timestamp: String(NOW.getTime() / 1000), type: 'text', text: { body } });
    deliver(db, hook([text('Where is my order?')]));
    assert.equal(sent(db, 'shop_catalog').length, 0);
    deliver(db, hook([text('Can I see the menu')]));
    const m = sent(db, 'shop_catalog');
    assert.equal(m.length, 1);
    assert.equal(m[0].interactive.type, 'catalog_message');
    deliver(db, hook([text('menu')]));
    assert.equal(sent(db, 'shop_catalog').length, 1, 'at most once every 6 hours');
  });
});

describe('WhatsApp shop: catalog', () => {
  test('sends products priced from the app, with the website photo', async () => {
    const db = await shop();
    const { api, batches } = fakeApi();
    const r = await syncCatalog(
      db,
      api,
      [
        { sku: 'OGB', image: 'https://shop.example/ogb.jpg', link: 'https://shop.example/ogb', description: 'Smoky.' },
        { sku: 'FHB', image: null, link: null, description: '' },
      ],
      NOW,
    );
    const ogb = batches[0].find((x) => x.data.id === 'OGB');
    assert.equal(ogb.method, 'UPDATE');
    assert.equal(ogb.data.price, '300.00 INR');
    assert.equal(ogb.data.availability, 'in stock');
    assert.equal(ogb.data.image_link, 'https://shop.example/ogb.jpg');
    assert.equal(r.products, 1);
    assert.ok(r.errors.some((e) => e.startsWith('FHB')));
  });
});

describe('WhatsApp shop: catalog filled by the Facebook for WooCommerce plugin', () => {
  test('product ids like FHB_123 and wc_post_id_55 find the right item and are sent back as they came', async () => {
    const db = await shop();
    rememberStoreIds(db, [{ id: 55, sku: 'OGB', image: null, link: null, description: '' }]);
    rememberStoreIds(db, [{ id: 55, sku: 'OGB', image: null, link: null, description: '' }, { id: 77, sku: 'GJB', image: null, link: null, description: '' }]);
    deliver(db, hook([cartMsg([['FHB_123', 1], ['wc_post_id_55', 2], ['77', 1], ['wc_post_id_999', 1]])]));
    const c = cart(db);
    assert.equal(c.subtotal, 1099);
    assert.match(c.problem, /wc_post_id_999/, 'a T-shirt or anything not in the app is left for the team');
    deliver(db, hook([addressMsg(KOCHI)]));
    const items = sent(db, 'shop_pay')[0].interactive.action.parameters.order.items;
    assert.deepEqual(
      items.map((i: any) => [i.retailer_id, i.quantity]),
      [['FHB_123', 1], ['wc_post_id_55', 2], ['77', 1]],
    );
  });
});

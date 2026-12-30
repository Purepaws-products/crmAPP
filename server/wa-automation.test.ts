// End to end: a WhatsApp customer asks questions, orders, pays, and the order reaches the website.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { getOrderRow, handleLogisticsWebhook, shipOrder } from './orders.ts';
import { awbsFromStoreNotes, shipmentFromNote } from './woo-notes.ts';
import { getThread, handleWebhook, listChats, queueReply, saveWaSettings } from './whatsapp.ts';
import { handleShopWebhook, refreshShipping, rememberStoreIds, saveShopSettings, shopDailyDue } from './wa-shop.ts';
import { contactCard, contactText, PERSON_QUESTION, runAssistant, tryAssistant, type AssistantAnswer, type AssistantCaller } from './wa-assistant.ts';
import { pushWhatsAppOrders, storeOrderBody } from './wa-woo.ts';
import { importWooOrders, type WooOrderFull, type WooWriter } from './order-sync.ts';
import { syncDue, type Fetcher } from './woocommerce.ts';

// All names, numbers and addresses are made up.
process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-21T06:00:00Z');
const LATER = new Date(NOW.getTime() + 60_000);
const PHONE = '919847012345';
const ts = (d = NOW) => String(Math.floor(d.getTime() / 1000));

const WOO: Record<string, unknown[]> = {
  'shipping/zones': [{ id: 13, name: 'kerala' }],
  'shipping/zones/13/locations': [{ code: 'IN:KL', type: 'state' }],
  'shipping/zones/13/methods': [{ method_id: 'flat_rate', enabled: true, settings: { cost: { value: '70' } } }],
};
const zones: Fetcher = async (path) => ({ items: WOO[path] ?? [], totalPages: 1 });

async function setup(): Promise<Db> {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  await refreshShipping(db, zones, NOW);
  saveShopSettings(db, { catalog_id: '123', pay_config: 'kj-razorpay', on: true });
  rememberStoreIds(db, [{ id: 11929, sku: 'FHB', image: null, link: null, description: '' }]);
  setSetting(db, 'wa_woo_push_since', '2026-12-01T00:00:00Z');
  return db;
}

const hook = (messages: any[] = [], statuses: any[] = []) => ({
  entry: [{ changes: [{ field: 'messages', value: { contacts: [{ wa_id: PHONE, profile: { name: 'Asha' } }], messages, statuses } }] }],
});
let mid = 1;
const text = (body: string, at = NOW) => ({ from: PHONE, id: `wamid.t${mid++}`, timestamp: ts(at), type: 'text', text: { body } });
const cartMsg = () => ({
  from: PHONE, id: `wamid.c${mid++}`, timestamp: ts(), type: 'order',
  order: { catalog_id: '123', product_items: [{ product_retailer_id: 'FHB', quantity: 2, item_price: 1, currency: 'INR' }] },
});
const addressMsg = () => ({
  from: PHONE, id: `wamid.a${mid++}`, timestamp: ts(), type: 'interactive',
  interactive: {
    type: 'nfm_reply',
    nfm_reply: {
      name: 'address_message', body: 'Asha Test, Kochi',
      response_json: JSON.stringify({ values: { name: 'Asha Test', in_pin_code: '682001', address: '12 Rose Street', city: 'Kochi', state: 'Kerala' } }),
    },
  },
});
const paidStatus = (ref: string, value: number) => ({
  id: 'wamid.pay', type: 'payment', status: 'captured',
  payment: { reference_id: ref, amount: { value, offset: 100 }, currency: 'INR', transaction: { id: 'order_T1', pg_transaction_id: 'pay_T1', status: 'success', method: { type: 'upi' } } },
});

/** The real webhook order: inbox, then the shop with the messages seen for the first time. */
function deliver(db: Db, body: any) {
  const { fresh } = handleWebhook(db, body);
  return handleShopWebhook(db, body, NOW, fresh);
}
const events = (db: Db, event: string) => db.prepare('SELECT status, payload FROM notifications WHERE event = ? ORDER BY id').all(event) as { status: string; payload: string }[];

function fakeClaude(answer: Partial<AssistantAnswer> = {}) {
  const calls: string[] = [];
  const caller: AssistantCaller = async (_system, user) => {
    calls.push(user);
    return { reply: 'Hi Asha! Flaming Hot Beef Jerky is ₹300.', action: 'reply', handoff_reason: null, ...answer };
  };
  return { caller, calls };
}

describe('WhatsApp automation: repeated webhooks', () => {
  test('Meta re-sending a webhook does not ask for payment twice', async () => {
    const db = await setup();
    deliver(db, hook([cartMsg()]));
    const addr = addressMsg();
    deliver(db, hook([addr]));
    deliver(db, hook([addr])); // the same message again
    assert.equal(events(db, 'shop_pay').length, 1);
  });
});

describe('WhatsApp automation: reply assistant', () => {
  test('answers a question once the customer stops typing, with their facts', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    setSetting(db, 'wa_assistant_notes', 'Open 9 am to 7 pm, Monday to Saturday.');
    deliver(db, hook([text('Hi, how much is the spicy beef?')]));
    const claude = fakeClaude();

    // Still within the quiet period: nothing yet.
    assert.equal(await runAssistant(db, claude.caller, new Date(NOW.getTime() + 5_000)), 0);
    assert.equal(await runAssistant(db, claude.caller, LATER), 1);
    assert.match(claude.calls[0], /Flaming Hot Beef Jerky · ₹300/);
    assert.match(claude.calls[0], /Open 9 am to 7 pm/);
    assert.match(claude.calls[0], /Customer .*how much is the spicy beef/);
    const r = events(db, 'ai_reply');
    assert.equal(r.length, 1);
    assert.equal(r[0].status, 'queued');
    assert.equal(JSON.parse(r[0].payload).text.body, 'Hi Asha! Flaming Hot Beef Jerky is ₹300.');

    // Answered: the next round leaves it alone.
    assert.equal(await runAssistant(db, claude.caller, new Date(LATER.getTime() + 30_000)), 0);
    assert.equal(claude.calls.length, 1);
  });

  test('"I want to order" gets the shop menu with its reply', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    deliver(db, hook([text('I want to order')]));
    // With the assistant on, the shop's keyword reply waits for it.
    assert.equal(events(db, 'shop_catalog').length, 0);
    await runAssistant(db, fakeClaude({ action: 'send_catalog', reply: 'Lovely! Tap View catalog, add to cart and send it to us.' }).caller, LATER);
    const menu = events(db, 'shop_catalog');
    assert.equal(menu.length, 1);
    assert.equal(JSON.parse(menu[0].payload).interactive.body.text, 'Lovely! Tap View catalog, add to cart and send it to us.');
  });

  test('a complaint goes to the team and the inbox says so until someone replies', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    deliver(db, hook([text('My packet arrived torn open')]));
    await runAssistant(db, fakeClaude({ action: 'handoff', reply: 'Sorry about that! I’ve passed this to our team.', handoff_reason: 'Damaged packet' }).caller, LATER);
    assert.equal(events(db, 'ai_reply').length, 1);
    assert.equal(listChats(db)[0].needs_team, 'Damaged packet');

    queueReply(db, PHONE, 'We will send a new one today.', LATER);
    assert.equal(listChats(db)[0].needs_team, null);

    // The team is handling the chat: the assistant stays out of it.
    deliver(db, hook([text('Thank you!', new Date(LATER.getTime() + 60_000))]));
    const claude = fakeClaude();
    assert.equal(await runAssistant(db, claude.caller, new Date(LATER.getTime() + 120_000)), 0);
    assert.equal(claude.calls.length, 0);
  });

  test('off, it does nothing; old messages are never answered', async () => {
    const db = await setup();
    deliver(db, hook([text('hello')]));
    const claude = fakeClaude();
    assert.equal(await runAssistant(db, claude.caller, LATER), 0);
    setSetting(db, 'wa_auto_ai_reply', '1');
    assert.equal(await runAssistant(db, claude.caller, new Date(NOW.getTime() + 3_600_000)), 0);
    assert.equal(claude.calls.length, 0);
  });

  test('a Claude failure marks the chat for the team instead of retrying forever', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    deliver(db, hook([text('hello')]));
    const failing: AssistantCaller = async () => {
      throw new Error('overloaded');
    };
    assert.equal(await runAssistant(db, failing, LATER), 0);
    assert.match(listChats(db)[0].needs_team!, /couldn't answer/);
    assert.equal(await runAssistant(db, fakeClaude().caller, new Date(LATER.getTime() + 30_000)), 0);
  });
});

describe('WhatsApp automation: paid orders go to the website', () => {
  async function paidOrder() {
    const db = await setup();
    deliver(db, hook([cartMsg()]));
    deliver(db, hook([addressMsg()]));
    deliver(db, hook([], [paidStatus('WA-0001', 67000)]));
    const id = (db.prepare("SELECT id FROM orders WHERE number = 'WA-0001'").get() as { id: number }).id;
    return { db, id };
  }

  test('only one confirmation reaches the customer', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_order_updates', '1');
    deliver(db, hook([cartMsg()]));
    deliver(db, hook([addressMsg()]));
    deliver(db, hook([], [paidStatus('WA-0001', 67000)]));
    assert.equal(events(db, 'shop_paid').length, 1);
    const confirmed = events(db, 'order_confirmed');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].status, 'skipped');
  });

  test('created in the store, paid, with prices, address and the CRM number', async () => {
    const { db, id } = await paidOrder();
    const calls: { method: string; path: string; body: any }[] = [];
    const write: WooWriter = async (method, path, body) => {
      calls.push({ method, path, body });
      return { status: 201, body: { id: 5501, number: '5501' } };
    };
    assert.equal(await pushWhatsAppOrders(db, write, null, LATER), 1);
    assert.equal(calls.length, 1);
    const b = calls[0].body;
    assert.equal(calls[0].path, 'orders');
    assert.equal(b.status, 'processing');
    assert.equal(b.set_paid, true);
    assert.equal(b.transaction_id, 'pay_T1');
    assert.deepEqual(b.line_items, [{ product_id: 11929, quantity: 2, subtotal: '600.00', total: '600.00' }]);
    assert.equal(b.shipping_lines[0].total, '70.00');
    assert.equal(b.shipping.state, 'KL');
    assert.equal(b.shipping.postcode, '682001');
    assert.equal(b.billing.phone, '9847012345');
    assert.deepEqual(b.meta_data[0], { key: '_kj_crm_order', value: 'WA-0001' });

    const o = getOrderRow(db, id)!;
    assert.equal(o.external_source, 'woocommerce');
    assert.equal(o.external_id, 5501);
    assert.equal(o.channel, 'whatsapp', 'stays a WhatsApp order');

    // Done: not sent again.
    assert.equal(await pushWhatsAppOrders(db, write, null, new Date(LATER.getTime() + 3_600_000)), 0);

    // The next store sync updates it instead of importing a copy.
    importWooOrders(db, [{ id: 5501, number: '5501', status: 'processing', total: '670.00', date_paid_gmt: '2026-12-21T06:01:00', meta_data: b.meta_data, billing: {}, shipping: {}, line_items: [] } as unknown as WooOrderFull], LATER);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n, 1);
  });

  test('a create that timed out is found in the store instead of sent twice', async () => {
    const { db, id } = await paidOrder();
    const timeout: WooWriter = async () => {
      throw new Error('The operation was aborted due to timeout');
    };
    assert.equal(await pushWhatsAppOrders(db, timeout, null, LATER), 0);
    // It did reach the store: the store lists it with our number.
    const storeOrder = { id: 5502, number: '5502', status: 'processing', total: '670.00', meta_data: [{ key: '_kj_crm_order', value: 'WA-0001' }], billing: {}, shipping: {}, line_items: [] };
    const fetcher: Fetcher = async () => ({ items: [storeOrder], totalPages: 1 });
    let posts = 0;
    const write: WooWriter = async () => {
      posts++;
      return { status: 201, body: { id: 9999 } };
    };
    await pushWhatsAppOrders(db, write, fetcher, new Date(LATER.getTime() + 10 * 60_000));
    assert.equal(posts, 0);
    assert.equal(getOrderRow(db, id)!.external_id, 5502);
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n, 1);
  });

  test('a read-only key stops and says what to fix; unpaid orders are not sent', async () => {
    const { db, id } = await paidOrder();
    const denied: WooWriter = async () => ({ status: 401, body: { message: 'Sorry, you cannot create resources.' } });
    assert.equal(await pushWhatsAppOrders(db, denied, null, LATER), 0);
    const p = db.prepare('SELECT last_error FROM wa_woo_push WHERE order_id = ?').get(id) as { last_error: string };
    assert.match(p.last_error, /Read\/Write key/);

    const db2 = await setup();
    deliver(db2, hook([cartMsg()]));
    deliver(db2, hook([addressMsg()]));
    let posts = 0;
    await pushWhatsAppOrders(db2, async () => (posts++, { status: 201, body: { id: 1 } }), null, LATER);
    assert.equal(posts, 0, 'waiting for payment');
  });

  test('a product the store does not know is sent by name', async () => {
    const { db, id } = await paidOrder();
    setSetting(db, 'wa_woo_ids', '{}');
    const b = storeOrderBody(db, id);
    assert.deepEqual(b.line_items, [{ name: 'Flaming Hot Beef Jerky (FHB)', quantity: 2, subtotal: '600.00', total: '600.00' }]);
  });
});

describe('Shipping: AWB when the order is booked in Shiprocket', () => {
  async function storeOrder() {
    const db = await setup();
    deliver(db, hook([cartMsg()]));
    deliver(db, hook([addressMsg()]));
    deliver(db, hook([], [paidStatus('WA-0001', 67000)]));
    const id = (db.prepare("SELECT id FROM orders WHERE number = 'WA-0001'").get() as { id: number }).id;
    await pushWhatsAppOrders(db, async () => ({ status: 201, body: { id: 5501, number: 'KJ-5501' } }), null, LATER);
    return { db, id };
  }

  test('reads the AWB, courier and link from the note Shiprocket adds to the store order', () => {
    assert.deepEqual(
      shipmentFromNote('Order shipped via Shiprocket. Courier: Delhivery Surface, AWB No: 1234567890123. Track at https://shiprocket.co/tracking/1234567890123.'),
      { awb: '1234567890123', courier: 'shiprocket', courier_name: 'Delhivery', tracking_url: 'https://shiprocket.co/tracking/1234567890123' },
    );
    assert.equal(shipmentFromNote('Tracking number - SF123456789XB')?.awb, 'SF123456789XB');
    assert.equal(shipmentFromNote('AWB assigned, pickup scheduled'), null, 'no number');
    assert.equal(shipmentFromNote('Kochin Jerky CRM: Shipped. AWB 1234567890'), null, 'the app’s own note');
    assert.equal(shipmentFromNote('Order status changed from Pending payment to Processing.'), null);
  });

  test('a booked order gets its AWB and waits in Packing; marking it shipped tells the customer once', async () => {
    const { db, id } = await storeOrder();
    setSetting(db, 'wa_auto_order_updates', '1');
    const paths: string[] = [];
    const fetcher: Fetcher = async (path) => {
      paths.push(path);
      return {
        items: [
          { id: 2, note: 'Shiprocket: AWB 1234567890123 assigned. Courier Xpressbees.', date_created_gmt: '2026-12-21T08:00:00', customer_note: false },
          { id: 1, note: 'Order status changed from Pending payment to Processing.', date_created_gmt: '2026-12-21T06:01:00', customer_note: false },
        ],
        totalPages: 1,
      };
    };
    assert.equal(await awbsFromStoreNotes(db, fetcher, LATER), 1);
    assert.deepEqual(paths, ['orders/5501/notes']);
    const o = getOrderRow(db, id)!;
    assert.equal(o.stage, 'packing');
    assert.equal(o.awb, '1234567890123');
    assert.equal(o.courier, 'shiprocket');
    assert.equal(o.courier_name, 'Xpressbees');
    assert.equal(events(db, 'order_packing').length, 1);
    assert.equal(events(db, 'order_shipped').length, 0);
    shipOrder(db, id, { source: 'app' });
    assert.equal(events(db, 'order_shipped').length, 1);

    // Done: not read again.
    assert.equal(await awbsFromStoreNotes(db, fetcher, new Date(LATER.getTime() + 3_600_000)), 0);
    assert.equal(paths.length, 1);
  });

  test('unpaid orders are not read; each waiting order is read at most every 20 minutes', async () => {
    const { db } = await storeOrder();
    let calls = 0;
    const none: Fetcher = async () => (calls++, { items: [], totalPages: 1 });
    await awbsFromStoreNotes(db, none, LATER);
    await awbsFromStoreNotes(db, none, new Date(LATER.getTime() + 5 * 60_000));
    assert.equal(calls, 1);
    db.prepare("UPDATE orders SET payment_status = 'pending'").run();
    await awbsFromStoreNotes(db, none, new Date(LATER.getTime() + 3_600_000));
    assert.equal(calls, 1);
  });

  test('waiting orders older than 3 days are read every 2 hours', async () => {
    const { db } = await storeOrder();
    db.prepare('UPDATE orders SET placed_at = ?').run(new Date(LATER.getTime() - 4 * 86_400_000).toISOString());
    let calls = 0;
    const none: Fetcher = async () => (calls++, { items: [], totalPages: 1 });
    for (const min of [0, 60, 121]) await awbsFromStoreNotes(db, none, new Date(LATER.getTime() + min * 60_000));
    assert.equal(calls, 2);
  });

  test('stops asking for notes when the store is struggling, but not for one missing order', async () => {
    for (const [code, expected] of [[503, 1], [404, 2]]) {
      const { db, id } = await storeOrder();
      const cols = (db.prepare('PRAGMA table_info(orders)').all() as { name: string }[]).map((c) => c.name).filter((c) => c !== 'id');
      const values = cols.map((c) => (c === 'external_id' ? '5502' : c === 'number' ? "'WA-0002'" : c));
      db.prepare(`INSERT INTO orders (${cols.join(', ')}) SELECT ${values.join(', ')} FROM orders WHERE id = ?`).run(id);
      let calls = 0;
      const failing: Fetcher = async () => {
        calls++;
        throw new Error(`Couldn't read notes: the store answered HTTP ${code}.`);
      };
      await awbsFromStoreNotes(db, failing, LATER);
      assert.equal(calls, expected, `HTTP ${code}`);
    }
  });

  test('a restart does not repeat the store reads that are not due yet', () => {
    const db = openDb(':memory:');
    assert.equal(syncDue(db, 60, NOW), true, 'never synced');
    setSetting(db, 'woo_last_sync', JSON.stringify({ at: NOW.toISOString(), ok: false }));
    assert.equal(syncDue(db, 60, new Date(NOW.getTime() + 10 * 60_000)), false);
    assert.equal(syncDue(db, 60, new Date(NOW.getTime() + 60 * 60_000)), true);
    assert.equal(shopDailyDue(db, NOW), true, 'never read');
    setSetting(db, 'wa_shop_daily_at', NOW.toISOString());
    assert.equal(shopDailyDue(db, new Date(NOW.getTime() + 3_600_000)), false);
    assert.equal(shopDailyDue(db, new Date(NOW.getTime() + 12 * 3_600_000)), true);
  });

  test('a Shiprocket webhook finds a WhatsApp order by its website number', async () => {
    const { db, id } = await storeOrder();
    handleLogisticsWebhook(db, { awb: '99887766554', courier_name: 'Delhivery', current_status: 'PICKUP SCHEDULED', order_id: 'KJ-5501', sr_order_id: 1, shipment_status_id: 1 });
    const o = getOrderRow(db, id)!;
    assert.equal(o.awb, '99887766554');
    assert.equal(o.stage, 'packing', 'booked, not collected yet');
  });
});

describe('WhatsApp automation: talking to a person', () => {
  test('"Can I talk to someone?" gets the email, phone and a contact card straight away', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    deliver(db, hook([text('Can I talk to someone from your team please')]));
    const claude = fakeClaude();
    assert.equal(await runAssistant(db, claude.caller, LATER), 1);
    assert.equal(claude.calls.length, 0, 'no need to ask Claude');
    const body = JSON.parse(events(db, 'ai_reply')[0].payload).text.body;
    assert.match(body, /kochinjerkycompany@gmail\.com/);
    assert.match(body, /\+91 99959 60088/);
    const card = JSON.parse(events(db, 'ai_contact')[0].payload);
    assert.equal(card.type, 'contacts');
    assert.equal(card.contacts[0].phones[0].phone, '+919995960088');
    assert.equal(card.contacts[0].emails[0].email, 'kochinjerkycompany@gmail.com');
    assert.equal(listChats(db)[0].needs_team, 'Asked to talk to a person');
    assert.match(getThreadText(db), /Contact card: Kochin Jerky Company · \+919995960088/);
  });

  test('the contact details come from settings', async () => {
    const db = await setup();
    saveWaSettings(db, { contact_phone: '+91 90000 00001', contact_email: 'Care@Example.com' });
    assert.match(contactText(db), /care@example\.com/);
    assert.equal(contactCard(db, PHONE).contacts[0].phones[0].phone, '+919000000001');
  });

  test('giving their own number is not asking for a person', () => {
    assert.equal(PERSON_QUESTION.test('my phone number is 9847012345'), false);
    assert.equal(PERSON_QUESTION.test('call me when it ships'), true);
    assert.equal(PERSON_QUESTION.test('what is your contact number'), true);
    assert.equal(PERSON_QUESTION.test('customer care?'), true);
    assert.equal(PERSON_QUESTION.test('how spicy is the beef'), false);
  });

  test('when Claude says the chat isn’t helping, the card follows its reply', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    deliver(db, hook([text('this is not helping at all')]));
    await runAssistant(db, fakeClaude({ action: 'contact', reply: 'Sorry! Email us at kochinjerkycompany@gmail.com or call +91 99959 60088.' }).caller, LATER);
    assert.equal(events(db, 'ai_reply').length, 1);
    assert.equal(events(db, 'ai_contact').length, 1);
    assert.equal(listChats(db)[0].needs_team, 'Wants to talk to a person');
  });

  test('if Claude fails, the customer still gets a reply with the contact details, once a day', async () => {
    const db = await setup();
    setSetting(db, 'wa_auto_ai_reply', '1');
    const failing: AssistantCaller = async () => {
      throw new Error('overloaded');
    };
    deliver(db, hook([text('hello')]));
    await runAssistant(db, failing, LATER);
    deliver(db, hook([text('hello??', new Date(LATER.getTime() + 60_000))]));
    await runAssistant(db, failing, new Date(LATER.getTime() + 120_000));
    assert.equal(events(db, 'ai_contact').length, 1);
    assert.match(JSON.parse(events(db, 'ai_reply')[0].payload).text.body, /team will reply here soon/);
  });

  test('"Try it" answers without sending anything', async () => {
    const db = await setup();
    const claude = fakeClaude();
    const a = await tryAssistant(db, claude.caller, 'How much is the beef jerky?', null, NOW);
    assert.equal(a.reply, 'Hi Asha! Flaming Hot Beef Jerky is ₹300.');
    assert.match(claude.calls[0], /Customer .*How much is the beef jerky\?/);
    assert.match(claude.calls[0], /To talk to a person: email kochinjerkycompany@gmail\.com, or call or WhatsApp \+91 99959 60088/);
    assert.equal((await tryAssistant(db, claude.caller, 'customer care number?', null, NOW)).action, 'contact');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM notifications').get() as { n: number }).n, 0);
  });
});

function getThreadText(db: Db) {
  return getThread(db, PHONE)!.messages.map((m) => m.text).join('\n');
}

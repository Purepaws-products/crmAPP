// Ordering in the WhatsApp chat, and the FAQ matching. All names, numbers and orders are made up.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { insertOrder, getOrderRow } from './orders.ts';
import { botReply, type BotContext } from './chatbot.ts';
import { parseAddress, pinState, sendPayLinks, setChatOrderOn } from './chat-order.ts';
import { matchFaq } from './faq-match.ts';
import { DEFAULT_BOT_CONTENT } from '../shared/bot.ts';

process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-23T06:00:00Z');
const PHONE = '+919847012345';

function setup(): Db {
  process.env.WOO_URL = 'https://shop.example.in';
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const items = db.prepare("SELECT sku FROM items WHERE stage = 'finished' AND active = 1 LIMIT 2").all() as { sku: string }[];
  db.prepare("UPDATE items SET sale_price = 0 WHERE stage = 'finished'").run();
  items.forEach((it, i) => db.prepare('UPDATE items SET sale_price = ? WHERE sku = ?').run(199, it.sku));
  setSetting(db, 'wa_woo_ids', JSON.stringify(Object.fromEntries(items.map((it, i) => [String(100 + i), it.sku]))));
  setSetting(db, 'wa_shipping_rules', JSON.stringify({ checked_at: NOW.toISOString(), error: null, zones: [
    { name: 'Kerala', states: ['KL'], rules: [{ min: 0, max: 499, cost: 50 }, { min: 500, max: null, cost: 0 }] },
    { name: 'Rest', states: [], rules: [{ min: 0, max: null, cost: 99 }] },
  ] }));
  setChatOrderOn(db, true);
  return db;
}

const wa = (): BotContext => ({ channel: 'whatsapp', sessionChannel: 'whatsapp', user: PHONE, phone: PHONE, name: 'Asha Test', catalog: false, claude: false, teamActive: false });
const tap = (db: Db, payload: string) => botReply(db, wa(), { text: null, payload, media: false }, NOW);
const say = (db: Db, text: string) => botReply(db, wa(), { text, payload: null, media: false }, NOW);
const ids = (r: { messages: { buttons?: { id: string }[] }[] }) => r.messages.flatMap((m) => m.buttons?.map((b) => b.id) ?? []);
const all = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text).join('\n');

describe('ordering in the WhatsApp chat', () => {
  test('menu → product → quantity → address → total → order waiting for payment', () => {
    const db = setup();
    say(db, 'hi');
    assert.ok(ids(say(db, 'menu')).includes('order'));
    const list = tap(db, 'order');
    const pick = ids(list).find((i) => i.startsWith('co:p:'))!;
    assert.ok(pick);
    assert.match(all(tap(db, pick)), /How many packs/);
    assert.match(all(say(db, 'two')), /number from 1/);
    const cart = say(db, '2');
    assert.match(all(cart), /Added 2 ×/);
    assert.deepEqual(ids(cart), ['co:add', 'co:checkout', 'co:clear']);
    assert.match(all(tap(db, 'co:checkout')), /delivery address/); // no earlier order: asks
    assert.match(all(say(db, 'my house')), /6-digit PIN/);
    const total = say(db, 'Asha Test\n12 Rose Street, Panampilly Nagar\nKochi 682036');
    assert.match(all(total), /Delivery: ₹50/);
    assert.match(all(total), /Total: ₹448/);
    assert.match(all(total), /Kerala 682036/);
    const done = tap(db, 'co:confirm');
    assert.match(all(done), /Order .* is placed: ₹448/);
    const o = db.prepare("SELECT id, payment_status, total, state, postcode FROM orders WHERE channel = 'whatsapp'").get() as { id: number; payment_status: string; total: number; state: string; postcode: string };
    assert.deepEqual({ ...o, id: 0 }, { id: 0, payment_status: 'pending', total: 448, state: 'KL', postcode: '682036' });
    assert.equal((db.prepare('SELECT status FROM chat_pay_links WHERE order_id = ?').get(o.id) as { status: string }).status, 'pending');
  });

  test('the last address is offered; typed "I want to order" starts the order', () => {
    const db = setup();
    insertOrder(db, {
      channel: 'website', number: '#9001', lead_id: null, customer_name: 'Asha Test', phone_raw: PHONE, email: null,
      address_1: '4 Hill Road', address_2: null, city: 'Bengaluru', state: 'KA', postcode: '560001',
      stage: 'delivered', payment_status: 'paid', payment_method: 'upi', total: 499, currency: 'INR', notes: null,
      placed_at: '2026-11-20T05:00:00Z', items: [],
    } as any);
    say(db, 'hi');
    const r = say(db, 'I want to order');
    const pick = ids(r).find((i) => i.startsWith('co:p:'))!;
    tap(db, pick);
    tap(db, 'co:q:1');
    const offer = tap(db, 'co:checkout');
    assert.match(all(offer), /4 Hill Road/);
    assert.match(all(tap(db, 'co:addr:last')), /Delivery: ₹99/);
  });

  test('the pay link: a pending website order, then the "Pay now" message', async () => {
    const db = setup();
    say(db, 'hi');
    tap(db, 'order');
    const pick = ids(tap(db, 'order')).find((i) => i.startsWith('co:p:'))!;
    tap(db, pick);
    tap(db, 'co:q:3');
    tap(db, 'co:checkout');
    say(db, 'Asha Test\n12 Rose Street, Panampilly Nagar\nKochi 682036');
    tap(db, 'co:confirm');
    const sent: Record<string, any>[] = [];
    const write = async (_m: string, _p: string, body: unknown) => (sent.push(body as Record<string, any>), { status: 201, body: { id: 777, number: '777', order_key: 'wc_order_abc' } });
    assert.equal(await sendPayLinks(db, write as any, 'https://shop.example.in', NOW), 1);
    assert.equal(sent[0].status, 'pending');
    assert.equal(sent[0].set_paid, false);
    const msg = db.prepare("SELECT payload FROM notifications WHERE event = 'chat_order'").get() as { payload: string };
    assert.match(msg.payload, /order-pay\/777\/\?pay_for_order=true&key=wc_order_abc/);
    const id = (db.prepare("SELECT id FROM orders WHERE channel = 'whatsapp'").get() as { id: number }).id;
    assert.equal(getOrderRow(db, id)!.external_id, 777);
    assert.equal(await sendPayLinks(db, write as any, 'https://shop.example.in', NOW), 0); // once only
  });

  test('not offered when switched off or on Instagram', () => {
    const db = setup();
    setChatOrderOn(db, false);
    say(db, 'hi');
    assert.ok(!ids(say(db, 'menu')).includes('order'));
    const igc: BotContext = { ...wa(), channel: 'instagram', sessionChannel: 'instagram', phone: null };
    setChatOrderOn(db, true);
    botReply(db, igc, { text: 'hi', payload: null, media: false }, NOW);
    assert.ok(!ids(botReply(db, igc, { text: 'menu', payload: null, media: false }, NOW)).includes('order'));
  });

  test('addresses and PIN codes', () => {
    assert.equal(pinState('682036'), 'KL');
    assert.equal(pinState('500001'), 'TS');
    assert.equal(pinState('751001'), 'OD');
    assert.equal(pinState('012345'), null);
    assert.equal(parseAddress('flat 2, 682036', 'Asha'), null); // too short
    const a = parseAddress('Flat 5B, Sea View Apts, MG Road, Ernakulam 682 016', 'Asha Test')!;
    assert.equal(a.pin, '682016');
    assert.equal(a.name, 'Asha Test');
    assert.equal(a.state, 'KL');
  });
});

describe('FAQ matching', () => {
  const faqs = DEFAULT_BOT_CONTENT.faqs;
  const q = (t: string) => matchFaq(t, faqs)?.id ?? null;
  test('typos, other words and COD', () => {
    assert.equal(q('do you have cash on delivery?'), 'cod');
    assert.equal(q('COD available?'), 'cod');
    assert.equal(q('expirey date?'), 'shelf');
    assert.equal(q('how long will it last'), 'shelf');
    assert.equal(q('should i keep it in the fridge'), 'storage');
    assert.equal(q('can i pay with gpay'), 'pay');
    assert.equal(q('is it ready to eat'), 'ready');
    assert.equal(q('asdf qwerty'), null);
  });

  test("questions it couldn't answer are kept for the team", () => {
    const db = setup();
    say(db, 'hi');
    say(db, 'do you have a shop in Mumbai airport');
    const rows = db.prepare('SELECT text FROM bot_unanswered').all() as { text: string }[];
    assert.deepEqual(rows.map((r) => r.text), ['do you have a shop in Mumbai airport']);
  });
});

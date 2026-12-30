// The chat menu bot: WhatsApp, Instagram and Facebook answered with buttons, without Claude.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { insertOrder } from './orders.ts';
import { handleWebhook, needsTeam } from './whatsapp.ts';
import { botReply, renderMeta, renderWhatsApp, runWhatsAppBot, type BotContext } from './chatbot.ts';
import { saveBotContent } from './bot-settings.ts';

// All names, numbers and orders are made up.
process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const OPEN = new Date('2026-12-23T06:00:00Z'); // Wednesday 11:30 am in India
const CLOSED = new Date('2026-12-27T06:00:00Z'); // Sunday
const PHONE = '+919847012345';

function setup(): Db {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  setSetting(db, 'social_shop_url', 'https://shop.example.in');
  return db;
}

function order(db: Db, number: string, phone: string, stage: 'new' | 'shipped' | 'delivered', extra: Record<string, unknown> = {}) {
  return insertOrder(db, {
    channel: 'website', number, lead_id: null, customer_name: 'Asha Test', phone_raw: phone, email: null,
    address_1: '12 Rose St', address_2: null, city: 'Kochi', state: 'KL', postcode: '682001',
    stage, payment_status: 'paid', payment_method: 'upi', total: 499, currency: 'INR', notes: null,
    placed_at: '2026-12-20T05:00:00Z', items: [], ...extra,
  } as any);
}

const ig = (user = 'igsid-1'): BotContext => ({ channel: 'instagram', sessionChannel: 'instagram', user, phone: null, name: 'Asha Test', catalog: false, claude: false, teamActive: false });
const say = (db: Db, ctx: BotContext, text: string, now = OPEN) => botReply(db, ctx, { text, payload: null, media: false }, now);
const tap = (db: Db, ctx: BotContext, payload: string, now = OPEN) => botReply(db, ctx, { text: null, payload, media: false }, now);
const ids = (r: { messages: { buttons?: { id: string }[] }[] }) => r.messages.flatMap((m) => m.buttons?.map((b) => b.id) ?? []);
const all = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text).join('\n');

describe('chat menu', () => {
  test('someone new gets the welcome with the shop link and the menu', () => {
    const db = setup();
    const r = say(db, ig(), 'hi');
    assert.equal(r.messages.length, 1);
    assert.match(r.messages[0].text, /Hi Asha! .*shop\.example\.in\/\?utm_source=instagram/s);
    assert.deepEqual(ids(r), ['shop', 'track', 'delivery', 'faq', 'problem', 'bulk', 'more']);
    // A question in the first message gets the welcome and the answer.
    const r2 = say(db, ig('igsid-2'), 'how long does it keep?');
    assert.equal(r2.messages.length, 2);
    assert.match(r2.messages[1].text, /6 months/);
  });

  test('tracking on Instagram: order number, then the last 4 digits of the phone', () => {
    const db = setup();
    order(db, '#4521', PHONE, 'shipped', { courier_name: 'Delhivery', awb: 'AWB123000000', tracking_url: 'https://track.example/AWB123000000', shipped_at: '2026-12-21T05:00:00Z' });
    const c = ig();
    say(db, c, 'hi');
    assert.match(all(tap(db, c, 'track')), /order number/);
    assert.match(all(say(db, c, '4521')), /last 4 digits/);
    assert.match(all(say(db, c, '0000')), /doesn't match/);
    const ok = say(db, c, '2345');
    assert.match(all(ok), /Order #4521: Shipped on 21 Dec[\s\S]*Delhivery[\s\S]*AWB123000000/);
    assert.equal(ok.messages[0].link?.url, 'https://track.example/AWB123000000');
    assert.ok(ids(ok).includes('p:late_case'));
  });

  test('typed "where is my order #4521" goes straight to the number check; unknown numbers get a second try', () => {
    const db = setup();
    order(db, '#4521', PHONE, 'new');
    const c = ig();
    say(db, c, 'hello');
    assert.match(all(say(db, c, 'where is my order #4521?')), /last 4 digits/);
    const c2 = ig('igsid-9');
    say(db, c2, 'hello');
    tap(db, c2, 'track');
    assert.match(all(say(db, c2, '9999')), /couldn't find order 9999/);
    const again = say(db, c2, '9998');
    assert.deepEqual(ids(again), ['message', 'menu']);
  });

  test('a problem is collected in the chat and marked for the team; later messages are left to the team', () => {
    const db = setup();
    const c = ig();
    say(db, c, 'hi');
    assert.match(all(say(db, c, 'my pack arrived torn and damaged')), /photo of the pack/);
    const got = botReply(db, c, { text: null, payload: null, media: true }, OPEN);
    assert.equal(got.handoff, 'Damaged pack');
    assert.match(all(got), /reply here shortly/);
    assert.equal(botReply(db, c, { text: 'order 4521', payload: null, media: false }, OPEN).silent, true);
    assert.deepEqual(ids(say(db, c, 'menu')), ['shop', 'track', 'delivery', 'faq', 'problem', 'bulk', 'more']);
  });

  test("the team's phone is the last option, and only in working hours", () => {
    const db = setup();
    const c = ig();
    say(db, c, 'hi');
    const open = tap(db, c, 'more', OPEN);
    assert.deepEqual(ids(open), ['message', 'call', 'menu']);
    assert.match(all(tap(db, c, 'call', OPEN)), /99959 60088[\s\S]*until 5 pm/);
    const closed = say(db, c, 'can I talk to a real person?', CLOSED);
    assert.deepEqual(ids(closed), ['message', 'menu']);
    assert.match(all(closed), /Monday to Saturday, 9 am to 5 pm/);
    assert.doesNotMatch(all(closed), /60088/);
    // Out of hours, a case says when the team will reply.
    tap(db, c, 'message', CLOSED);
    assert.match(all(say(db, c, 'Please call me about a gift order', CLOSED)), /available Monday to Saturday/);
    // Hours can be changed.
    saveBotContent(db, { hours: { days: [0], start: '10:00', end: '13:00' } });
    assert.deepEqual(ids(tap(db, ig('x'), 'more', CLOSED)).slice(-2), ['call', 'menu']);
  });

  test('typed questions: delivery, shop, bulk, thanks; and the menu again when it is not understood', () => {
    const db = setup();
    const c = ig();
    say(db, c, 'hi');
    assert.match(all(say(db, c, 'how much is delivery to kerala?')), /delivery|Delivery|ship/);
    const shop = say(db, c, 'price list please');
    assert.equal(shop.messages[0].link?.title, 'Shop now');
    assert.match(all(say(db, c, 'do you do corporate gifting?')), /bulk, corporate and gifting/);
    say(db, c, 'menu');
    assert.match(all(say(db, c, 'thank you')), /welcome/);
    const miss1 = say(db, c, 'qwerty zxcv');
    assert.match(all(miss1), /didn't quite get that/);
    const miss2 = say(db, c, 'asdf ghjk');
    assert.equal(ids(miss2)[0], 'message');
  });

  test('unclear messages go to Claude only when that is switched on', () => {
    const db = setup();
    saveBotContent(db, { claude_fallback: true });
    const c = { ...ig(), claude: true };
    say(db, c, 'hi');
    assert.equal(say(db, c, 'is your beef from Kerala farms?').to_claude, true);
    assert.equal(say(db, { ...c, claude: false, user: 'other' }, 'is your beef from Kerala farms?').to_claude, false);
  });

  test('WhatsApp: shows their own orders straight away; taps and handoffs go through the send queue', () => {
    const db = setup();
    setSetting(db, 'wa_auto_menu_bot', '1');
    order(db, '#4600', PHONE, 'delivered', { delivered_at: '2026-12-22T05:00:00Z' });
    const hook = (msg: any) => handleWebhook(db, { entry: [{ changes: [{ field: 'messages', value: { contacts: [{ wa_id: '919847012345', profile: { name: 'Asha' } }], messages: [msg] } }] }] });
    const ts = String(Math.floor(OPEN.getTime() / 1000));
    hook({ from: '919847012345', id: 'w1', timestamp: ts, type: 'text', text: { body: 'Hi' } });
    assert.equal(runWhatsAppBot(db, OPEN), 1);
    hook({ from: '919847012345', id: 'w2', timestamp: ts, type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: 'track', title: 'Track my order' } } });
    runWhatsAppBot(db, OPEN);
    const sent = db.prepare("SELECT payload FROM notifications WHERE event = 'menu_bot' ORDER BY id").all() as { payload: string }[];
    const bodies = sent.map((s) => JSON.parse(s.payload));
    assert.equal(bodies[0].interactive.type, 'list');
    assert.equal(bodies[0].interactive.action.sections[0].rows.length, 7);
    assert.match(bodies.at(-1).interactive.body.text, /Order #4600: Delivered on 22 Dec/);
    // A problem: the chat is marked for the team.
    hook({ from: '919847012345', id: 'w3', timestamp: ts, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'p:wrong', title: 'Wrong/missing item' } } });
    hook({ from: '919847012345', id: 'w4', timestamp: ts, type: 'text', text: { body: 'Got smoked chicken instead of beef' } });
    runWhatsAppBot(db, OPEN);
    assert.equal(needsTeam(db, PHONE), 'Wrong or missing item');
    // Nothing is answered twice.
    assert.equal(runWhatsAppBot(db, OPEN), 0);
  });

  test('message shapes: WhatsApp buttons, lists and links; quick replies and web buttons on Meta', () => {
    const three = renderWhatsApp(PHONE, { text: 'Pick', buttons: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] })[0] as any;
    assert.equal(three.interactive.type, 'button');
    assert.equal(three.to, '919847012345');
    const link = renderWhatsApp(PHONE, { text: 'Shop', link: { title: 'Shop now', url: 'https://x.in' }, buttons: [{ id: 'menu', title: 'Main menu' }] }) as any[];
    assert.deepEqual(link.map((m) => m.interactive.type), ['cta_url', 'button']);
    const fb = renderMeta('facebook', { text: 'Shop', link: { title: 'Shop now', url: 'https://x.in' }, buttons: [{ id: 'menu', title: 'Main menu' }] })[0].body as any;
    assert.equal(fb.attachment.payload.buttons[0].type, 'web_url');
    assert.equal(fb.quick_replies[0].payload, 'menu');
    const insta = renderMeta('instagram', { text: 'Shop', link: { title: 'Shop now', url: 'https://x.in' } })[0].body as any;
    assert.equal(insta.text, 'Shop\nhttps://x.in');
  });
});

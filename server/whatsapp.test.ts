import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { openDb, setSetting, type Db } from './db.ts';
import { insertOrder, queueNotification, type NewOrderRow } from './orders.ts';
import {
  audienceOf,
  createBroadcast,
  getContact,
  getThread,
  handleWebhook,
  listChats,
  markChatRead,
  queueReply,
  submitTemplates,
  waConfigFromEnv,
  httpTransport,
  queueLeadFollowup,
  refreshTemplates,
  scanReminders,
  sendDue,
  setOptIn,
  waWebhook,
  waWebhookToken,
  WaError,
  type WaTransport,
} from './whatsapp.ts';
import { createLead } from './repository.ts';
import type { WaTemplateInfo } from '../shared/whatsapp.ts';

// All names and numbers are made up.
process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-04T06:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const APPROVED: WaTemplateInfo[] = [
  { name: 'kj_order_confirmed', language: 'en', category: 'utility', status: 'approved', body: 'Hi {{1}} {{2}} {{3}} {{4}}', variables: 4 },
  { name: 'kj_winter_offer', language: 'en_US', category: 'marketing', status: 'approved', body: 'Hi {{1}}, {{2}} off this week', variables: 2 },
  { name: 'kj_draft', language: 'en', category: 'marketing', status: 'pending', body: 'Hi {{1}}', variables: 1 },
];

function fakeTransport() {
  const sent: any[] = [];
  const failures: WaError[] = [];
  const created: string[] = [];
  const t: WaTransport = {
    async send(p) {
      const f = failures.shift();
      if (f) throw f;
      sent.push(p);
      return { id: `wamid.${sent.length}` };
    },
    async templates() {
      return APPROVED;
    },
    async setWebhook() {},
    async createTemplate(spec) {
      created.push(spec.name);
    },
    async media() {
      return { mime: 'image/jpeg', data: new ArrayBuffer(3) };
    },
  };
  return { t, sent, failures, created };
}

let n = 1;
function order(db: Db, over: Partial<NewOrderRow> = {}) {
  return insertOrder(db, {
    channel: 'website',
    number: String(4800 + n++),
    lead_id: null,
    customer_name: 'Asha Test',
    phone_raw: '98470 12345',
    email: 'asha@example.com',
    address_1: null,
    address_2: null,
    city: 'Kochi',
    state: null,
    postcode: null,
    stage: 'new',
    payment_status: 'paid',
    payment_method: null,
    total: 1250,
    currency: 'INR',
    history_only: false,
    notes: null,
    placed_at: hoursAgo(1),
    items: [{ item_id: null, sku: 'OGB', name: 'Original Smoked Beef Jerky', quantity: 2, unit_price: 625, line_total: 1250 }],
    ...over,
  });
}

const msgs = (db: Db) =>
  db.prepare('SELECT event, status, error, phone, category, provider_id FROM notifications ORDER BY id').all() as {
    event: string;
    status: string;
    error: string | null;
    phone: string;
    category: string;
    provider_id: string | null;
  }[];

const on = (db: Db, ...names: string[]) => names.forEach((a) => setSetting(db, `wa_auto_${a}`, '1'));

const statusHook = (id: string, status: string, errors?: unknown[]) => ({
  entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id, status, timestamp: '1796364000', errors }] } }] }],
});
const inbound = (from: string, text: string, id = crypto.randomUUID()) => ({
  entry: [{ changes: [{ field: 'messages', value: { contacts: [{ wa_id: from, profile: { name: 'Ravi K' } }], messages: [{ from, id, timestamp: '1796364000', type: 'text', text: { body: text } }] } }] }],
});

describe('whatsapp', () => {
  test('order updates: prepared while off, sent when on, delivery statuses tracked', async () => {
    const db = openDb(':memory:');
    const a = order(db);
    queueNotification(db, a, 'order_confirmed');
    assert.equal(msgs(db)[0].status, 'logged', 'switch is off');

    on(db, 'order_updates');
    const b = order(db);
    queueNotification(db, b, 'order_confirmed');
    queueNotification(db, b, 'order_confirmed'); // once per order and event
    assert.deepEqual(msgs(db).map((m) => m.status), ['logged', 'queued']);

    const f = fakeTransport();
    const r = await sendDue(db, f.t, NOW);
    assert.equal(r.sent, 1);
    const p = f.sent[0];
    assert.equal(p.to, '919847012345');
    assert.equal(p.template.name, 'kj_order_confirmed');
    assert.deepEqual(
      p.template.components[0].parameters.map((x: { text: string }) => x.text),
      ['Asha', String(4800 + n - 1), '2× Original Smoked Beef Jerky', '₹1,250'],
    );

    handleWebhook(db, statusHook('wamid.1', 'delivered'));
    handleWebhook(db, statusHook('wamid.1', 'sent')); // late, out of order: ignored
    assert.equal(msgs(db)[1].status, 'delivered');
    handleWebhook(db, statusHook('wamid.1', 'read'));
    assert.equal(msgs(db)[1].status, 'read');
  });

  test('STOP opts a customer out of everything; START undoes it; marketing needs consent', async () => {
    const db = openDb(':memory:');
    on(db, 'order_updates');
    handleWebhook(db, inbound('919847012345', ' Stop '));
    const c = getContact(db, '9847012345')!;
    assert.ok(c.opted_out_at);
    assert.equal(c.name, 'Ravi K');
    // The confirmation goes out even though they opted out.
    assert.deepEqual(msgs(db).map((m) => [m.event, m.status]), [['opt_out_reply', 'queued']]);

    queueNotification(db, order(db), 'order_confirmed');
    assert.deepEqual([msgs(db).at(-1)!.status, msgs(db).at(-1)!.error], ['skipped', 'Replied STOP on WhatsApp']);

    const f = fakeTransport();
    await sendDue(db, f.t, NOW);
    assert.equal(f.sent.length, 1);
    assert.equal(f.sent[0].type, 'text');

    handleWebhook(db, inbound('919847012345', 'START'));
    assert.equal(getContact(db, '+919847012345')!.opted_out_at, null);

    // Offers: only after agreeing; "stop promotions" stops offers but not order updates.
    assert.equal(audienceOf(db, 'opted_in', undefined, NOW).length, 0);
    setOptIn(db, '9847012345', true, 'Asha Test');
    assert.equal(audienceOf(db, 'opted_in', undefined, NOW).length, 1);
    handleWebhook(db, inbound('919847012345', 'Stop promotions'));
    assert.equal(audienceOf(db, 'opted_in', undefined, NOW).length, 0);
    queueNotification(db, order(db), 'order_confirmed');
    assert.equal(msgs(db).at(-1)!.status, 'queued');
  });

  test('payment reminders: after the delay, once, and not if paid meanwhile', async () => {
    const db = openDb(':memory:');
    on(db, 'payment_reminder');
    const early = order(db, { payment_status: 'pending', placed_at: hoursAgo(1) });
    const due = order(db, { payment_status: 'pending', placed_at: hoursAgo(4) });
    order(db, { payment_status: 'pending', placed_at: hoursAgo(100) }); // too old to chase
    const paidLater = order(db, { payment_status: 'pending', placed_at: hoursAgo(5), phone_raw: '9876500001' });
    scanReminders(db, NOW);
    scanReminders(db, NOW);
    const rows = db.prepare("SELECT order_id FROM notifications WHERE event = 'payment_reminder' ORDER BY order_id").all() as { order_id: number }[];
    assert.deepEqual(rows.map((r) => r.order_id), [due, paidLater]);
    assert.ok(!rows.some((r) => r.order_id === early));

    db.prepare("UPDATE orders SET payment_status = 'paid' WHERE id = ?").run(paidLater);
    const f = fakeTransport();
    const r = await sendDue(db, f.t, NOW);
    assert.deepEqual([r.sent, r.skipped], [1, 1]);
    assert.equal(f.sent[0].template.name, 'kj_payment_reminder');
  });

  test('lead follow-up waits, and is dropped if the lead closes first', async () => {
    const db = openDb(':memory:');
    on(db, 'lead_followup');
    const lead = createLead(db, {
      first_name: 'Meera',
      last_name: 'Test',
      email: 'meera@example.com',
      phone: '+91 90000 11111',
      company: 'Sample Cafe',
      title: null,
      source: 'referral',
      stage: 'new',
      value: 0,
      owner: 'Asrid',
      notes: null,
      expected_close_date: null,
    });
    queueLeadFollowup(db, lead, NOW);
    queueLeadFollowup(db, { ...lead, id: 999, external_source: 'woocommerce' }, NOW); // store customers: no
    const f = fakeTransport();
    assert.equal((await sendDue(db, f.t, NOW)).sent, 0, 'not yet');
    const later = new Date(NOW.getTime() + 2 * 3_600_000);
    db.prepare("UPDATE leads SET stage = 'lost' WHERE id = ?").run(lead.id);
    assert.equal((await sendDue(db, f.t, later)).skipped, 1);
    assert.equal(msgs(db).length, 1);
  });

  test('reorder reminders and offers go only to customers who agreed', async () => {
    const db = openDb(':memory:');
    on(db, 'reorder_reminder');
    order(db, { phone_raw: '9000000001', customer_name: 'Kiran A', placed_at: hoursAgo(24 * 47), stage: 'delivered' });
    order(db, { phone_raw: '9000000002', customer_name: 'Lata B', placed_at: hoursAgo(24 * 47), stage: 'delivered' });
    order(db, { phone_raw: '9000000003', customer_name: 'Manu C', placed_at: hoursAgo(24 * 5), stage: 'delivered' });
    setOptIn(db, '9000000001', true);
    setOptIn(db, '9000000003', true);
    scanReminders(db, NOW);
    assert.deepEqual(
      msgs(db).map((m) => [m.event, m.phone, m.category]),
      [['reorder_reminder', '+919000000001', 'marketing']],
    );

    assert.throws(() => createBroadcast(db, { template: 'kj_winter_offer', language: 'en_US', params: [{ type: 'first_name' }, { type: 'text', value: '10%' }], audience: 'opted_in' }, NOW), /approved/);
    await refreshTemplates(db, fakeTransport().t);
    assert.throws(() => createBroadcast(db, { template: 'kj_draft', language: 'en', params: [{ type: 'first_name' }], audience: 'opted_in' }, NOW), /approved/);
    assert.throws(() => createBroadcast(db, { template: 'kj_winter_offer', language: 'en_US', params: [{ type: 'first_name' }], audience: 'opted_in' }, NOW), /2 variables/);
    assert.equal(audienceOf(db, 'lapsed', 30, NOW).length, 1, 'Kiran: last order 47 days ago');

    const b = createBroadcast(db, { template: 'kj_winter_offer', language: 'en_US', params: [{ type: 'first_name' }, { type: 'text', value: '10%' }], audience: 'opted_in' }, NOW);
    assert.equal(b.recipients, 2);
    const f = fakeTransport();
    await sendDue(db, f.t, NOW);
    const offers = f.sent.filter((p) => p.template.name === 'kj_winter_offer');
    assert.deepEqual(offers.map((p) => p.template.components[0].parameters[0].text).sort(), ['Kiran', 'Manu']);
    assert.equal(offers[0].template.language.code, 'en_US');
  });

  test('retries temporary errors, fails permanent ones, and marks marketing refusals', async () => {
    const db = openDb(':memory:');
    on(db, 'order_updates');
    queueNotification(db, order(db), 'order_confirmed');
    queueNotification(db, order(db, { phone_raw: '9000000009' }), 'order_confirmed');
    const f = fakeTransport();
    f.failures.push(new WaError('Sending too fast', 429, 130429, true));
    let r = await sendDue(db, f.t, NOW);
    assert.equal(r.retrying, 1);
    assert.equal(r.sent, 0, 'a rate limit stops the round');
    r = await sendDue(db, f.t, NOW);
    assert.equal(r.sent, 1, 'the second message is not held up by the first one waiting to retry');
    r = await sendDue(db, f.t, new Date(NOW.getTime() + 6 * 60_000));
    assert.equal(r.sent, 1);

    f.failures.push(new WaError("The template isn't approved yet", 400, 132001, false));
    queueNotification(db, order(db), 'order_confirmed');
    r = await sendDue(db, f.t, NOW);
    assert.equal(r.failed, 1);

    // Too old: dropped rather than sent days late.
    queueNotification(db, order(db), 'order_confirmed');
    db.prepare("UPDATE notifications SET created_at = ? WHERE status = 'queued'").run(hoursAgo(60));
    assert.equal((await sendDue(db, f.t, NOW)).skipped, 1);

    // A failed status from Meta with 131050: they stopped marketing messages.
    handleWebhook(db, statusHook('wamid.1', 'failed', [{ code: 131050, title: 'User stopped marketing' }]));
    assert.ok(getContact(db, '9000000009')!.marketing_opted_out_at, 'wamid.1 went to the second customer');
  });

  test('old databases keep their order messages', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wa-')), 'crm.db');
    let db = openDb(file);
    const id = order(db);
    db.exec('DROP TABLE notifications');
    db.exec('DROP TABLE wa_broadcasts');
    db.exec('DROP TABLE wa_contacts');
    db.exec(`CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      event TEXT NOT NULL, phone TEXT, payload TEXT NOT NULL, idem_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, sent_at TEXT)`);
    db.prepare("INSERT INTO notifications (order_id, event, phone, payload, idem_key, status, created_at) VALUES (?, 'order_shipped', '+919847012345', '{}', ?, 'logged', ?)").run(
      id,
      `${id}:order_shipped`,
      NOW.toISOString(),
    );
    db.close();
    db = openDb(file);
    assert.deepEqual(msgs(db).map((m) => [m.event, m.status, m.category]), [['order_shipped', 'logged', 'utility']]);
    db.close();
  });

  test('HTTP client talks to 360dialog and explains errors', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const replies = [
      { status: 200, body: { messages: [{ id: 'wamid.X' }] } },
      { status: 400, body: { error: { code: 132001, message: 'Template name does not exist in the translation' } } },
      { status: 200, body: { waba_templates: [{ name: 'kj_order_shipped', status: 'APPROVED', category: 'UTILITY', language: 'en', components: [{ type: 'BODY', text: 'Hi {{1}} {{2}} {{3}} {{4}} {{5}}' }] }] } },
    ];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const r = replies.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as typeof fetch;
    const t = httpTransport({ provider: '360dialog', base: 'https://waba-v2.360dialog.io', headers: { 'D360-API-KEY': 'k' }, phoneId: null, wabaId: null }, fetchImpl);
    assert.deepEqual(await t.send({ a: 1 }), { id: 'wamid.X' });
    assert.equal(calls[0].url, 'https://waba-v2.360dialog.io/messages');
    assert.equal((calls[0].init.headers as Record<string, string>)['D360-API-KEY'], 'k');
    await assert.rejects(t.send({}), (e: WaError) => e.code === 132001 && !e.retryable && /isn't approved/.test(e.message));
    const list = await t.templates();
    assert.deepEqual([list[0].status, list[0].category, list[0].variables], ['approved', 'utility', 5]);
  });

  test('webhook endpoint: secret path, Meta verification and signature', async () => {
    const db = openDb(':memory:');
    const app = express();
    app.use('/hooks/wa', waWebhook(db, 'secret', 'app-secret'));
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/hooks/wa`;
    const token = waWebhookToken('secret');
    try {
      assert.equal((await fetch(`${base}/wrong`, { method: 'POST' })).status, 404);
      const v = await fetch(`${base}/${token}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=42`);
      assert.equal(await v.text(), '42');
      const body = JSON.stringify(inbound('919847012345', 'STOP'));
      assert.equal((await fetch(`${base}/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 401);
      const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');
      const ok = await fetch(`${base}/${token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig }, body });
      assert.deepEqual(await ok.json(), { ok: true, statuses: 0, messages: 1, opt_outs: 1 });
    } finally {
      server.close();
    }
  });

  test('inbox: customer messages, the thread with our messages, replies within 24 hours', async () => {
    const db = openDb(':memory:');
    on(db, 'order_updates');
    const id = order(db, { customer_name: 'Asha Test' });
    queueNotification(db, id, 'order_confirmed');
    const f = fakeTransport();
    await sendDue(db, f.t, NOW);

    const at = String(Math.floor(NOW.getTime() / 1000) + 60);
    const photo = {
      entry: [{ changes: [{ field: 'messages', value: { messages: [
        { from: '919847012345', id: 'wamid.in1', timestamp: at, type: 'text', text: { body: 'Is the spicy one available?' } },
        { from: '919847012345', id: 'wamid.in2', timestamp: at, type: 'image', image: { id: 'MEDIA1', mime_type: 'image/jpeg', caption: 'Pack arrived torn' } },
      ] } }] }],
    };
    handleWebhook(db, photo);
    handleWebhook(db, photo); // providers resend: stored once
    const chats = listChats(db);
    assert.equal(chats.length, 1);
    assert.deepEqual([chats[0].name, chats[0].unread, chats[0].last_in], ['Asha Test', 2, true]);
    assert.equal(listChats(db, 'asha').length, 1);
    assert.equal(listChats(db, 'nobody').length, 0);

    const t = getThread(db, '9847012345')!;
    assert.equal(t.messages.length, 3);
    assert.equal(t.messages[0].direction, 'out');
    assert.match(t.messages[0].text, /^Hi Asha, thanks for your order \d+ with Kochin Jerky Company\. Your order: 2× Original Smoked Beef Jerky\. Total ₹1,250\./);
    assert.equal(t.messages[0].label, 'Order confirmed');
    assert.deepEqual(t.messages[2].media, { id: 'MEDIA1', type: 'image', mime: 'image/jpeg', filename: null });
    assert.equal(t.orders[0].id, id);

    const replyAt = new Date(NOW.getTime() + 2 * 3_600_000);
    queueReply(db, '+919847012345', 'Yes, in stock. Shall I send a link?', replyAt);
    assert.equal(listChats(db)[0].unread, 0, 'replying marks the chat read');
    await sendDue(db, f.t, replyAt);
    assert.deepEqual(f.sent.at(-1).text, { body: 'Yes, in stock. Shall I send a link?', preview_url: true });
    assert.equal(getThread(db, '9847012345')!.messages.at(-1)!.text, 'Yes, in stock. Shall I send a link?');

    assert.throws(() => queueReply(db, '9847012345', 'Hello again', new Date(NOW.getTime() + 30 * 3_600_000)), /more than 24 hours/);
    assert.throws(() => queueReply(db, '9000000077', 'Hi', replyAt), /more than 24 hours/, 'never wrote to us');
    markChatRead(db, '9847012345');
  });

  test('templates the app needs are submitted to Meta once', async () => {
    const db = openDb(':memory:');
    const f = fakeTransport();
    const r = await submitTemplates(db, f.t);
    assert.ok(!f.created.includes('kj_order_confirmed'), 'already in the account');
    assert.ok(f.created.includes('kj_order_shipped'));
    assert.equal(r.length, 15, 'every template but the one already there, order packing, ads report, alert, content post, morning summary, invoice, failed payment and cart reminders included');
    assert.ok(f.created.includes('kj_post_image'));
    assert.ok(r.every((x) => x.ok));
  });

  test('Meta directly is the default and registers its own webhook', async () => {
    assert.equal(waConfigFromEnv({}).provider, 'meta');
    assert.deepEqual(waConfigFromEnv({}).missing, ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_BUSINESS_ACCOUNT_ID']);
    const cfg = waConfigFromEnv({ WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '111', WHATSAPP_BUSINESS_ACCOUNT_ID: '222', WHATSAPP_APP_ID: '333', WHATSAPP_APP_SECRET: 'sec' }).cfg!;
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ success: true, messages: [{ id: 'wamid.M' }] }), { status: 200 });
    }) as typeof fetch;
    const t = httpTransport(cfg, fetchImpl);
    await t.send({});
    assert.equal(calls[0].url, 'https://graph.facebook.com/v23.0/111/messages');
    assert.equal((calls[0].init.headers as Record<string, string>).authorization, 'Bearer tok');
    await t.setWebhook('https://crm.example/hooks/wa/abc', 'abc');
    assert.ok(calls[1].url.endsWith('/333/subscriptions?access_token=333%7Csec'));
    assert.equal((calls[1].init.headers as Record<string, string>).authorization, undefined);
    assert.deepEqual(JSON.parse(String(calls[1].init.body)), { object: 'whatsapp_business_account', callback_url: 'https://crm.example/hooks/wa/abc', verify_token: 'abc', fields: 'messages' });
    assert.equal(calls[2].url, 'https://graph.facebook.com/v23.0/222/subscribed_apps');
    await t.createTemplate({ name: 'kj_reorder_reminder', category: 'marketing', purpose: '', body: 'Hi {{1}}', sample: ['Asha'], stop_button: true });
    const tpl = JSON.parse(String(calls[3].init.body));
    assert.equal(tpl.category, 'MARKETING');
    assert.deepEqual(tpl.components[0].example, { body_text: [['Asha']] });
    assert.equal(tpl.components[1].buttons[0].text, 'Stop promotions');
  });
});

describe('customers with a WhatsApp username', () => {
  // Made-up numbers and ids.
  const msg = (from: string | null, userId: string, text: string, id: string) => ({
    object: 'whatsapp_business_account',
    entry: [{ changes: [{ field: 'messages', value: {
      contacts: [{ profile: { name: 'Anu Test' }, ...(from ? { wa_id: from } : {}), user_id: userId }],
      messages: [{ ...(from ? { from } : {}), from_user_id: userId, id, timestamp: '1765100000', type: 'text', text: { body: text } }],
    } }] }],
  });

  test('a message without a phone number joins the chat of the same user id', () => {
    const db = openDb(':memory:');
    handleWebhook(db, msg('919847012399', 'IN.111', 'Hi, is the beef jerky spicy?', 'wamid.1'));
    const out = handleWebhook(db, msg(null, 'IN.111', 'And the price?', 'wamid.2'));
    assert.equal(out.messages, 1);
    const chats = listChats(db);
    assert.equal(chats.length, 1);
    assert.equal(chats[0].phone, '+919847012399');
    assert.equal(getThread(db, '+919847012399')!.messages.filter((m) => m.direction === 'in').length, 2);
  });

  test('an unknown username-only message is counted, not lost silently', () => {
    const db = openDb(':memory:');
    const out = handleWebhook(db, msg(null, 'IN.222', 'Hello', 'wamid.3'));
    assert.equal(out.messages, 0);
    assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'wa_unidentified_inbound'").get()?.value, '1');
  });
});

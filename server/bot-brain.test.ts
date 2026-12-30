// What the chat bot understands without any AI service, and the catalog message. Made-up data.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { botReply, runWhatsAppBot, type BotContext } from './chatbot.ts';
import { findPlace, intentOf, tidy } from './bot-brain.ts';
import { setChatOrderOn } from './chat-order.ts';
import { saveShopSettings, sendCatalog } from './wa-shop.ts';
import { handleWebhook, sendDue, WaError } from './whatsapp.ts';

process.env.WHATSAPP_PROVIDER = '360dialog';
process.env.WHATSAPP_API_KEY = 'test-key';
const NOW = new Date('2026-12-30T06:00:00Z');
const PHONE = '+919847012345';
const SITE = { '11927': 'OGB', '11928': 'OGC', '11929': 'FHB', '11930': 'FHC', '11931': 'SBB', '12067': 'GJB', '9906': 'CMBO_BEEF', '9909': 'CMBO_ALL', '11527': 'CMBO_CHKN' };

function setup(): Db {
  process.env.WOO_URL = 'https://shop.example.in';
  const db = openDb(':memory:');
  ensureCatalogue(db);
  setSetting(db, 'wa_woo_ids', JSON.stringify(SITE));
  setSetting(db, 'wa_shipping_rules', JSON.stringify({ checked_at: null, error: null, zones: [{ name: 'Kerala', states: ['KL'], rules: [{ min: 0, max: null, cost: 50 }] }, { name: 'Rest', states: [], rules: [{ min: 0, max: null, cost: 99 }] }] }));
  setChatOrderOn(db, true);
  return db;
}

let n = 0;
/** One question from someone already greeted. */
function ask(db: Db, text: string) {
  const ctx: BotContext = { channel: 'whatsapp', sessionChannel: 'whatsapp', user: `u${++n}`, phone: PHONE, name: null, catalog: false, claude: false, teamActive: false };
  botReply(db, ctx, { text: 'hi', payload: null, media: false }, NOW);
  const r = botReply(db, ctx, { text, payload: null, media: false }, NOW);
  return { text: r.messages.map((m) => m.text).join('\n'), handoff: r.handoff };
}

const webhook = (db: Db, msg: Record<string, unknown>) =>
  handleWebhook(db, { entry: [{ changes: [{ field: 'messages', value: { messages: [{ from: PHONE.slice(1), timestamp: String(NOW.getTime() / 1000), ...msg }] } }] }] });
const queued = (db: Db) => (db.prepare('SELECT event, payload FROM notifications ORDER BY id').all() as { event: string; payload: string }[]).map((r) => ({ event: r.event, ...JSON.parse(r.payload) }));

describe('the chat bot understands typed messages', () => {
  test('spelling slips, Malayalam and Hindi words, and PIN codes', () => {
    assert.equal(tidy('catlog pls'), 'catalog please');
    assert.equal(tidy('parcel not recieved'), 'parcel not received');
    assert.equal(tidy('vila ethra'), 'price price');
    assert.deepEqual(findPlace('682020'), { state: 'KL', pin: '682020', abroad: false });
    assert.equal(intentOf('what is your gst number'), null);
  });

  test('answers about products, places and facts it does not know', () => {
    const db = setup();
    assert.match(ask(db, 'catlog pls').text, /Here's what we make/);
    assert.match(ask(db, 'how much is ghost pepper').text, /Ghost Jerky.*₹199/);
    assert.doesNotMatch(ask(db, 'price of chicken jerky').text, /Beef/);
    assert.match(ask(db, 'do you have mutton').text, /beef and chicken/);
    assert.match(ask(db, 'delivery to bangalore').text, /Karnataka.*₹99/);
    assert.match(ask(db, '682020').text, /Kerala.*₹50/);
    assert.match(ask(db, 'do you ship to dubai').text, /within India/);
    assert.match(ask(db, 'which is the spiciest').text, /Hottest: Ghost/);
    assert.match(ask(db, 'is it halal').handoff!, /halal/);
    assert.doesNotMatch(ask(db, 'is your beef from Kerala farms?').text, /₹/);
  });

  test('a typed order goes straight into the cart', () => {
    assert.match(ask(setup(), 'i want 2 flaming hot chicken and one ghost').text, /2 × Flaming Hot Chicken[\s\S]*1 × Ghost/);
  });
});

describe('the catalog', () => {
  test('lists only the jerky, by the website ids, with a text stand-in if Meta refuses it', async () => {
    const db = setup();
    setSetting(db, 'wa_catalog_id', '123456789');
    sendCatalog(db, PHONE);
    const [m] = queued(db);
    assert.equal(m.interactive.type, 'product_list');
    const ids = m.interactive.action.sections.flatMap((s: any) => s.product_items.map((p: any) => p.product_retailer_id));
    assert.deepEqual(ids.sort(), Object.keys(SITE).sort());
    const sent: any[] = [];
    const transport = {
      send: async (p: any) => {
        assert.equal(p._fallback, undefined);
        if (p.type === 'interactive') throw new WaError('(#131009) Parameter value is not valid', 400, 131009, false);
        sent.push(p);
        return { id: 'wamid.1' };
      },
    } as any;
    await sendDue(db, transport, new Date());
    await sendDue(db, transport, new Date());
    assert.match(sent[0].text.body, /Ghost Jerky[\s\S]*Order here: https:\/\/shop\.example\.in/);
  });

  test('a cart is taken to checkout when payment in WhatsApp is off', () => {
    const db = setup();
    saveShopSettings(db, { catalog_id: '123456789' });
    webhook(db, { id: 'w1', type: 'order', order: { catalog_id: '123456789', product_items: [{ product_retailer_id: '11929', quantity: 2 }] } });
    assert.equal(runWhatsAppBot(db, NOW), 1);
    assert.match(JSON.stringify(queued(db)), /2 × Flaming Hot Beef Jerky/);
  });
});

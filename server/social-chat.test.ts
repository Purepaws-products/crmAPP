// Instagram and Facebook chats: the shop link first, then the assistant, and the team's replies.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { setConnection } from './content-publish.ts';
import {
  getSocialThread,
  handleSocialWebhook,
  listSocialChats,
  queueTeamReply,
  runSocial,
  saveSocialSettings,
  sendQueued,
  shopLink,
  type SocialAnswer,
  type SocialCaller,
  type SocialSender,
} from './social-chat.ts';

// All names and ids are made up.
const NOW = new Date('2026-12-22T06:00:00Z');
const later = (s: number) => new Date(NOW.getTime() + s * 1000);
const IG = 'ig-account-1';
const PAGE = 'page-1';
const USER = 'igsid-777';

function setup(): Db {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  setConnection(db, { page_id: PAGE, page_name: 'Kochin Jerky', instagram_id: IG, instagram_name: 'kochinjerky' });
  // These tests cover the Claude assistant path; the chat menu has its own tests (chatbot.test.ts).
  saveSocialSettings(db, { shop_url: 'https://shop.example.in', bot_on: false, ai_on: true });
  return db;
}

let n = 1;
const igText = (text: string, at = NOW, sender = USER) => ({
  object: 'instagram',
  entry: [{ id: IG, time: at.getTime(), messaging: [{ sender: { id: sender }, recipient: { id: IG }, timestamp: at.getTime(), message: { mid: `m${n++}`, text } }] }],
});

function fakes(answer: Partial<SocialAnswer> = {}) {
  const sent: { channel: string; user: string; text: string }[] = [];
  const asked: string[] = [];
  const send: SocialSender = async (channel, user, message) => {
    sent.push({ channel, user, text: String(message.text ?? '') });
    return `out${sent.length}`;
  };
  const caller: SocialCaller = async (_s, user) => {
    asked.push(user);
    return { reply: 'Yes, it is mildly spicy.', action: 'reply', handoff_reason: null, ...answer };
  };
  return { sent, asked, send, caller };
}

describe('Instagram and Facebook chats', () => {
  test('someone new gets the shop link first, then an answer', async () => {
    const db = setup();
    const f = fakes();
    assert.equal(handleSocialWebhook(db, igText('Is the beef jerky spicy?'), NOW).saved, 1);
    // A repeated webhook is not saved twice.
    handleSocialWebhook(db, { ...igText('x'), entry: [{ id: IG, messaging: [{ sender: { id: USER }, timestamp: NOW.getTime(), message: { mid: 'm1', text: 'Is the beef jerky spicy?' } }] }] }, NOW);

    let r = await runSocial(db, { send: f.send, caller: f.caller }, later(2));
    assert.equal(r.welcomed, 1);
    assert.equal(r.answered, 0, 'waits for the customer to stop typing');
    assert.equal(f.sent.length, 1);
    assert.match(f.sent[0].text, /https:\/\/shop\.example\.in\/\?utm_source=instagram&utm_medium=dm/);

    r = await runSocial(db, { send: f.send, caller: f.caller }, later(20));
    assert.equal(r.answered, 1);
    assert.equal(f.sent[1].text, 'Yes, it is mildly spicy.');
    assert.match(f.asked[0], /Us \(Shop link\)/);
    assert.match(f.asked[0], /kochinjerkycompany@gmail\.com/);

    // Nothing more to do, and no second welcome.
    r = await runSocial(db, { send: f.send, caller: f.caller }, later(40));
    assert.deepEqual(r, { welcomed: 0, answered: 0 });
    const t = getSocialThread(db, 'instagram', USER)!;
    assert.deepEqual(t.messages.map((m) => m.kind), ['customer', 'welcome', 'ai']);
  });

  test('a plain "hi" gets only the welcome', async () => {
    const db = setup();
    const f = fakes({ reply: '', action: 'none' });
    handleSocialWebhook(db, igText('hi'), NOW);
    await runSocial(db, { send: f.send, caller: f.caller }, later(2));
    await runSocial(db, { send: f.send, caller: f.caller }, later(20));
    assert.equal(f.sent.length, 1);
  });

  test('asking for a person gives the email and phone without asking Claude', async () => {
    const db = setup();
    const f = fakes();
    handleSocialWebhook(db, igText('can I talk to a real person?'), NOW);
    await runSocial(db, { send: f.send, caller: f.caller }, later(20));
    assert.equal(f.asked.length, 0);
    const last = f.sent.at(-1)!.text;
    assert.match(last, /kochinjerkycompany@gmail\.com/);
    assert.match(last, /99959 60088/);
    assert.equal(listSocialChats(db)[0].needs_team, 'Asked to talk to a person');
  });

  test('a handoff marks the chat for the team; a team reply clears it and the assistant steps back', async () => {
    const db = setup();
    const f = fakes({ reply: "We've passed this to our team. Email kochinjerkycompany@gmail.com or call +91 99959 60088.", action: 'handoff', handoff_reason: 'Damaged pack' });
    handleSocialWebhook(db, igText('my pack arrived torn'), NOW);
    await runSocial(db, { send: f.send, caller: f.caller }, later(20));
    assert.equal(listSocialChats(db)[0].needs_team, 'Damaged pack');

    // The team answers from the Instagram app: the echo is a team reply.
    handleSocialWebhook(
      db,
      { object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: IG }, recipient: { id: USER }, timestamp: later(60).getTime(), message: { mid: 'echo1', text: 'So sorry! Sending a new one.', is_echo: true } }] }] },
      later(60),
    );
    assert.equal(listSocialChats(db)[0].needs_team, null);
    handleSocialWebhook(db, igText('thank you', later(90)), later(90));
    const before = f.asked.length;
    await runSocial(db, { send: f.send, caller: f.caller }, later(120));
    assert.equal(f.asked.length, before, 'the team is handling it');
  });

  test('our own messages coming back as echoes are not counted as team replies', async () => {
    const db = setup();
    const f = fakes();
    handleSocialWebhook(db, igText('price?'), NOW);
    await runSocial(db, { send: f.send, caller: f.caller }, later(2));
    const welcome = f.sent[0].text;
    handleSocialWebhook(
      db,
      { object: 'instagram', entry: [{ id: IG, messaging: [{ sender: { id: IG }, recipient: { id: USER }, timestamp: later(3).getTime(), message: { mid: 'out1', text: welcome, is_echo: true } }] }] },
      later(3),
    );
    assert.deepEqual(getSocialThread(db, 'instagram', USER)!.messages.map((m) => m.kind), ['customer', 'welcome']);
  });

  test('messages for other pages are ignored, and switched-off channels stay quiet', async () => {
    const db = setup();
    const f = fakes();
    assert.equal(handleSocialWebhook(db, { object: 'page', entry: [{ id: 'someone-else', messaging: [{ sender: { id: 'x' }, message: { mid: 'z', text: 'hi' } }] }] }, NOW).saved, 0);
    saveSocialSettings(db, { facebook_on: false });
    handleSocialWebhook(db, { object: 'page', entry: [{ id: PAGE, messaging: [{ sender: { id: 'psid1' }, recipient: { id: PAGE }, timestamp: NOW.getTime(), message: { mid: 'fb1', text: 'hello' } }] }] }, NOW);
    await runSocial(db, { send: f.send, caller: f.caller }, later(20));
    assert.equal(f.sent.length, 0);
    assert.equal(listSocialChats(db).length, 1, 'still shown in the inbox');
  });

  test('team replies go within 24 hours; send failures are kept on the message', async () => {
    const db = setup();
    handleSocialWebhook(db, igText('hello'), NOW);
    queueTeamReply(db, 'instagram', USER, 'Hi there!', later(10));
    await sendQueued(db, async () => {
      throw new Error('Meta said no');
    });
    const t = getSocialThread(db, 'instagram', USER)!;
    assert.equal(t.messages.at(-1)!.status, 'failed');
    assert.equal(t.messages.at(-1)!.error, 'Meta said no');
    assert.throws(() => queueTeamReply(db, 'instagram', USER, 'late', new Date(NOW.getTime() + 25 * 3_600_000)), /24 hours/);
  });

  test('the shop link is tagged per channel', () => {
    const db = setup();
    assert.equal(shopLink(db, 'facebook'), 'https://shop.example.in/?utm_source=facebook&utm_medium=dm&utm_campaign=dm_welcome');
    assert.throws(() => saveSocialSettings(db, { welcome_text: 'Hello!' }), /\{link\}/);
  });
});

describe('connecting with Meta', () => {
  test("Meta's address check passes with the right token, and Connect reports each step", async () => {
    const { default: express } = await import('express');
    const { socialWebhook, socialWebhookToken, connectSocial } = await import('./social-chat.ts');
    const db = setup();
    process.env.WHATSAPP_APP_ID = 'app1';
    process.env.WHATSAPP_APP_SECRET = 'shh';
    const app = express();
    app.use('/hooks/social', socialWebhook(db, 'secret'));
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const tok = socialWebhookToken('secret');
      const ok = await fetch(`http://127.0.0.1:${port}/hooks/social/${tok}?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=42`);
      assert.equal(await ok.text(), '42');

      const calls: string[] = [];
      const fakeFetch = (async (url: string, init: RequestInit) => {
        calls.push(`${url.split('?')[0]} ${String(init.body)}`);
        assert.match(url, /access_token=/);
        if (String(init.body).includes('object=instagram'))
          return new Response(JSON.stringify({ error: { message: 'Instagram product not added', code: 100 } }), { status: 400 });
        return new Response(JSON.stringify({ success: true }));
      }) as typeof fetch;
      const graph = async () => ({ access_token: 'page-token' });
      const steps = await connectSocial(db, graph as any, 'https://crm.example/hooks/social/x', 'secret', { base: 'https://graph.test', fetchImpl: fakeFetch });
      assert.deepEqual(steps.map((s) => [s.key, s.ok]), [['page_webhook', true], ['instagram_webhook', false], ['page_link', true]]);
      assert.match(steps[1].hint!, /Add product/);
      assert.equal(calls.length, 3);
    } finally {
      server.close();
    }
  });
});

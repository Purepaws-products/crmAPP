// Prospecting: finding businesses, outreach from Gmail, replies, meetings, buyer insights.
// Google, the map, Gmail and Claude are all fakes. All names, numbers and addresses are made up.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { insertOrder } from './orders.ts';
import { checkPlacesKey, emailsIn, findEmail, placesCheck, placesErrorText, prospectsToLeads, runEmailFinder, searchProspects } from './prospects.ts';
import { bookMeeting, enrollLeads, freshText, listCampaigns, listReplies, readReplies, sendDraft, sendDue } from './outreach.ts';
import { buyerInsights } from './buyer-insights.ts';
import type { GmailApi, GmailMessage } from './gmail.ts';

const MON_NOON = new Date('2026-12-28T06:30:00Z'); // Monday 12:00 in India
const DAY = 86_400_000;

function setup(): Db {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  return db;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function fakePlaces(calls: string[] = []): typeof fetch {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('places.googleapis.com'))
      return json({
        places: [
          { id: 'g1', displayName: { text: 'Fresh Mart' }, formattedAddress: '1 MG Road, Kochi', addressComponents: [{ longText: 'Kochi', types: ['locality'] }, { longText: 'India', types: ['country'] }], internationalPhoneNumber: '+91 98000 00001', websiteUri: 'https://freshmart.example', rating: 4.5, userRatingCount: 900, businessStatus: 'OPERATIONAL' },
          { id: 'g2', displayName: { text: 'Fresh Mart' }, formattedAddress: '9 Bypass, Kochi', addressComponents: [{ longText: 'Kochi', types: ['locality'] }], rating: 4.1, userRatingCount: 120, businessStatus: 'OPERATIONAL' },
          { id: 'g3', displayName: { text: 'Closed Corner' }, businessStatus: 'CLOSED_PERMANENTLY' },
        ],
      });
    if (u.includes('nominatim')) return json([{ boundingbox: ['9.9', '10.1', '76.2', '76.4'], display_name: 'Kochi, Kerala, India' }]);
    if (u.includes('overpass'))
      return json({ elements: [{ type: 'node', id: 5, lat: 10, lon: 76.3, tags: { name: 'Fresh Mart', 'addr:city': 'Kochi' } }, { type: 'node', id: 6, lat: 10, lon: 76.3, tags: { name: 'Bay Deli', email: 'buy@baydeli.example' } }] });
    return new Response('no', { status: 404 });
  }) as typeof fetch;
}

describe('finding businesses', () => {
  test('Google and the map together: closed shops dropped, duplicates merged, chains scored up', async () => {
    const db = setup();
    const calls: string[] = [];
    const r = await searchProspects(db, { category: 'supermarket', place: 'Kochi' }, { fetcher: fakePlaces(calls), googleKey: 'k' });
    assert.equal(r.found, 3); // 2 from Google, Bay Deli from the map (the map's Fresh Mart is the Google one)
    const rows = db.prepare('SELECT name, source, score, email FROM prospects ORDER BY score DESC').all() as { name: string; source: string; score: number; email: string | null }[];
    assert.equal(rows[0].name, 'Fresh Mart');
    assert.ok(rows.find((x) => x.name === 'Bay Deli')!.email);
    // Searching again adds nothing new.
    assert.equal((await searchProspects(db, { category: 'supermarket', place: 'Kochi' }, { fetcher: fakePlaces(), googleKey: 'k' })).new, 0);
  });

  test('without a Google key, only the free map; "other" needs Google', async () => {
    const db = setup();
    const r = await searchProspects(db, { category: 'gym', place: 'Kochi' }, { fetcher: fakePlaces(), googleKey: null });
    assert.equal(r.found, 2);
    await assert.rejects(searchProspects(db, { category: 'custom', query: 'protein shop', place: 'Kochi' }, { fetcher: fakePlaces(), googleKey: null }), /GOOGLE_PLACES_API_KEY/);
  });

  test('contact emails from the shop website, own domain first; never private addresses', async () => {
    assert.deepEqual(emailsIn('<a href="mailto:hello@gmail.com">x</a> write to sales@freshmart.example or logo@2x.png', 'https://freshmart.example'), ['sales@freshmart.example', 'hello@gmail.com']);
    const site = (async (url: string | URL) => (String(url).endsWith('/contact') ? new Response('<p>purchase@freshmart.example</p>', { headers: { 'content-type': 'text/html' } }) : new Response('<p>Welcome</p>', { headers: { 'content-type': 'text/html' } }))) as typeof fetch;
    assert.equal(await findEmail('https://freshmart.example', site, async () => true), 'purchase@freshmart.example');
    assert.equal(await findEmail('http://10.0.0.5', site, async () => false), null);
    const db = setup();
    await searchProspects(db, { category: 'supermarket', place: 'Kochi' }, { fetcher: fakePlaces(), googleKey: 'k' });
    assert.equal(await runEmailFinder(db, site, async () => true), 1);
  });
});

function fakeGmail(): GmailApi & { sent: { raw: string; threadId?: string | null }[]; inbox: Map<string, GmailMessage[]>; events: unknown[] } {
  const sent: { raw: string; threadId?: string | null }[] = [];
  const inbox = new Map<string, GmailMessage[]>();
  const events: unknown[] = [];
  let n = 0;
  return {
    me: 'owner@kochin.example',
    sent,
    inbox,
    events,
    async send(raw, threadId) {
      sent.push({ raw, threadId });
      n++;
      const t = threadId ?? `t${n}`;
      const m: GmailMessage = { id: `m${n}`, threadId: t, from: 'Kochin <owner@kochin.example>', to: '', subject: '', messageId: `<m${n}@mail>`, date: new Date().toISOString(), text: '', labels: ['SENT'] };
      inbox.set(t, [...(inbox.get(t) ?? []), m]);
      return { id: m.id, threadId: t };
    },
    async message(id) {
      return [...inbox.values()].flat().find((m) => m.id === id)!;
    },
    async thread(id) {
      return inbox.get(id) ?? [];
    },
    async busy() {
      return [];
    },
    async createEvent(e) {
      events.push(e);
      return { id: 'ev1', link: 'https://meet.example/abc' };
    },
  };
}

const reply = (g: ReturnType<typeof fakeGmail>, thread: string, text: string, from = 'Buyer <buy@freshmart.example>') =>
  g.inbox.set(thread, [...(g.inbox.get(thread) ?? []), { id: `r${Math.random()}`, threadId: thread, from, to: g.me, subject: 'Re: Meat jerky for Fresh Mart', messageId: '<r1@shop>', date: new Date().toISOString(), text, labels: ['INBOX'] }]);

async function leadInSequence(db: Db) {
  await searchProspects(db, { category: 'supermarket', place: 'Kochi' }, { fetcher: fakePlaces(), googleKey: 'k' });
  db.prepare("UPDATE prospects SET email = 'buy@freshmart.example' WHERE ext_id = 'g1'").run();
  const id = (db.prepare("SELECT id FROM prospects WHERE ext_id = 'g1'").get() as { id: number }).id;
  const [lead] = prospectsToLeads(db, [id]);
  const camp = listCampaigns(db)[0];
  assert.equal(enrollLeads(db, camp.id, [lead], MON_NOON).added, 1);
  return lead;
}

describe('outreach from Gmail', () => {
  test('the sequence: first email, a follow-up in the same thread on day 4, only in sending hours', async () => {
    const db = setup();
    const g = fakeGmail();
    const lead = await leadInSequence(db);
    assert.equal(await sendDue(db, g, new Date('2026-12-27T06:30:00Z')), 0); // Sunday
    assert.equal(await sendDue(db, g, MON_NOON), 1);
    assert.equal(await sendDue(db, g, new Date(MON_NOON.getTime() + 60_000)), 0); // nothing due
    const first = Buffer.from(g.sent[0].raw.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
    assert.match(first, /Hello Fresh Mart team/);
    assert.match(first, /reply "stop"/);
    assert.equal((db.prepare('SELECT stage FROM leads WHERE id = ?').get(lead) as { stage: string }).stage, 'contacted');
    assert.equal(await sendDue(db, g, new Date(MON_NOON.getTime() + 4 * DAY)), 1);
    assert.equal(g.sent[1].threadId, 't1');
    assert.match(g.sent[1].raw, /In-Reply-To: <m1@mail>/);
  });

  test('a reply stops the sequence, is sorted by Claude, and the owner sends the draft', async () => {
    const db = setup();
    const g = fakeGmail();
    const lead = await leadInSequence(db);
    await sendDue(db, g, MON_NOON);
    reply(g, 't1', 'Hi, please send your trade prices and samples.\n\nOn Mon, 28 Dec 2026 Kochin wrote:\n> Hello Fresh Mart team');
    const caller = (async (_s: string, user: any) => {
      assert.ok(!String(user).includes('On Mon, 28 Dec'), 'the quoted email is cut off');
      return { kind: 'prices', summary: 'Wants trade prices and samples', reply: 'Thank you! [add trade price list]\n\nKochin Jerky Company' };
    }) as any;
    assert.equal(await readReplies(db, g, caller, new Date(MON_NOON.getTime() + 3_600_000)), 1);
    assert.equal(await readReplies(db, g, caller, new Date(MON_NOON.getTime() + 7_200_000)), 0); // read once
    const [r] = listReplies(db, true);
    assert.equal(r.kind, 'prices');
    assert.equal((db.prepare('SELECT stage FROM leads WHERE id = ?').get(lead) as { stage: string }).stage, 'qualified');
    assert.equal((db.prepare('SELECT status FROM outreach_enrollments').get() as { status: string }).status, 'replied');
    assert.equal(await sendDue(db, g, new Date(MON_NOON.getTime() + 4 * DAY)), 0); // no follow-up after a reply
    await assert.rejects(sendDraft(db, g, r.id, r.draft!), /square brackets/);
    await sendDraft(db, g, r.id, 'Thank you! Our trade price list is attached.\n\nKochin Jerky Company');
    assert.equal(listReplies(db, true).length, 0);
    assert.equal(g.sent.at(-1)!.threadId, 't1');
  });

  test('"stop" opts out for good; out-of-office keeps the sequence; meetings go in the calendar', async () => {
    const db = setup();
    const g = fakeGmail();
    const lead = await leadInSequence(db);
    await sendDue(db, g, MON_NOON);
    reply(g, 't1', 'I am out of the office until Monday.');
    await readReplies(db, g, null, new Date(MON_NOON.getTime() + 3_600_000));
    assert.equal((db.prepare('SELECT status FROM outreach_enrollments').get() as { status: string }).status, 'active');
    reply(g, 't1', 'Stop emailing us please');
    await readReplies(db, g, null, new Date(MON_NOON.getTime() + 7_200_000));
    assert.equal((db.prepare('SELECT status FROM outreach_enrollments').get() as { status: string }).status, 'unsubscribed');
    assert.ok(db.prepare("SELECT 1 FROM outreach_optouts WHERE email = 'buy@freshmart.example'").get());
    assert.match(enrollLeads(db, listCampaigns(db)[0].id, [lead]).skipped[0], /asked not to be emailed/);
    const ev = await bookMeeting(db, g, lead, new Date(MON_NOON.getTime() + DAY).toISOString(), MON_NOON);
    assert.equal(ev.link, 'https://meet.example/abc');
    assert.equal((g.events[0] as { attendee: string }).attendee, 'buy@freshmart.example');
  });

  test('quoted text is cut from replies', () => {
    assert.equal(freshText('Yes please\n\nOn Tue, 29 Dec 2026 at 10:00, Kochin <a@b.c> wrote:\n> old'), 'Yes please');
    assert.equal(freshText('Sure\n> quoted line\nThanks'), 'Sure\nThanks');
  });
});

describe('buyer insights', () => {
  test('habit gap, segments, pairs and findings from orders', () => {
    const db = setup();
    const items = db.prepare("SELECT id, sku, name FROM items WHERE stage = 'finished' AND is_bundle = 0 LIMIT 2").all() as { id: number; sku: string; name: string }[];
    const base = Date.parse('2026-06-01T12:00:00Z');
    for (let c = 0; c < 12; c++)
      for (let k = 0; k < (c % 3 === 0 ? 3 : 1); k++)
        insertOrder(db, {
          channel: 'website', number: `#${c}-${k}`, lead_id: null, customer_name: `Buyer ${c}`, phone_raw: `+9198470${String(10000 + c)}`, email: null,
          address_1: 'x', address_2: null, city: 'Kochi', state: 'KL', postcode: '682001', stage: 'delivered', payment_status: 'paid', payment_method: 'upi',
          total: 500, currency: 'INR', notes: null, placed_at: new Date(base + c * DAY + k * 30 * DAY).toISOString(),
          items: items.map((it) => ({ item_id: it.id, sku: it.sku, name: it.name, quantity: 1, unit_price: 250, line_total: 250 })),
        } as any);
    const i = buyerInsights(db, new Date('2026-09-01T00:00:00Z'));
    assert.equal(i.customers, 12);
    assert.equal(i.repeat_rate, 33.3);
    assert.equal(i.median_gap_days, 30);
    assert.equal(i.pairs[0].orders, 20);
    assert.ok(i.findings.some((f) => /about 30 days/.test(f)));
  });
});

describe('Google Places errors', () => {
  const gErr = (status: number, message: string, reason?: string) => ({ error: { code: status, message, details: reason ? [{ reason }] : [] } });

  test('common Google answers become what to change', () => {
    assert.match(placesErrorText(403, gErr(403, 'Places API (New) has not been used in project 1 before or it is disabled.', 'SERVICE_DISABLED')), /Turn on "Places API \(New\)"/);
    assert.match(placesErrorText(400, gErr(400, 'API key not valid. Please pass a valid API key.', 'API_KEY_INVALID')), /key is wrong/);
    assert.match(placesErrorText(403, gErr(403, 'Requests from referer <empty> are blocked.', 'API_KEY_HTTP_REFERRER_BLOCKED')), /Application restrictions → None/);
    assert.match(placesErrorText(403, gErr(403, 'Requests to this API places.googleapis.com method google.maps.places.v1.Places.SearchText are blocked.', 'API_KEY_SERVICE_BLOCKED')), /API restrictions/);
    assert.match(placesErrorText(403, gErr(403, 'This API method requires billing to be enabled.', 'BILLING_DISABLED')), /Billing is off/);
    assert.equal(placesErrorText(500, gErr(500, 'Internal error')), 'Google Places: Internal error');
  });

  test('the key check and searches remember the last answer', async () => {
    const db = setup();
    const err = await checkPlacesKey(db, 'k', async () => json(gErr(403, 'Requests from referer <empty> are blocked.', 'API_KEY_HTTP_REFERRER_BLOCKED'), 403));
    assert.match(err ?? '', /Application restrictions/);
    assert.match(placesCheck(db).error ?? '', /Application restrictions/);
    assert.equal(await checkPlacesKey(db, 'k', async () => json({ places: [{ id: 'x' }] })), null);
    assert.equal(placesCheck(db).error, null);
    assert.ok(placesCheck(db).at);
  });
});

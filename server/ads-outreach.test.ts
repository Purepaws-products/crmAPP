import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { metaAdsConfigFromEnv, syncMetaAds, type MetaGet, type MetaPost } from './meta-ads.ts';
import { buildWeeklyReport, reportWeek, runAdsReport, saveReportSettings, reportSettings } from './ads-report.ts';
import { audienceMembers, audienceStatus, createLookalike, hashPerson, sendAudience } from './meta-audiences.ts';
import type { OutgoingEmail } from './email.ts';
import type { AdReportStatus, AudienceStatus } from '../shared/marketing.ts';

const cfg = metaAdsConfigFromEnv({ META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: 'act_1' }).cfg!;
const NOW = new Date('2026-12-05T06:00:00Z');

const meta: MetaGet = async (path) => {
  if (path.startsWith('act_1?')) return { name: 'Kochin Jerky', currency: 'INR', timezone_name: 'Asia/Kolkata' };
  if (path.startsWith('act_1/campaigns')) return { data: [{ id: 'c1', name: 'Xmas test', effective_status: 'ACTIVE' }] };
  if (path.startsWith('act_1/adsets')) return { data: [{ id: 's1', name: 'Kerala', campaign_id: 'c1', effective_status: 'ACTIVE' }] };
  if (path.startsWith('act_1/ads'))
    return {
      data: [
        { id: 'a1', name: 'Kochikaar video', adset_id: 's1', campaign_id: 'c1', effective_status: 'ACTIVE', creative: { url_tags: 'utm_content={{ad.id}}' } },
        { id: 'a2', name: 'Founder story', adset_id: 's1', campaign_id: 'c1', effective_status: 'ACTIVE', creative: { url_tags: 'utm_content={{ad.id}}' } },
      ],
    };
  if (path.startsWith('act_1/insights')) {
    const range = JSON.parse(decodeURIComponent(/time_range=([^&]+)/.exec(path)![1])) as { since: string; until: string };
    const rows = [
      { ad_id: 'a1', adset_id: 's1', campaign_id: 'c1', date_start: '2026-12-01', spend: '70', impressions: '5000', inline_link_clicks: '90' },
      { ad_id: 'a2', adset_id: 's1', campaign_id: 'c1', date_start: '2026-12-02', spend: '600', impressions: '5000', inline_link_clicks: '30' },
    ];
    return { data: rows.filter((r) => r.date_start >= range.since && r.date_start <= range.until) };
  }
  throw new Error(`unexpected ${path}`);
};

let wooId = 9000;
const order = (over: Partial<WooOrderFull> & { email?: string; phone?: string } = {}): WooOrderFull => {
  const { email, phone, ...rest } = over;
  return {
    id: wooId++,
    status: 'processing',
    currency: 'INR',
    total: '400',
    date_created_gmt: '2026-12-02T08:00:00',
    payment_method: 'razorpay',
    transaction_id: 'pay_1',
    billing: { first_name: 'Asha', email: email ?? `b${wooId}@example.com`, phone: phone ?? '' },
    line_items: [],
    meta_data: [],
    ...rest,
  };
};

async function setup(): Promise<Db> {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', '2026-01-01T00:00:00.000Z')").run();
  await syncMetaAds(db, cfg, meta, NOW);
  // Two orders from the Kochikaar video: ₹35 an order.
  const tagged = [{ key: '_wc_order_attribution_source_type', value: 'utm' }, { key: '_wc_order_attribution_utm_source', value: 'meta' }, { key: '_wc_order_attribution_utm_medium', value: 'paid' }, { key: '_wc_order_attribution_utm_content', value: 'a1' }];
  importWooOrders(db, [order({ meta_data: tagged }), order({ meta_data: tagged })], NOW);
  return db;
}

describe('Monday ads report', () => {
  test('is due from 9:00 on Monday, India time', () => {
    assert.deepEqual(reportWeek(new Date('2026-12-07T02:00:00Z')), { monday: '2026-12-07', due: false }, '7:30 in Kochi');
    assert.deepEqual(reportWeek(new Date('2026-12-07T04:00:00Z')), { monday: '2026-12-07', due: true }, '9:30 in Kochi');
    assert.deepEqual(reportWeek(new Date('2026-12-09T20:00:00Z')), { monday: '2026-12-07', due: true }, 'Thursday 1:30 am');
  });

  test('sums up last week and says what to do', async () => {
    const db = await setup();
    const r = buildWeeklyReport(db, '2026-12-07', 'https://crm.example');
    assert.equal(r.from, '2026-11-30');
    assert.equal(r.to, '2026-12-06');
    assert.deepEqual(r.params.slice(1, 5), ['₹670', '2', '₹335', '₹40']);
    assert.match(r.params[5], /Kochikaar video \(₹35\/order\)/);
    assert.match(r.params[6], /Founder story/);
    assert.match(r.params[7], /^Pause "Founder story"/);
    assert.match(r.text, /Details: https:\/\/crm\.example\/marketing/);
  });

  test('sends once a week, by email and WhatsApp, plus new alerts', async () => {
    const db = await setup();
    const mails: OutgoingEmail[] = [];
    const deps = { sender: async (m: OutgoingEmail) => (mails.push(m), { id: 'x' }), crmUrl: null };
    assert.equal(await runAdsReport(db, deps, new Date('2026-12-07T05:00:00Z')), null, 'off until switched on');
    saveReportSettings(db, { enabled: true, emails: ['Owner@Example.com'], phones: ['98470 12345'], alerts: true });
    assert.deepEqual(reportSettings(db).phones, ['+919847012345']);

    const sent = await runAdsReport(db, deps, new Date('2026-12-07T05:00:00Z'));
    assert.deepEqual(sent, ['owner@example.com', '+919847012345']);
    const reports = mails.filter((m) => m.subject.startsWith('Ads last week'));
    assert.equal(reports.length, 1);
    assert.ok(db.prepare("SELECT 1 FROM notifications WHERE event = 'ads_report' AND payload LIKE '%kj_ads_weekly_report%'").get());

    const before = mails.length;
    assert.equal(await runAdsReport(db, deps, new Date('2026-12-08T05:00:00Z')), null, 'not again the same week');
    assert.equal(mails.length, before, 'alerts are not repeated within a week either');
    assert.equal(reportSettings(db).last_sent_week, '2026-12-07');
  });
});

describe('customer lists for Meta', () => {
  test('builds the lists from sold orders and hashes contacts the way Meta matches them', async () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', '2026-01-01T00:00:00.000Z')").run();
    importWooOrders(
      db,
      [
        order({ email: 'repeat@example.com', phone: '98470 12345', date_created_gmt: '2026-06-01T08:00:00' }),
        order({ email: 'Repeat@Example.com ', date_created_gmt: '2026-11-20T08:00:00' }),
        order({ email: 'old@example.com', date_created_gmt: '2026-03-01T08:00:00' }),
        order({ email: 'cancelled@example.com', status: 'cancelled', transaction_id: '' }),
      ],
      NOW,
    );
    assert.equal(audienceMembers(db, 'all_buyers', '2026-12-05').length, 2);
    assert.deepEqual(audienceMembers(db, 'repeat_buyers', '2026-12-05').map((p) => p.email), ['repeat@example.com']);
    assert.deepEqual(audienceMembers(db, 'lapsed_buyers', '2026-12-05').map((p) => p.email), ['old@example.com']);

    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
    assert.deepEqual(hashPerson({ email: ' A@B.com ', phone: '+919847012345' }), [sha('a@b.com'), sha('919847012345')]);
    assert.deepEqual(hashPerson({ email: null, phone: null }), ['', '']);

    const calls: [string, Record<string, unknown>][] = [];
    const post: MetaPost = async (path, body) => {
      calls.push([path, body]);
      return path.endsWith('/customaudiences') ? { id: body.subtype === 'LOOKALIKE' ? 'look1' : 'aud1' } : { num_received: 1 };
    };
    await assert.rejects(createLookalike(db, cfg, post), /Send "All buyers"/);
    assert.deepEqual(await sendAudience(db, cfg, post, 'all_buyers', NOW), { id: 'aud1', sent: 2 });
    assert.equal(calls[0][0], 'act_1/customaudiences');
    assert.equal(calls[1][0], 'aud1/usersreplace');
    const batch = calls[1][1] as { payload: { schema: string[]; data: string[][] }; session: { last_batch_flag: boolean } };
    assert.deepEqual(batch.payload.schema, ['EMAIL', 'PHONE']);
    assert.ok(batch.payload.data.every((row) => row.every((v) => v === '' || /^[0-9a-f]{64}$/.test(v))), 'only hashes leave the CRM');
    assert.equal(batch.session.last_batch_flag, true);

    calls.length = 0;
    await sendAudience(db, cfg, post, 'all_buyers', NOW);
    assert.deepEqual(calls.map((c) => c[0]), ['aud1/usersreplace'], 'the audience is made once');
    await createLookalike(db, cfg, post, NOW);
    const st = audienceStatus(db, '2026-12-05').find((a) => a.key === 'all_buyers')!;
    assert.deepEqual([st.audience_id, st.sent, st.lookalike_id], ['aud1', 2, 'look1']);
  });
});

describe('report and lists API', () => {
  const servers: Server[] = [];
  after(() => servers.forEach((s) => s.close()));

  test('saves who gets the report, sends a test and sends a list', async () => {
    const db = await setup();
    const mails: OutgoingEmail[] = [];
    const server = createApp(db, {
      requirePasswordForSync: false,
      metaGet: meta,
      metaPost: async (path) => (path.endsWith('/customaudiences') ? { id: 'aud9' } : {}),
      metaEnv: { META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: '1' },
      adsReportSender: async (m) => (mails.push(m), { id: 'x' }),
    }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/marketing`;
    const json = { 'content-type': 'application/json' };

    assert.equal((await fetch(`${base}/report/test`, { method: 'POST' })).status, 400, 'nobody to send to');
    assert.equal((await fetch(`${base}/report`, { method: 'PUT', headers: json, body: JSON.stringify({ enabled: true, emails: ['not an email'], phones: [], alerts: true }) })).status, 400);
    const saved = (await (await fetch(`${base}/report`, { method: 'PUT', headers: json, body: JSON.stringify({ enabled: true, emails: ['owner@example.com'], phones: [], alerts: false }) })).json()) as AdReportStatus;
    assert.equal(saved.enabled, true);
    assert.equal(saved.email_ready, true);

    const t = (await (await fetch(`${base}/report/test`, { method: 'POST' })).json()) as { sent: string[] };
    assert.deepEqual(t.sent, ['owner@example.com']);
    assert.equal(mails.length, 1);

    const lists = (await (await fetch(`${base}/audiences/all_buyers/send`, { method: 'POST' })).json()) as AudienceStatus[];
    assert.equal(lists.find((a) => a.key === 'all_buyers')!.audience_id, 'aud9');
    assert.equal((await fetch(`${base}/audiences/everyone/send`, { method: 'POST' })).status, 404);
  });
});

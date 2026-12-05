import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openDb, type Db } from './db.ts';
import { createApp } from './app.ts';
import { readAttribution } from './attribution.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { metaAdsConfigFromEnv, pickAction, syncMetaAds, type MetaGet } from './meta-ads.ts';
import { adBursts, marketingOverview } from './marketing.ts';
import { metaAdsStatus } from './meta-ads.ts';
import type { MarketingOverview } from '../shared/marketing.ts';

const attr = (o: Record<string, string>) => Object.entries(o).map(([k, value]) => ({ key: `_wc_order_attribution_${k}`, value }));

describe('order attribution', () => {
  test('reads the channel and UTM tags WooCommerce records', () => {
    assert.equal(readAttribution([]), null, 'nothing recorded');
    assert.deepEqual(
      readAttribution(attr({ source_type: 'utm', utm_source: 'meta', utm_medium: 'paid', utm_campaign: '120200001', utm_term: '120200002', utm_content: '120200003' })),
      { channel: 'meta_ads', source: 'meta', medium: 'paid', campaign: '120200001', term: '120200002', content: '120200003' },
    );
    assert.equal(readAttribution(attr({ source_type: 'utm', utm_source: 'facebook', utm_medium: 'cpc' }))?.channel, 'meta_ads');
    assert.equal(readAttribution(attr({ source_type: 'referral', referrer: 'https://l.instagram.com/' }))?.channel, 'meta_organic', 'a bio link is not an ad');
    assert.equal(readAttribution(attr({ source_type: 'referral', referrer: 'https://m.facebook.com/', session_entry: 'https://shop.example/?fbclid=abc' }))?.channel, 'meta_organic', 'fbclid alone is not an ad');
    assert.equal(readAttribution(attr({ source_type: 'organic', referrer: 'https://www.google.com/', session_entry: 'https://shop.example/?gclid=x' }))?.channel, 'google_ads');
    assert.equal(readAttribution(attr({ source_type: 'organic', referrer: 'https://www.google.com/' }))?.channel, 'google_organic');
    assert.equal(readAttribution(attr({ source_type: 'utm', utm_source: 'crm', utm_medium: 'email' }))?.channel, 'email');
    assert.equal(readAttribution(attr({ source_type: 'typein' }))?.channel, 'direct');
  });
});

// ---------- fake Meta Marketing API ----------

function fakeMeta(insights: Record<string, unknown>[]): { get: MetaGet; calls: string[] } {
  const calls: string[] = [];
  const get: MetaGet = async (path) => {
    calls.push(path);
    if (path.startsWith('act_1?')) return { name: 'Kochin Jerky', currency: 'INR', timezone_name: 'Asia/Kolkata' };
    if (path.startsWith('act_1/campaigns'))
      return { data: [{ id: 'c1', name: 'Beef jerky – sales', effective_status: 'ACTIVE', objective: 'OUTCOME_SALES', daily_budget: '50000' }] };
    if (path.startsWith('act_1/adsets')) return { data: [{ id: 's1', name: 'Kerala 25-45', campaign_id: 'c1', effective_status: 'ACTIVE' }] };
    if (path.startsWith('act_1/ads'))
      return {
        data: [
          { id: 'a1', name: 'Smoky video', adset_id: 's1', campaign_id: 'c1', effective_status: 'ACTIVE', creative: { thumbnail_url: 'https://scontent.example/a1.jpg', body: 'Real smoked beef' } },
          { id: 'a2', name: 'Static pack shot', adset_id: 's1', campaign_id: 'c1', effective_status: 'PAUSED', creative: {} },
        ],
      };
    if (path.startsWith('act_1/insights')) {
      const range = JSON.parse(decodeURIComponent(/time_range=([^&]+)/.exec(path)![1])) as { since: string; until: string };
      return { data: insights.filter((r) => (r.date_start as string) >= range.since && (r.date_start as string) <= range.until) };
    }
    throw new Error(`unexpected ${path}`);
  };
  return { get, calls };
}

const cfg = metaAdsConfigFromEnv({ META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: 'act_1' }).cfg!;
const NOW = new Date('2026-12-05T06:00:00Z');
const purchase = (n: number, v: number) => ({ actions: [{ action_type: 'omni_purchase', value: String(n) }, { action_type: 'purchase', value: String(n) }], action_values: [{ action_type: 'omni_purchase', value: String(v) }] });

const INSIGHTS = [
  { ad_id: 'a1', ad_name: 'Smoky video', adset_id: 's1', campaign_id: 'c1', date_start: '2026-12-01', spend: '400', impressions: '10000', reach: '8000', inline_link_clicks: '120', ...purchase(2, 1200) },
  { ad_id: 'a2', ad_name: 'Static pack shot', adset_id: 's1', campaign_id: 'c1', date_start: '2026-12-01', spend: '300', impressions: '9000', reach: '7000', inline_link_clicks: '40' },
  // An ad deleted since: only in the results, with its names.
  { ad_id: 'a9', ad_name: 'Old offer', adset_id: 's9', adset_name: 'Old set', campaign_id: 'c9', campaign_name: 'Diwali 2025', date_start: '2025-10-20', spend: '900', impressions: '20000', reach: '15000', inline_link_clicks: '200' },
];

let wooId = 5000;
const order = (meta: { key: string; value: string }[], over: Partial<WooOrderFull> = {}): WooOrderFull => ({
  id: wooId++,
  status: 'processing',
  currency: 'INR',
  total: '600',
  date_created_gmt: '2026-12-01T08:00:00',
  payment_method: 'razorpay',
  transaction_id: 'pay_1',
  billing: { first_name: 'Asha', last_name: 'Test', email: `a${wooId}@example.com`, phone: '98470 12345' },
  line_items: [],
  meta_data: meta,
  ...over,
});

describe('Meta ads', () => {
  test('counts purchases once, preferring the combined figure', () => {
    assert.equal(pickAction(purchase(3, 900).actions, ['omni_purchase', 'purchase']), 3);
    assert.equal(pickAction(undefined, ['purchase']), 0);
  });

  test('syncs the account, then matches store orders to the ads that brought them', async () => {
    const db: Db = openDb(':memory:');
    const fake = fakeMeta(INSIGHTS);
    await syncMetaAds(db, cfg, fake.get, NOW);
    const firstWindows = fake.calls.filter((c) => c.includes('/insights')).length;
    assert.ok(firstWindows > 20, 'first sync reads about two years, 30 days at a time');

    const c1 = db.prepare("SELECT daily_budget FROM ad_objects WHERE id = 'c1'").get() as { daily_budget: number };
    assert.equal(c1.daily_budget, 500, 'Meta budgets are in paise');
    assert.ok(db.prepare("SELECT 1 FROM ad_objects WHERE id = 'c9' AND name = 'Diwali 2025'").get(), 'deleted campaigns keep their names');

    // Later syncs only re-read the last week.
    fake.calls.length = 0;
    await syncMetaAds(db, cfg, fake.get, NOW);
    assert.equal(fake.calls.filter((c) => c.includes('/insights')).length, 1);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM ad_daily").get() as { n: number }).n, 3, 'no duplicates after re-reading');

    const live = new Date('2026-11-01T00:00:00Z');
    db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', ?)").run(live.toISOString());
    importWooOrders(
      db,
      [
        order(attr({ source_type: 'utm', utm_source: 'meta', utm_medium: 'paid', utm_campaign: 'c1', utm_term: 's1', utm_content: 'a1' }), { total: '700' }),
        order(attr({ source_type: 'utm', utm_source: 'facebook', utm_medium: 'paid', utm_campaign: 'Beef jerky – sales' }), { total: '500' }),
        order(attr({ source_type: 'utm', utm_source: 'meta', utm_medium: 'paid', utm_campaign: 'something else' }), { total: '300' }),
        order(attr({ source_type: 'utm', utm_source: 'meta', utm_medium: 'paid', utm_content: 'a1' }), { total: '999', status: 'cancelled' }),
        order(attr({ source_type: 'typein' }), { total: '250' }),
        order([], { total: '100' }),
      ],
      NOW,
    );

    const o = marketingOverview(db, '2026-11-06', '2026-12-05', metaAdsStatus(db, cfg, []));
    assert.equal(o.totals.spend, 700);
    assert.equal(o.totals.platform_purchases, 2);
    assert.equal(o.totals.store_orders, 3, 'cancelled orders do not count');
    assert.equal(o.totals.store_revenue, 1500);
    assert.equal(o.unmatched_meta_orders, 1);

    const camp = o.campaigns.find((c) => c.id === 'c1')!;
    assert.equal(camp.store_revenue, 1200, 'matched by ad id and by campaign name');
    const ad = camp.children[0].children.find((a) => a.id === 'a1')!;
    assert.equal(ad.store_orders, 1);
    assert.equal(ad.thumbnail_url, 'https://scontent.example/a1.jpg');
    assert.ok(!o.campaigns.some((c) => c.id === 'c9'), 'nothing spent in this period');

    assert.equal(o.days.length, 30);
    assert.equal(o.days.find((d) => d.date === '2026-12-01')!.store_revenue, 1500);
    assert.equal(o.website_orders, 5);
    assert.equal(o.attributed_orders, 4);
    assert.deepEqual(o.channels.find((c) => c.channel === 'direct'), { channel: 'direct', orders: 1, revenue: 250 });
  });
});

describe('past ad bursts', () => {
  test('compares store sales while each campaign ran with the two weeks before', async () => {
    const db = openDb(':memory:');
    await syncMetaAds(db, cfg, fakeMeta(INSIGHTS).get, NOW);
    db.prepare(
      `INSERT INTO leads (id, first_name, last_name, email, company, source, stage, owner, created_at, updated_at, stage_changed_at)
       VALUES (1, 'A', 'B', 'a@example.com', 'Individual', 'website', 'won', 'x', '2025-01-01', '2025-01-01', '2025-01-01')`,
    ).run();
    const sale = db.prepare("INSERT INTO store_orders (source, order_id, lead_id, number, status, total, currency, created_at) VALUES ('woocommerce', ?, 1, ?, ?, ?, 'INR', ?)");
    let id = 1;
    sale.run(id++, 'n', 'completed', 500, '2025-10-10T06:00:00.000Z'); // 10 days before the Diwali run
    sale.run(id++, 'n', 'completed', 800, '2025-10-21T06:00:00.000Z'); // during
    sale.run(id++, 'n', 'processing', 900, '2025-10-23T06:00:00.000Z'); // within 3 days after
    sale.run(id++, 'n', 'cancelled', 999, '2025-10-21T06:00:00.000Z'); // not a sale
    sale.run(id++, 'n', 'completed', 300, '2026-11-20T06:00:00.000Z'); // a quiet day

    const { bursts, with_without } = adBursts(db, '2026-12-05');
    const diwali = bursts.find((b) => b.campaign_id === 'c9')!;
    assert.deepEqual(
      { start: diwali.start, end: diwali.end, during: diwali.during_orders, revenue: diwali.during_revenue, before: diwali.before_orders, overlaps: diwali.overlaps },
      { start: '2025-10-20', end: '2025-10-20', during: 2, revenue: 1700, before: 1, overlaps: false },
    );
    assert.equal(diwali.during_days, 4);
    assert.equal(bursts[0].campaign_id, 'c1', 'newest first');
    assert.equal(with_without!.since, '2025-10-20');
    assert.equal(with_without!.ad_days, 8, 'each ad day and the 3 days after');
    assert.equal(with_without!.ad_day_orders, 2);
    assert.equal(with_without!.quiet_day_orders, 1);
  });
});

describe('marketing API', () => {
  const servers: Server[] = [];
  after(() => servers.forEach((s) => s.close()));

  test('reports the connection and serves the overview', async () => {
    const db = openDb(':memory:');
    const fake = fakeMeta(INSIGHTS);
    const server = createApp(db, { requirePasswordForSync: false, metaGet: fake.get, metaEnv: { META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: '1' } }).listen(0);
    servers.push(server);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/marketing`;

    const synced = (await (await fetch(`${base}/meta/sync`, { method: 'POST' })).json()) as { connected: boolean; account_name: string; last_sync_at: string };
    assert.equal(synced.connected, true);
    assert.equal(synced.account_name, 'Kochin Jerky');
    assert.ok(synced.last_sync_at);

    const res = await fetch(`${base}/overview?from=2025-10-01&to=2026-12-05`);
    const o = (await res.json()) as MarketingOverview;
    assert.equal(o.totals.spend, 1600);
    assert.equal((await fetch(`${base}/overview?from=2026-12-05&to=2026-12-01`)).status, 400);

    const off = createApp(openDb(':memory:'), { metaEnv: {} }).listen(0);
    servers.push(off);
    await new Promise((r) => off.once('listening', r));
    const offBase = `http://127.0.0.1:${(off.address() as AddressInfo).port}/api/marketing`;
    const st = (await (await fetch(`${offBase}/status`)).json()) as { connected: boolean; missing: string[] };
    assert.deepEqual(st, { ...st, connected: false, missing: ['META_ADS_TOKEN', 'META_AD_ACCOUNT_ID'] });
    assert.equal((await fetch(`${offBase}/meta/sync`, { method: 'POST' })).status, 400);
  });
});

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { readAttribution } from './attribution.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { googleAdsConfigFromEnv, googleAdsStatus, googleProblem, httpGoogleSearch, syncGoogleAds, type GoogleSearch } from './google-ads.ts';
import { marketingOverview } from './marketing.ts';

const ENV = {
  GOOGLE_ADS_DEVELOPER_TOKEN: 'dev',
  GOOGLE_ADS_CLIENT_ID: 'cid',
  GOOGLE_ADS_CLIENT_SECRET: 'sec',
  GOOGLE_ADS_REFRESH_TOKEN: 'ref',
  GOOGLE_ADS_CUSTOMER_ID: '123-456-7890',
  GOOGLE_ADS_LOGIN_CUSTOMER_ID: '729-213-2403',
};
const cfg = googleAdsConfigFromEnv(ENV).cfg!;
const NOW = new Date('2026-12-15T06:00:00Z');
const attr = (o: Record<string, string>) => Object.entries(o).map(([key, value]) => ({ key: `_wc_order_attribution_${key}`, value }));
let wooId = 8000;
const order = (meta: { key: string; value: string }[], total: string): WooOrderFull => ({
  id: wooId++, status: 'processing', currency: 'INR', total, date_created_gmt: '2026-12-10T08:00:00', payment_method: 'razorpay', transaction_id: `p${wooId}`,
  billing: { first_name: 'Sample', email: `g${wooId}@example.com`, phone: '98470 00000' }, line_items: [], meta_data: meta,
});

/** A fake Google: one account, two campaigns, results on two days. */
function fakeGoogle() {
  const queries: string[] = [];
  const search: GoogleSearch = async (q) => {
    queries.push(q);
    if (q.includes('FROM customer')) return [{ customer: { descriptiveName: 'Kochin Jerky', currencyCode: 'INR', timeZone: 'Asia/Kolkata', finalUrlSuffix: 'utm_source=google&utm_medium=cpc&utm_campaign={campaignid}' } }];
    if (q.includes('segments.date'))
      return [
        { campaign: { id: '111' }, segments: { date: '2026-12-10' }, metrics: { costMicros: '450000000', impressions: '900', clicks: '30', conversions: 2, conversionsValue: 1200 } },
        { campaign: { id: '222' }, segments: { date: '2026-12-11' }, metrics: { costMicros: '120000000', impressions: '400', clicks: '9', conversions: 0, conversionsValue: 0 } },
      ];
    return [
      { campaign: { id: '111', name: 'Search – jerky', status: 'ENABLED', advertisingChannelType: 'SEARCH' }, campaignBudget: { amountMicros: '500000000' } },
      { campaign: { id: '222', name: 'PMax', status: 'PAUSED', advertisingChannelType: 'PERFORMANCE_MAX' } },
    ];
  };
  return { queries, search };
}

describe('Google ads', () => {
  test('needs every setting and accepts numbers with dashes', () => {
    assert.deepEqual(googleAdsConfigFromEnv({}).missing.length, 5);
    assert.equal(cfg.customerId, '1234567890');
    assert.equal(cfg.loginCustomerId, '7292132403');
    assert.match(googleAdsConfigFromEnv({ ...ENV, GOOGLE_ADS_CUSTOMER_ID: '12345' }).missing[0], /10 digits/);
  });

  test('syncs campaigns and results, then matches store orders by campaign id', async () => {
    const db = openDb(':memory:');
    const g = fakeGoogle();
    await syncGoogleAds(db, cfg, g.search, NOW);
    const first = g.queries.filter((q) => q.includes('segments.date')).length;
    assert.ok(first >= 4, 'first sync reads about two years, 180 days at a time');
    const c = db.prepare("SELECT status, daily_budget, url_tags FROM ad_objects WHERE platform = 'google' AND id = '111'").get() as { status: string; daily_budget: number; url_tags: string };
    assert.equal(c.status, 'ACTIVE');
    assert.equal(c.daily_budget, 500, 'budgets come in micros');
    assert.match(c.url_tags, /utm_campaign/, 'the account suffix counts as tracking');

    g.queries.length = 0;
    await syncGoogleAds(db, cfg, g.search, NOW);
    assert.equal(g.queries.filter((q) => q.includes('segments.date')).length, 1, 'later syncs read the last two weeks');
    assert.equal((db.prepare("SELECT COUNT(*) n FROM ad_daily WHERE platform = 'google'").get() as { n: number }).n, 2, 'no duplicates');

    db.prepare("INSERT INTO settings (key, value) VALUES ('orders_go_live', '2026-11-01T00:00:00.000Z')").run();
    const google = attr({ source_type: 'utm', utm_source: 'google', utm_medium: 'cpc', utm_campaign: '111', utm_term: '999', utm_content: '777' });
    assert.equal(readAttribution(google)?.channel, 'google_ads');
    importWooOrders(db, [order(google, '640'), order(attr({ source_type: 'utm', utm_source: 'meta', utm_medium: 'paid', utm_campaign: '111' }), '300')]);

    const o = marketingOverview(db, '2026-12-01', '2026-12-15', googleAdsStatus(db, cfg, []), { platform: 'google', today: '2026-12-15' });
    assert.equal(o.platform, 'google');
    assert.equal(o.totals.spend, 570);
    assert.equal(o.totals.store_orders, 1, 'only the Google order counts');
    const top = o.campaigns[0];
    assert.equal(top.name, 'Search – jerky');
    assert.equal(top.store_revenue, 640);
    assert.equal(top.platform_purchases, 2);
    assert.ok(top.tracked);
    assert.deepEqual(o.alerts, []);
    assert.equal(o.analysis, null);

    const meta = marketingOverview(db, '2026-12-01', '2026-12-15', googleAdsStatus(db, cfg, []), { today: '2026-12-15' });
    assert.equal(meta.totals.spend, 0, 'Google spend stays out of the Meta view');
  });

  test('talks to Google with the right headers, pages through, and explains errors', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    let page = 0;
    const fake = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      if (url.includes('oauth2')) return Response.json({ access_token: 'at', expires_in: 3600 });
      page++;
      return Response.json(page === 1 ? { results: [{ a: 1 }], nextPageToken: 'n' } : { results: [{ a: 2 }] });
    }) as typeof fetch;
    const rows = await httpGoogleSearch(cfg, fake)('SELECT customer.id FROM customer');
    assert.equal(rows.length, 2);
    assert.equal(calls.filter((c) => c.url.includes('oauth2')).length, 1, 'the access token is reused');
    const q = calls.find((c) => c.url.includes('googleAds:search'))!;
    assert.match(q.url, /\/v26\/customers\/1234567890\/googleAds:search$/);
    assert.equal(q.headers['developer-token'], 'dev');
    assert.equal(q.headers['login-customer-id'], '7292132403');

    const bad = (async (url: string) =>
      url.includes('oauth2') ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : Response.json({})) as typeof fetch;
    await assert.rejects(httpGoogleSearch(cfg, bad)('x'), /sign-in has expired/);

    assert.match(
      googleProblem(403, { error: { message: 'x', details: [{ errors: [{ message: 'y', errorCode: { authorizationError: 'DEVELOPER_TOKEN_NOT_APPROVED' } }] }] } }),
      /test accounts/,
    );
    assert.match(googleProblem(403, { error: { details: [{ errors: [{ errorCode: { authorizationError: 'USER_PERMISSION_DENIED' } }] }] } }), /LOGIN_CUSTOMER_ID/);
  });

  test('a failed sync is kept for the page', async () => {
    const db = openDb(':memory:');
    await assert.rejects(syncGoogleAds(db, cfg, async () => { throw new Error('Google Ads: boom'); }, NOW));
    assert.equal(googleAdsStatus(db, cfg, []).last_sync_error, 'Google Ads: boom');
  });
});

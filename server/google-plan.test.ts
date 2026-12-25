import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting, type Db } from './db.ts';
import type { GoogleMutate, GoogleSearch } from './google-ads.ts';
import { purchaseTracking } from './google-insights.ts';
import { createInGoogle, createGoogleTest, addGoogleAd } from './google-tests.ts';
import { blockSearches, buyingKeywords, cleanPincode, confirmPurchase, draftFromPlan, googlePlan, KEEP_AWAY, planAds, resolvePincodes, setAreaTier } from './google-plan.ts';
import { stateName } from './audience.ts';
import { INDIA_STATES, indiaPoint, mapState } from '../shared/india-map.ts';
import { GOOGLE_LIMITS } from '../shared/google-tests.ts';

const cfg = { customerId: '1234567890' };
const NOW = new Date('2026-12-25T06:00:00Z');
const TODAY = '2026-12-25';

let n = 0;
function sell(db: Db, o: { pin?: string | null; state?: string; total?: number; product?: string; channel?: string; attr?: string; pay?: string; stage?: string }) {
  n++;
  const at = '2026-12-10T14:00:00.000Z'; // 7:30 pm in India
  const r = db
    .prepare(
      `INSERT INTO orders (channel, number, customer_name, email, city, state, postcode, stage, payment_status, total, shipping_total, placed_at, created_at, updated_at, attr_channel)
       VALUES (?, ?, 'Sample', ?, 'Bengaluru', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    )
    .run(o.channel ?? 'website', `T${n}`, `t${n}@example.com`, o.state ?? 'KA', o.pin === undefined ? '560038' : o.pin, o.stage ?? 'delivered', o.pay ?? 'paid', o.total ?? 600, at, at, at, o.attr ?? null);
  db.prepare("INSERT INTO order_items (order_id, sku, name, quantity, unit_price, line_total) VALUES (?, 'X', ?, 1, ?, ?)").run(r.lastInsertRowid, o.product ?? 'Flaming Hot Beef Jerky 50g', o.total ?? 600, o.total ?? 600);
}
type Action = { name?: string; category?: string; status?: string; primary?: boolean; recent?: number };
function google(db: Db, actions: Action[], campaigns: Record<string, unknown>[] = []) {
  setSetting(db, 'google_insights_at', NOW.toISOString());
  setSetting(db, 'google_insights_state', JSON.stringify({
    conversion_actions: actions.map((a, i) => ({ id: String(i), name: 'Purchase', category: 'PURCHASE', status: 'ENABLED', type: 'WEBPAGE', primary: true, recent: 0, ...a })),
    campaigns, auto_tagging: true, final_url_suffix: 'utm_campaign={campaignid}',
  }));
}
const spend = (db: Db, platform: string, rupees: number, clicks: number) => db.prepare("INSERT INTO ad_daily (platform, ad_id, date, spend, impressions, reach, link_clicks) VALUES (?, 'c1', '2026-12-20', ?, 1000, 0, ?)").run(platform, rupees, clicks);
const term = (db: Db, t: string, cost: number, conversions = 0) => db.prepare("INSERT INTO google_insights (kind, key, label, extra, spend, impressions, clicks, conversions) VALUES ('search_term', ?, ?, '{\"status\":\"NONE\"}', ?, 100, 40, ?)").run(t, t, cost, conversions);
const places: GoogleSearch = async (q) => {
  if (q.includes("'Postal Code'")) return q.includes("'560038'") ? [{ geoTargetConstant: { id: '9060001', name: '560038' } }] : [];
  return [{ geoTargetConstant: { id: '20453', name: 'Karnataka' } }, { geoTargetConstant: { id: '20465', name: 'Kerala' } }];
};
function fakeMutate() {
  const calls: Record<string, unknown>[][] = [];
  const mutate: GoogleMutate = async (ops) => {
    calls.push(structuredClone(ops));
    return ops.map((o) => ('campaignOperation' in o ? { campaignResult: { resourceName: 'customers/1/campaigns/900' } } : 'adGroupOperation' in o ? { adGroupResult: { resourceName: 'customers/1/adGroups/700' } } : 'adGroupAdOperation' in o ? { adGroupAdResult: { resourceName: 'customers/1/adGroupAds/700~8' } } : {}));
  };
  return { calls, mutate };
}

describe('Google planner', () => {
  test('an empty shop gets safe defaults, never invented findings', () => {
    const p = googlePlan(openDb(':memory:'), { connected: false }, TODAY);
    assert.equal(p.tracking, 'unknown');
    assert.equal(p.ready, 0);
    assert.equal(p.settings.goal.value, 'clicks');
    assert.equal(p.settings.where.value, 'india');
    assert.deepEqual(p.settings.skip_incomes.value, []);
    assert.equal(p.math.break_even, null);
    assert.deepEqual(p.findings.map((f) => f.id), ['unread']);
  });

  test('purchase tracking: every state, and a test order proves it', () => {
    const db = openDb(':memory:');
    assert.equal(purchaseTracking(db), 'unknown');
    google(db, []);
    assert.equal(purchaseTracking(db), 'missing');
    google(db, [{ primary: false }]);
    assert.equal(purchaseTracking(db), 'secondary');
    google(db, [{}]);
    assert.equal(purchaseTracking(db), 'silent');
    confirmPurchase(db, true);
    assert.equal(purchaseTracking(db), 'ready');
    confirmPurchase(db, false);
    google(db, [{ recent: 3 }]);
    assert.equal(purchaseTracking(db), 'ready');
    // Taking the purchase action away undoes a confirmation.
    confirmPurchase(db, true);
    google(db, [{ category: 'PAGE_VIEW' }]);
    assert.equal(purchaseTracking(db), 'missing');
  });

  test('buyers: products, pincodes and areas, only from real online sales', () => {
    const db = openDb(':memory:');
    sell(db, { pin: '560 038' });
    sell(db, { pin: '560038', product: 'flaming hot beef jerky 50g' });
    sell(db, { pin: '695001', state: 'Kerala', product: 'Original Chicken Jerky 50g', total: 300 });
    sell(db, { pin: '12' });
    sell(db, { pay: 'refunded' });
    sell(db, { stage: 'cancelled' });
    sell(db, { channel: 'offline_retail' });
    const b = googlePlan(db, { connected: true }, TODAY).buyers;
    assert.equal(b.orders, 4);
    assert.equal(b.products[0].orders, 3, 'names that differ only in capitals are one product');
    assert.equal(b.hours[19], 4);
    assert.deepEqual(b.pincodes.map((p) => [p.pincode, p.orders, p.tier, p.tier_by]), [['560038', 2, 'high', 'estimate'], ['695001', 1, 'unset', null]]);
    setAreaTier(db, '560038', 'low');
    assert.deepEqual(googlePlan(db, { connected: true }, TODAY).buyers.pincodes[0].tier_by, 'you');
    setAreaTier(db, '560038', null);
    assert.equal(googlePlan(db, { connected: true }, TODAY).buyers.pincodes[0].tier, 'high');
    assert.equal(cleanPincode('012345'), null);
  });

  test('the map: states as drawn, their best seller, and pincodes placed inside India', () => {
    const db = openDb(':memory:');
    sell(db, { state: 'KA' });
    sell(db, { state: 'karnataka', product: 'Ghost Jerky' });
    sell(db, { state: 'Karnataka', product: 'ghost jerky' });
    sell(db, { state: 'DD', pin: '999999' });
    sell(db, { state: '' });
    db.prepare("INSERT INTO ad_audience (platform, breakdown, seg_a, seg_b, month, spend) VALUES ('meta', 'region', 'Goa', '', '2026-12', 90)").run();
    const b = googlePlan(db, { connected: true }, TODAY).buyers;
    assert.deepEqual(b.map.map((s) => [s.name, s.orders, s.meta_spend]), [['Karnataka', 3, 0], ['Dadra and Nagar Haveli and Daman and Diu', 1, 0], ['Goa', 0, 90]]);
    assert.equal(b.map[0].top_product!.toLowerCase(), 'ghost jerky');
    const drawn = new Set(INDIA_STATES.map((s) => s.name));
    assert.equal(drawn.size, 36);
    for (const code of ['AN', 'AP', 'AR', 'AS', 'BR', 'CH', 'CT', 'DD', 'DL', 'DN', 'GA', 'GJ', 'HP', 'HR', 'JH', 'JK', 'KA', 'KL', 'LA', 'LD', 'MH', 'ML', 'MN', 'MP', 'MZ', 'NL', 'OR', 'PB', 'PY', 'RJ', 'SK', 'TG', 'TN', 'TR', 'UK', 'UP', 'WB'])
      assert.ok(drawn.has(mapState(stateName(code)!)), code);
    const pin = b.pincodes.find((p) => p.pincode === '560038')!;
    const [x, y] = indiaPoint(pin.lat!, pin.lng!);
    const [l, t, r, bottom] = INDIA_STATES.find((s) => s.name === 'Karnataka')!.box;
    assert.ok(x > l && x < r && y > t && y < bottom);
    assert.equal(b.pincodes.find((p) => p.pincode === '999999')!.lat, null);
  });

  test('income is used only once most orders are sorted, and not when low income areas buy', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 20; i++) sell(db, { pin: '560038' });
    for (let i = 0; i < 6; i++) sell(db, { pin: '695001' });
    const skip = () => googlePlan(db, { connected: true }, TODAY).settings.skip_incomes.value;
    assert.deepEqual(skip(), [], '6 of 26 unsorted');
    setAreaTier(db, '695001', 'mid');
    assert.deepEqual(skip(), ['INCOME_RANGE_0_50']);
    setAreaTier(db, '560038', 'low');
    assert.deepEqual(skip(), []);
  });

  test('a click is worth break-even times orders per click', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 10; i++) sell(db, { attr: 'meta_ads' });
    spend(db, 'meta', 2000, 500);
    const p = googlePlan(db, { connected: true }, TODAY);
    assert.equal(p.math.rate_from, 'meta');
    assert.equal(p.math.rate, 0.02);
    assert.equal(p.math.affordable_cpc, p.math.break_even! * 0.02);
    assert.ok(p.settings.daily_budget.value >= 200 && p.settings.daily_budget.value <= 1000);
  });

  test('says why: no tracking, paying for clicks, other goals, and not enough spent to judge', () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 10; i++) sell(db, {});
    spend(db, 'google', 150, 30);
    const camp = { id: '1', name: 'Pics', channel: 'DEMAND_GEN', bidding: 'TARGET_SPEND', spend: 150, conversions: 0, shown: null, lost_budget: null, lost_rank: null };
    google(db, [{ category: 'PAGE_VIEW', name: 'Page view' }], [camp]);
    const f = googlePlan(db, { connected: true }, TODAY).findings;
    assert.equal(f[0].id, 'tracking');
    assert.equal(f[0].level, 'stop');
    for (const id of ['bidding', 'goals', 'feeds', 'early']) assert.ok(f.some((x) => x.id === id), id);
    assert.ok(!f.some((x) => x.id === 'none'), "doesn't blame Google while it is too early");
  });

  test('keywords follow what sells, and never fight the words kept away from', () => {
    const k = buyingKeywords(['Original Chicken Jerky', 'Beef Jerky'], ['beef jerky for trekking', 'dog jerky treats'], KEEP_AWAY);
    assert.equal(k[0], 'beef jerky for trekking');
    assert.equal(k[1], 'chicken jerky');
    assert.ok(k.includes('buy beef jerky'));
    assert.ok(!k.some((x) => /\bdog\b/.test(x)));
  });

  test('both ads fit Google, whatever the best seller is called', () => {
    for (const lead of [null, 'Flaming Hot Beef Jerky 50g', 'A very long product name that can never fit in a headline at all'])
      for (const a of planAds({ lead_product: { value: lead, why: '', from: 'data' }, keywords: { value: ['chicken jerky'], why: '', from: 'data' } })) {
        assert.ok(a.headlines.length >= GOOGLE_LIMITS.minHeadlines && a.headlines.every((h) => h.length <= 30));
        assert.ok(a.descriptions.length >= 2 && a.descriptions.every((d) => d.length <= 90));
        assert.ok(a.path1!.length <= 15);
      }
  });

  test('one press makes a draft; sales bidding reaches Google with places, words and incomes', async () => {
    const db = openDb(':memory:');
    for (let i = 0; i < 25; i++) sell(db, {});
    google(db, [{ recent: 20 }]);
    const { test: t } = await draftFromPlan(db, places, {}, NOW);
    assert.equal(t.status, 'draft');
    assert.equal(t.ads.length, 2);
    assert.equal(t.bidding, 'sales');
    assert.deepEqual(t.locations, [{ id: '20453', name: 'Karnataka' }]);
    assert.ok(t.target_cpa! > 0);
    const m = fakeMutate();
    await createInGoogle(db, cfg, m.mutate, t.id, NOW);
    const ops = m.calls[0];
    const camp = (ops.find((o) => 'campaignOperation' in o)!.campaignOperation as { create: Record<string, unknown> }).create;
    assert.equal(camp.status, 'PAUSED');
    assert.deepEqual(camp.maximizeConversions, { targetCpaMicros: String(t.target_cpa! * 1_000_000) });
    assert.equal(camp.manualCpc, undefined);
    assert.deepEqual(camp.geoTargetTypeSetting, { positiveGeoTargetType: 'PRESENCE' });
    const group = (ops.find((o) => 'adGroupOperation' in o)!.adGroupOperation as { create: Record<string, unknown> }).create;
    assert.equal(group.cpcBidMicros, undefined);
    const text = JSON.stringify(ops);
    assert.match(text, /"negative":true,"keyword":\{"text":"dog","matchType":"PHRASE"\}/);
    assert.match(text, /"negative":true,"incomeRange":\{"type":"INCOME_RANGE_0_50"\}/);
  });

  test('without proof of purchases, sales bidding is refused and nothing goes to Google', async () => {
    const db = openDb(':memory:');
    google(db, [{}]);
    await assert.rejects(draftFromPlan(db, places, { goal: 'sales' }, NOW), /proven/);
    const t = createGoogleTest(db, { name: 'By hand', bidding: 'sales', daily_budget: 300, max_cpc: 10, days: 14, start_date: TODAY, locations: [{ id: '2356', name: 'India' }], keywords: ['beef jerky'], link: 'https://example.com/', coupon_code: null });
    for (const a of planAds({ lead_product: { value: null, why: '', from: 'rule' }, keywords: { value: [], why: '', from: 'rule' } })) addGoogleAd(db, t.id, a);
    const m = fakeMutate();
    await assert.rejects(createInGoogle(db, cfg, m.mutate, t.id, NOW), /told about purchases/);
    assert.equal(m.calls.length, 0);
  });

  test('pincodes: names what Google does not know, and asks only once', async () => {
    const db = openDb(':memory:');
    let asked = 0;
    const search: GoogleSearch = async (q) => (asked++, places(q));
    assert.deepEqual(await resolvePincodes(db, search, ['560038', '695001']), { places: [{ id: '9060001', name: '560038' }], missing: ['695001'] });
    await resolvePincodes(db, search, ['560038']);
    assert.equal(asked, 1);
  });

  test('blocks only searches the app judged wasted, and shows them as blocked at once', async () => {
    const db = openDb(':memory:');
    google(db, [{ recent: 1 }]);
    db.prepare("INSERT INTO ad_objects (platform, id, level, campaign_id, name, status, objective, updated_at) VALUES ('google', '55', 'campaign', '55', 'S', 'ACTIVE', 'SEARCH', '')").run();
    db.prepare("INSERT INTO ad_objects (platform, id, level, campaign_id, name, status, objective, updated_at) VALUES ('google', '56', 'campaign', '56', 'D', 'ACTIVE', 'DEMAND_GEN', '')").run();
    term(db, 'dog chew sticks', 900);
    term(db, 'beef jerky', 20, 1);
    const m = fakeMutate();
    await assert.rejects(blockSearches(db, cfg, m.mutate, ['beef jerky']), /can't|None/);
    assert.deepEqual(await blockSearches(db, cfg, m.mutate, ['dog chew sticks', 'beef jerky']), { blocked: 1, campaigns: 1 });
    assert.equal(m.calls[0].length, 1);
    assert.deepEqual(googlePlan(db, { connected: true }, TODAY).block.terms, []);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM ad_actions WHERE action = 'block' AND ok = 1").get() as { n: number }).n, 1);
  });
});

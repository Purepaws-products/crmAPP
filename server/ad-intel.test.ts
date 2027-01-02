import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { audienceIntel, claudeIdeas, ideaList, incomeMap, performance, periodLabel, periodStart } from './ad-intel.ts';
import { importWooOrders } from './order-sync.ts';
import type { MetaAdsStatus } from '../shared/marketing.ts';

const off: MetaAdsStatus = { connected: false, missing: [], account_id: null, account_name: null, currency: null, last_sync_at: null, last_sync_error: null, running: false };
const status = { meta: off, google: off };
const TODAY = '2027-01-02';

const spend = (db: Db, platform: string, date: string, rupees: number) =>
  db.prepare('INSERT INTO ad_daily (platform, ad_id, date, spend, impressions, link_clicks) VALUES (?, ?, ?, ?, 1000, 20)').run(platform, `${platform}-1`, date, rupees);
const people = (db: Db, age: string, gender: string, month: string, clicks: number) =>
  db.prepare("INSERT INTO ad_audience (platform, breakdown, seg_a, seg_b, month, spend, impressions, clicks) VALUES ('meta', 'age_gender', ?, ?, ?, 500, 5000, ?)").run(age, gender, month, clicks);

function orders(db: Db, list: [state: string, pin: string, total: number][]) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('orders_go_live', '2026-01-01T00:00:00.000Z')").run();
  importWooOrders(
    db,
    list.map(([state, postcode, total], i) => ({
      id: 100 + i, status: 'processing', currency: 'INR', total: String(total), date_created_gmt: '2026-12-15T08:00:00', payment_method: 'razorpay', transaction_id: `p${i}`,
      billing: { first_name: 'A', email: `a${i}@x.com`, city: 'X', state, postcode, address_1: 'x' }, line_items: [], meta_data: [],
    })) as unknown as Parameters<typeof importWooOrders>[1],
  );
}

describe('ad insights', () => {
  test('periods: Monday weeks, calendar quarters, April-to-March years', () => {
    assert.equal(periodStart('week', '2027-01-02'), '2026-12-28');
    assert.equal(periodStart('quarter', '2026-11-20'), '2026-10-01');
    assert.equal(periodStart('year', '2027-01-02'), '2026-04-01');
    assert.equal(periodLabel('quarter', '2026-10-01'), 'Oct–Dec 26');
    assert.equal(periodLabel('year', '2026-04-01'), 'FY 2026-27');
  });

  test('adds spend and orders into each period, per platform', () => {
    const db = openDb(':memory:');
    spend(db, 'meta', '2026-12-15', 100);
    spend(db, 'meta', '2026-12-16', 50);
    spend(db, 'google', '2026-11-03', 70);
    orders(db, [['KL', '682030', 500]]);
    const p = performance(db, 'month', status, TODAY);
    assert.equal(p.periods.length, 12);
    const dec = p.periods.find((x) => x.start === '2026-12-01')!;
    assert.equal(dec.meta.spend, 150);
    assert.equal(dec.meta.clicks, 40);
    assert.equal(dec.all_orders, 1);
    assert.equal(p.periods.find((x) => x.start === '2026-11-01')!.google.spend, 70);
    assert.equal(p.periods.at(-1)!.partial, true);
    assert.equal(dec.partial, false);
    assert.equal(p.first_ad_day, '2026-11-03');
    assert.equal(performance(db, 'year', status, TODAY).periods.at(-1)!.meta.spend, 150);
    assert.equal(p.calendar.find((c) => c.date === '2026-12-15')!.orders, 1);
  });

  test('audience keeps to the months asked for and says what differs', () => {
    const db = openDb(':memory:');
    people(db, '25-34', 'male', '2026-12', 200);
    people(db, '45-54', 'female', '2026-12', 50);
    people(db, '18-24', 'male', '2025-01', 90);
    const a = audienceIntel(db, 3, TODAY);
    assert.equal(a.meta.people.length, 2);
    assert.match(a.patterns.join(' '), /Age: 25-34 clicks 4\.0× as often as 45-54/);
    assert.equal(audienceIntel(db, 0, TODAY).meta.people.length, 3);
  });

  test('the income map counts pincodes by level, and ideas follow the data', async () => {
    const db = openDb(':memory:');
    // 560038 (Indiranagar) is a built-in high estimate; 999999 has no level.
    orders(db, Array.from({ length: 24 }, (_, i): [string, string, number] => ['KA', i < 12 ? '560038' : '999999', 600]));
    const m = incomeMap(db, TODAY);
    assert.equal(m.tiers.find((t) => t.tier === 'high')!.orders, 12);
    assert.equal(m.with_pincode, 24);
    const ids = ideaList(db, status, false, TODAY).ideas.map((i) => i.id);
    assert.ok(ids.includes('learn-who'), 'nobody known yet');
    assert.ok(ids.includes('states-underfed'), 'orders from Karnataka, no ad money');
    assert.ok(ids.includes('sort-pincodes'), 'half the pincodes unsorted');

    const out = await claudeIdeas(
      db,
      (async (_s: string, user: string) => {
        assert.doesNotMatch(user, /@x\.com/, 'no personal details sent');
        return { ideas: [{ title: 'T', why: 'w', plan: 'p', success: 's', platform: 'meta', confidence: 'thin', age_min: 5, age_max: 99, gender: 'all', states: ['KL'], angles: ['a', 'b'] }] };
      }) as never,
      status,
      new Date('2027-01-02T06:00:00Z'),
    );
    assert.deepEqual([out[0].audience.age_min, out[0].audience.age_max, out[0].audience.states], [18, 65, ['Kerala']]);
    assert.equal(ideaList(db, status, true, TODAY).claude!.ideas.length, 1);
  });
});

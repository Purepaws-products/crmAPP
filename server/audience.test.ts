import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { metaAdsConfigFromEnv, type MetaGet } from './meta-ads.ts';
import { audienceProfile, audienceText, stateName, syncAudience } from './audience.ts';
import { targeting } from './ad-tests.ts';
import { importWooOrders } from './order-sync.ts';

const cfg = metaAdsConfigFromEnv({ META_ADS_TOKEN: 't', META_AD_ACCOUNT_ID: '1' }).cfg!;
const NOW = new Date('2026-12-10T06:00:00Z');
const row = (seg: Record<string, string>, spend: number, atc: number, buys: number) => ({
  ...seg,
  date_start: '2026-10-01',
  spend: String(spend),
  impressions: '1000',
  inline_link_clicks: '50',
  actions: [{ action_type: 'omni_add_to_cart', value: String(atc) }, { action_type: 'omni_purchase', value: String(buys) }, { action_type: 'purchase', value: String(buys) }],
});

/** Meta with results only in October 2026; anything outside the asked range isn't returned. */
function fakeMeta(people: ReturnType<typeof row>[]) {
  const asked: string[] = [];
  const get: MetaGet = async (path) => {
    asked.push(path);
    const range = JSON.parse(decodeURIComponent(/time_range=([^&]+)/.exec(path)![1])) as { since: string; until: string };
    if (range.since > '2026-10-01' || range.until < '2026-10-01') return { data: [] };
    if (path.includes('breakdowns=age,gender')) return { data: people };
    if (path.includes('breakdowns=region')) return { data: [row({ region: 'Kerala' }, 1500, 0, 0), row({ region: 'Unknown' }, 5, 0, 0)] };
    return { data: [row({ publisher_platform: 'instagram', platform_position: 'instagram_stories' }, 1000, 10, 10)] };
  };
  return { get, asked };
}
const PEOPLE = [
  row({ age: '18-24', gender: 'male' }, 1000, 10, 2),
  row({ age: '25-34', gender: 'male' }, 1000, 60, 30),
  row({ age: '35-44', gender: 'male' }, 1000, 50, 25),
  row({ age: '45-54', gender: 'female' }, 1000, 5, 1),
  row({ age: '25-34', gender: 'unknown' }, 10, 0, 0),
];
function orders(db: Db, list: [state: string, email: string][]) {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('orders_go_live', '2026-01-01T00:00:00.000Z')").run();
  importWooOrders(
    db,
    list.map(([state, email], i) => ({
      id: 100 + i, status: 'processing', currency: 'INR', total: '500', date_created_gmt: '2026-11-01T08:00:00', payment_method: 'razorpay', transaction_id: `p${i}`,
      billing: { first_name: 'A', email, city: 'KOCHI', state, address_1: 'x' }, line_items: [], meta_data: [],
    })) as unknown as Parameters<typeof importWooOrders>[1],
  );
}

describe('who buys', () => {
  test('finds the ages and gender that buy, and the states orders come from', async () => {
    const db = openDb(':memory:');
    const m = fakeMeta(PEOPLE);
    await syncAudience(db, cfg, m.get, { now: NOW });
    orders(db, [...Array.from({ length: 9 }, (_, i): [string, string] => ['KL', `a${i % 6}@x.com`]), ['KA', 'b@x.com'], ['KA', 'c@x.com'], ['KA', 'd@x.com'], ['DL', 'e@x.com']]);
    const p = audienceProfile(db);
    assert.equal(p.goal, 'purchases');
    assert.equal(p.goal_total, 58, 'one purchase type counted, unknown gender left out');
    assert.deepEqual(p.ages.map((a) => a.verdict), ['weak', 'strong', 'strong', 'weak']);
    const s = p.suggestion!;
    assert.deepEqual([s.age_min, s.age_max, s.gender, s.confidence], [25, 44, 'men', 'strong']);
    assert.deepEqual(s.states, ['Kerala', 'Karnataka']);
    assert.deepEqual(p.states[0], { name: 'Kerala', orders: 9, customers: 6, repeat_customers: 3, revenue: 4500, ad_spend: 1500, ad_clicks: 50 });
    assert.deepEqual(p.cities[0], { name: 'Kochi', orders: 13 });
    assert.equal(p.placements[0].label, 'Instagram stories');
    assert.match(audienceText(p).join(' '), /Age 25-34: spent ₹1000, 30 purchases/);
  });

  test('reads three years once, then two months a day, without counting twice', async () => {
    const db = openDb(':memory:');
    const m = fakeMeta(PEOPLE);
    await syncAudience(db, cfg, m.get, { now: NOW });
    assert.equal(m.asked.length, 11, 'three splits a year per request, then device and hour for a year');
    assert.equal(await syncAudience(db, cfg, m.get, { now: NOW }), 0, 'already read today');
    const november = new Date('2026-11-20T06:00:00Z');
    await syncAudience(db, cfg, m.get, { now: november, force: true });
    assert.equal(m.asked.length, 16);
    assert.equal(audienceProfile(db).goal_total, 58, 'October was replaced, not added');
  });

  test('says when the evidence is thin, and suggests nothing from nothing', async () => {
    const db = openDb(':memory:');
    assert.equal(audienceProfile(db).suggestion, null);
    await syncAudience(db, cfg, fakeMeta([row({ age: '18-24', gender: 'male' }, 500, 1, 0), row({ age: '25-34', gender: 'female' }, 500, 0, 0)]).get, { now: NOW });
    const p = audienceProfile(db);
    assert.equal(p.goal, 'clicks');
    assert.equal(p.suggestion, null, 'clicks alone never suggest an age or gender');
    assert.deepEqual(p.meta_totals, { clicks: 100, add_to_cart: 1, purchases: 0 });
    orders(db, Array.from({ length: 12 }, (_, i): [string, string] => ['KL', `a${i}@x.com`]));
    const s = audienceProfile(db).suggestion!;
    assert.deepEqual([s.age_min, s.age_max, s.gender, s.states, s.confidence], [18, 65, 'all', ['Kerala'], 'thin']);
  });

  test('a Meta error is kept for the page and does not throw', async () => {
    const db = openDb(':memory:');
    await syncAudience(db, cfg, async () => { throw new Error('rate limit'); }, { now: NOW });
    assert.equal(audienceProfile(db).error, 'rate limit');
  });

  test('state names and gender targeting', () => {
    assert.deepEqual(['KL', 'kerala', 'Orissa', 'TG', null, 'Dubai'].map(stateName), ['Kerala', 'Kerala', 'Odisha', 'Telangana', null, 'Dubai']);
    const base = { age_min: 25, age_max: 44, locations: [{ key: '1', type: 'region', name: 'Kerala' }] } as unknown as Parameters<typeof targeting>[0];
    assert.equal('genders' in targeting(base), false);
    assert.deepEqual(targeting({ ...base, gender: 'men' }).genders, [1]);
  });
});

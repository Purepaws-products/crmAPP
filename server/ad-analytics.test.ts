import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { adAnalytics, diagnose, outliers, spendLink, wilson } from './ad-analytics.ts';
import { metaAdsStatus } from './meta-ads.ts';

const DAY = 86_400_000;
const day = (i: number) => new Date(Date.parse('2026-11-01T00:00:00Z') + i * DAY).toISOString().slice(0, 10);

describe('ad analysis maths', () => {
  test('wilson range narrows with more views', () => {
    const small = wilson(2, 100)!;
    const big = wilson(200, 10000)!;
    assert.ok(small[0] < 0.02 && small[1] > 0.02);
    assert.ok(big[1] - big[0] < small[1] - small[0]);
    assert.equal(wilson(0, 0), null);
  });

  test('spend link finds the lag sales follow', () => {
    const spend = Array.from({ length: 30 }, (_, i) => 200 + ((i * 37) % 11) * 50);
    const orders = spend.map((_, i) => (i >= 2 ? Math.round(spend[i - 2] / 50) : 4));
    const l = spendLink(spend, orders)!;
    assert.equal(l.lag, 2);
    assert.equal(l.strength, 'strong');
    assert.equal(spendLink(Array(30).fill(0), orders), null, 'no spend, no link');
  });

  test('outliers catch a day far off the usual', () => {
    const xs = [5, 6, 5, 7, 6, 5, 6, 7, 5, 6, 30, 6];
    assert.deepEqual(outliers(xs).map((o) => o.i), [10]);
    assert.deepEqual(outliers([1, 2, 3]), [], 'too few days');
  });

  test('diagnosis says why an ad is not working', () => {
    const base = { ctr: 0.004, ci: [0.003, 0.005] as [number, number], drift: null, frequency: 1.2, limit: 400, medianCtr: 0.012, platform: 'meta' as const };
    const row = { spend: 600, impressions: 50000, link_clicks: 200, add_to_cart: 0, store_orders: 0, verdict: { verdict: 'drop' as const, reason: 'x', cost_per_order: null } };
    assert.equal(diagnose(row, base).diagnosis, 'fix_creative');
    assert.equal(diagnose(row, { ...base, ctr: 0.015, ci: [0.013, 0.017] }).diagnosis, 'fix_page');
    assert.equal(diagnose(row, { ...base, ctr: 0.012, ci: [0.01, 0.014] }).diagnosis, 'stop');
    assert.equal(diagnose({ ...row, impressions: 500, link_clicks: 3 }, base).diagnosis, 'too_early');
    const winner = { ...row, store_orders: 4, verdict: { verdict: 'winner' as const, reason: '₹150 per order.', cost_per_order: 150 } };
    assert.equal(diagnose(winner, base).diagnosis, 'scale');
    assert.equal(diagnose(winner, { ...base, drift: -0.45, frequency: 3.1 }).diagnosis, 'tired');
  });
});

function seed(db: Db) {
  const now = new Date().toISOString();
  const obj = db.prepare(
    `INSERT INTO ad_objects (platform, id, level, parent_id, campaign_id, name, status, url_tags, updated_at) VALUES ('meta', ?, ?, ?, 'c1', ?, 'ACTIVE', 'utm_content={{ad.id}}', ?)`,
  );
  obj.run('c1', 'campaign', null, 'Jerky sales', now);
  obj.run('s1', 'adset', 'c1', 'Kerala', now);
  obj.run('a1', 'ad', 's1', 'Smoky video', now);
  obj.run('a2', 'ad', 's1', 'Pack shot', now);
  obj.run('a3', 'ad', 's1', 'Old reel', now);
  const d = db.prepare(`INSERT INTO ad_daily (platform, ad_id, date, spend, impressions, reach, link_clicks, add_to_cart) VALUES ('meta', ?, ?, ?, ?, ?, ?, ?)`);
  const o = db.prepare(
    `INSERT INTO orders (channel, number, customer_name, phone, state, stage, payment_status, total, placed_at, created_at, updated_at, attr_channel, attr_content)
     VALUES ('website', ?, 'Buyer', ?, ?, 'delivered', 'paid', 600, ?, ?, ?, ?, ?)`,
  );
  const item = db.prepare(`INSERT INTO order_items (order_id, sku, name, quantity, unit_price, line_total) VALUES (?, 'S', ?, 1, 600, 600)`);
  let n = 0;
  for (let i = 0; i < 60; i++) {
    d.run('a1', day(i), 100, 4000, 3000, 60, 4); // a good ad
    d.run('a2', day(i), 60, 5000, 4000, 10, 0); // few clicks
    // a3 starts strong, fades: clicks fall from 80 to 20 a day
    d.run('a3', day(i), 50, 3000, 900, Math.round(80 - i), 1);
    for (let k = 0; k < 2 + (i % 7 === 5 ? 3 : 0); k++) {
      const id = Number(
        o.run(`#${++n}`, `+9190000${String(n % 40).padStart(5, '0')}`, k % 2 ? 'Kerala' : 'Karnataka', `${day(i)}T13:30:00Z`, now, now, k === 0 ? 'meta_ads' : 'direct', k === 0 ? 'a1' : null).lastInsertRowid,
      );
      item.run(id, i < 30 ? 'Smoked beef' : k % 2 ? 'Peri peri' : 'Smoked beef');
    }
  }
}

describe('ads analysis screen', () => {
  test('puts both periods, the ads and the buyers together', () => {
    const db = openDb(':memory:');
    seed(db);
    const st = metaAdsStatus(db, null, []);
    const a = adAnalytics(db, day(30), day(59), { meta: st, google: st });
    assert.equal(a.prev_from, day(0));
    assert.equal(a.prev_to, day(29));
    assert.equal(a.days.length, 30);
    const k = Object.fromEntries(a.kpis.map((x) => [x.key, x]));
    assert.equal(k.spend.value, 210 * 30);
    assert.equal(k.revenue.value, 600 * 30, 'one meta order a day');
    assert.equal(k.cpa.value, 210);
    assert.equal(k.spend.spark.length, 30);

    const byName = Object.fromEntries(a.ads.map((x) => [x.name, x]));
    assert.equal(byName['Smoky video'].store_orders, 30);
    assert.equal(byName['Pack shot'].diagnosis, 'fix_creative');
    assert.ok(byName['Old reel'].ctr_drift! < -0.3, 'the fading ad drifts down');
    assert.equal(byName['Old reel'].diagnosis, 'tired');
    assert.equal(a.campaigns.length, 1);

    assert.equal(a.funnel[0].meta, 12000 * 30);
    assert.equal(a.buyers.heat.flat().reduce((s, x) => s + x, 0), k.all_orders.value);
    assert.equal(a.buyers.heat[0].length, 24);
    assert.ok(a.buyers.weekdays.some((w) => w.orders_share > 0.2), 'one weekday sells more');
    const peri = a.buyers.products.find((p) => p.label === 'Peri peri')!;
    assert.equal(peri.prev_orders, 0);
    assert.ok(a.buyers.returning_share! > 0.5);
    assert.ok(a.findings.length >= 4);
    assert.ok(a.findings.some((f) => /tired/.test(f.title)));
    assert.ok(a.findings.some((f) => /brings .* of orders but gets/.test(f.title)), 'the busy weekday is called out');
  });

  test('the route answers for a period', async () => {
    const { createApp } = await import('./app.ts');
    const db = openDb(':memory:');
    seed(db);
    const app = createApp(db, { metaEnv: {} });
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/api/marketing/analytics?from=${day(30)}&to=${day(59)}`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { kpis: unknown[] };
      assert.equal(body.kpis.length, 8);
      const bad = await fetch(`http://127.0.0.1:${port}/api/marketing/analytics?from=${day(59)}&to=${day(30)}`);
      assert.equal(bad.status, 400);
    } finally {
      server.close();
    }
  });
});

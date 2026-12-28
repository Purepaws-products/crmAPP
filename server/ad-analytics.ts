// Ads → Analysis: Meta and Google together, against the period before, worked out in code.
// What's working and why (picture, product page, tiredness), whether spend lines up with sales,
// unusual days, and what buyers do (days, hours, products, places, returning buyers).
// Statistics come from simple-statistics (MIT): correlation, straight-line trend, median/MAD.
import { linearRegression, median, medianAbsoluteDeviation, sampleCorrelation } from 'simple-statistics';
import type { Db } from './db.ts';
import { marketingOverview } from './marketing.ts';
import type { AdPlatform, AdRow, MarketingOverview, MetaAdsStatus } from '../shared/marketing.ts';
import {
  DIAGNOSIS_LABELS,
  type AdAnalytics,
  type AdScore,
  type AnalyticsDay,
  type AnalyticsKpi,
  type Anomaly,
  type Diagnosis,
  type Finding,
  type PlatformSummary,
  type SegmentRow,
  type ShareRow,
  type SpendLink,
} from '../shared/ad-analytics.ts';

const SOLD = "o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled'";
const IST = "'+330 minutes'";
const DAY = 86_400_000;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const pct1 = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 2 : 1)}%`;
const div = (a: number, b: number) => (b > 0 ? a / b : null);
const change = (a: number | null, b: number | null) => (a != null && b != null && b > 0 ? a / b - 1 : null);
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY) + 1;
/** Monday = 0. */
const weekday = (iso: string) => (new Date(`${iso}T00:00:00Z`).getUTCDay() + 6) % 7;

/** Wilson score interval (90%) for a rate of k in n. */
export function wilson(k: number, n: number, z = 1.645): [number, number] | null {
  if (n <= 0) return null;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const mid = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

/** Pearson r of spend against orders `lag` days later, for lags 0-3; the best one. */
export function spendLink(spend: number[], orders: number[]): SpendLink | null {
  const active = spend.filter((s) => s > 0).length;
  if (active < 10) return null;
  let best: SpendLink | null = null;
  for (let lag = 0; lag <= 3; lag++) {
    const a = spend.slice(0, spend.length - lag);
    const b = orders.slice(lag);
    if (a.length < 10 || new Set(a).size < 3 || new Set(b).size < 2) continue;
    const r = sampleCorrelation(a, b);
    if (!Number.isFinite(r)) continue;
    if (!best || r > best.r) best = { lag, r, strength: 'none', days: a.length };
  }
  if (!best) return null;
  const abs = Math.abs(best.r);
  best.strength = abs < 0.2 ? 'none' : abs < 0.4 ? 'weak' : abs < 0.6 ? 'moderate' : 'strong';
  best.r = Math.round(best.r * 100) / 100;
  return best;
}

/** Days far outside the usual (robust z-score over median and MAD, |z| > 3.5). */
export function outliers(values: (number | null)[]): { i: number; ratio: number }[] {
  const xs = values.filter((v): v is number => v != null);
  if (xs.length < 10) return [];
  const med = median(xs);
  const mad = medianAbsoluteDeviation(xs);
  if (!(mad > 0) || !(med > 0)) return [];
  const out: { i: number; ratio: number }[] = [];
  values.forEach((v, i) => {
    if (v == null) return;
    const z = (0.6745 * (v - med)) / mad;
    if (Math.abs(z) > 3.5) out.push({ i, ratio: v / med });
  });
  return out;
}

function movingAvg(xs: number[], i: number, n = 7): number | null {
  if (i < n - 1) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += xs[k];
  return s / n;
}

// ---------- ads ----------

function leaves(rows: AdRow[], level: 'campaign' | 'ad'): AdRow[] {
  if (level === 'campaign') return rows;
  const out: AdRow[] = [];
  const walk = (r: AdRow) => (r.level === 'ad' ? out.push(r) : r.children.forEach(walk));
  rows.forEach(walk);
  return out;
}

interface DailyStat {
  spend: number;
  impressions: number;
  clicks: number;
}

function dailyByAd(db: Db, platform: AdPlatform, from: string, to: string) {
  const rows = db
    .prepare('SELECT ad_id, date, spend, impressions, link_clicks FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ? ORDER BY date')
    .all(platform, from, to) as { ad_id: string; date: string; spend: number; impressions: number; link_clicks: number }[];
  const map = new Map<string, Map<string, DailyStat>>();
  for (const r of rows) {
    const m = map.get(r.ad_id) ?? new Map<string, DailyStat>();
    m.set(r.date, { spend: r.spend, impressions: r.impressions, clicks: r.link_clicks });
    map.set(r.ad_id, m);
  }
  return map;
}

/** All ad ids under a row (itself for an ad). */
function adIds(r: AdRow): string[] {
  return r.level === 'ad' ? [r.id] : r.children.flatMap(adIds);
}

function scoreRows(
  rows: AdRow[],
  level: 'campaign' | 'ad',
  platform: AdPlatform,
  dates: string[],
  daily: Map<string, Map<string, DailyStat>>,
  campaignOf: Map<string, string>,
  limit: number,
  medianCtr: number | null,
): AdScore[] {
  return rows
    .filter((r) => r.spend >= 1)
    .map((r) => {
      const ids = adIds(r);
      const perDay = dates.map((d) => {
        const s: DailyStat = { spend: 0, impressions: 0, clicks: 0 };
        for (const id of ids) {
          const x = daily.get(id)?.get(d);
          if (x) (s.spend += x.spend), (s.impressions += x.impressions), (s.clicks += x.clicks);
        }
        return s;
      });
      const live = perDay.filter((d) => d.impressions > 0);
      let drift: number | null = null;
      if (live.length >= 8) {
        const half = Math.floor(live.length / 2);
        const sum = (xs: DailyStat[]) => xs.reduce((a, x) => ({ i: a.i + x.impressions, c: a.c + x.clicks }), { i: 0, c: 0 });
        const a = sum(live.slice(0, half));
        const b = sum(live.slice(live.length - half));
        if (a.i >= 1500 && b.i >= 1500 && a.c > 0) drift = b.c / b.i / (a.c / a.i) - 1;
      }
      const ctr = div(r.link_clicks, r.impressions);
      const ci = wilson(r.link_clicks, r.impressions);
      const frequency = r.reach > 0 ? r.impressions / r.reach : null;
      const { diagnosis, why } = diagnose(r, { ctr, ci, drift, frequency, limit, medianCtr, platform });
      return {
        platform,
        id: r.id,
        level,
        name: r.name,
        campaign: level === 'ad' ? (campaignOf.get(r.id) ?? null) : null,
        status: r.status,
        thumbnail_url: r.thumbnail_url,
        spend: r.spend,
        impressions: r.impressions,
        clicks: r.link_clicks,
        add_to_cart: r.add_to_cart,
        platform_purchases: r.platform_purchases,
        store_orders: r.store_orders,
        store_revenue: r.store_revenue,
        ctr,
        ctr_low: ci?.[0] ?? null,
        ctr_high: ci?.[1] ?? null,
        cpc: div(r.spend, r.link_clicks),
        cpm: r.impressions > 0 ? (r.spend / r.impressions) * 1000 : null,
        cpa: div(r.spend, r.store_orders),
        roas: div(r.store_revenue, r.spend),
        frequency,
        ctr_drift: drift,
        verdict: r.verdict,
        diagnosis,
        why,
        spark: perDay.map((d) => Math.round(d.spend)),
      } satisfies AdScore;
    })
    .sort((a, b) => b.spend - a.spend);
}

export function diagnose(
  r: Pick<AdRow, 'spend' | 'impressions' | 'link_clicks' | 'add_to_cart' | 'store_orders' | 'verdict'>,
  x: { ctr: number | null; ci: [number, number] | null; drift: number | null; frequency: number | null; limit: number; medianCtr: number | null; platform: AdPlatform },
): { diagnosis: Diagnosis; why: string } {
  const v = r.verdict?.verdict;
  const tired =
    x.drift != null && (x.platform === 'meta' ? x.drift <= -0.3 && (x.frequency ?? 0) >= 2 : x.drift <= -0.35);
  const tiredWhy = `Its click rate fell ${pct(-(x.drift ?? 0))} from its first days to its last${x.frequency ? `, and each person has seen it ${x.frequency.toFixed(1)} times` : ''}. Try a new picture or first line.`;
  if (v === 'winner') return tired ? { diagnosis: 'tired', why: `Still selling, but tired. ${tiredWhy}` } : { diagnosis: 'scale', why: `${r.verdict!.reason} Raise its budget about 20% every 3–4 days while it holds.` };
  if (v === 'keep') return tired ? { diagnosis: 'tired', why: tiredWhy } : { diagnosis: 'keep', why: r.verdict!.reason };
  if (tired) return { diagnosis: 'tired', why: tiredWhy };
  if (r.impressions < 1000 || r.link_clicks < 15) return { diagnosis: 'too_early', why: `Only ${r.impressions.toLocaleString('en-IN')} views and ${r.link_clicks} clicks so far: too few to judge.` };
  if (x.medianCtr && x.ci && x.ci[1] < x.medianCtr * 0.7)
    return { diagnosis: 'fix_creative', why: `Few people click: ${pct1(x.ctr!)} against your usual ${pct1(x.medianCtr)}. The picture or first line isn't stopping people.` };
  if (r.store_orders === 0 && x.medianCtr && x.ci && x.ci[0] >= x.medianCtr * 0.9 && r.spend >= x.limit)
    return {
      diagnosis: 'fix_page',
      why: `People click (${pct1(x.ctr!)}, as good as your others) but ${r.add_to_cart > 0 ? `only ${Math.round(r.add_to_cart)} added to cart and ` : ''}nobody bought. Check the page it opens, the price and the delivery charge.`,
    };
  if (v === 'drop') return { diagnosis: 'stop', why: r.verdict!.reason };
  if (v === 'untracked') return { diagnosis: 'untracked', why: r.verdict!.reason };
  return { diagnosis: 'too_early', why: r.verdict?.reason ?? 'Not enough results yet.' };
}

// ---------- buyers ----------

function shareRows(cur: { key: string; orders: number; revenue: number }[], prev: { key: string; orders: number; revenue: number }[], top = 8): ShareRow[] {
  const p = new Map(prev.map((x) => [x.key, x]));
  return cur.slice(0, top).map((c) => {
    const q = p.get(c.key);
    return { key: c.key, label: c.key, orders: c.orders, revenue: c.revenue, prev_orders: q?.orders ?? 0, prev_revenue: q?.revenue ?? 0, change: change(c.revenue, q?.revenue ?? null) };
  });
}

function buyerStats(db: Db, from: string, to: string) {
  const range = `date(o.placed_at, ${IST}) BETWEEN ? AND ?`;
  const products = db
    .prepare(
      `SELECT i.name key, COUNT(DISTINCT o.id) orders, SUM(i.line_total) revenue FROM orders o JOIN order_items i ON i.order_id = o.id
       WHERE ${SOLD} AND ${range} GROUP BY i.name ORDER BY revenue DESC`,
    )
    .all(from, to) as { key: string; orders: number; revenue: number }[];
  const places = db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(o.state), ''), 'Unknown') key, COUNT(*) orders, SUM(o.total) revenue FROM orders o
       WHERE ${SOLD} AND ${range} GROUP BY key ORDER BY orders DESC`,
    )
    .all(from, to) as { key: string; orders: number; revenue: number }[];
  const ret = db
    .prepare(
      `SELECT COUNT(*) n, SUM(o.total) revenue,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM orders p WHERE p.id != o.id AND p.placed_at < o.placed_at
              AND p.payment_status IN ('paid', 'cod', 'credit') AND p.stage != 'cancelled'
              AND ((o.phone IS NOT NULL AND p.phone = o.phone) OR (o.email IS NOT NULL AND o.email != '' AND LOWER(p.email) = LOWER(o.email)))) THEN 1 ELSE 0 END) ret
       FROM orders o WHERE ${SOLD} AND ${range}`,
    )
    .get(from, to) as { n: number; revenue: number | null; ret: number | null };
  return { products, places, n: ret.n, revenue: ret.revenue ?? 0, returning: ret.ret ?? 0 };
}

// ---------- the whole screen ----------

export function adAnalytics(db: Db, from: string, to: string, status: { meta: MetaAdsStatus; google: MetaAdsStatus }): AdAnalytics {
  const len = daysBetween(from, to);
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(len - 1));
  const dates = Array.from({ length: len }, (_, i) => addDays(from, i));

  const ov = (f: string, t: string, p: AdPlatform): MarketingOverview => marketingOverview(db, f, t, status[p], { platform: p });
  const cur = { meta: ov(from, to, 'meta'), google: ov(from, to, 'google') };
  const prev = { meta: ov(prevFrom, prevTo, 'meta'), google: ov(prevFrom, prevTo, 'google') };
  const economics = cur.meta.economics;
  const limit = Math.max(economics.target_cpa, economics.break_even_cpa ?? economics.target_cpa * 3);

  // Daily: both platforms, the orders tied to ads, and every sold order.
  const allByDay = new Map(
    (
      db
        .prepare(`SELECT date(o.placed_at, ${IST}) d, COUNT(*) n, SUM(o.total) rev FROM orders o WHERE ${SOLD} AND date(o.placed_at, ${IST}) BETWEEN ? AND ? GROUP BY d`)
        .all(from, to) as { d: string; n: number; rev: number }[]
    ).map((r) => [r.d, r]),
  );
  const clicksByDay = new Map(
    (
      db.prepare('SELECT date, SUM(link_clicks) c, SUM(impressions) i FROM ad_daily WHERE date BETWEEN ? AND ? GROUP BY date').all(from, to) as { date: string; c: number; i: number }[]
    ).map((r) => [r.date, r]),
  );
  const byDate = (o: MarketingOverview) => new Map(o.days.map((d) => [d.date, d]));
  const md = byDate(cur.meta);
  const gd = byDate(cur.google);
  const days: AnalyticsDay[] = dates.map((date) => {
    const m = md.get(date);
    const g = gd.get(date);
    return {
      date,
      meta_spend: m?.spend ?? 0,
      google_spend: g?.spend ?? 0,
      ad_orders: (m?.store_orders ?? 0) + (g?.store_orders ?? 0),
      ad_revenue: (m?.store_revenue ?? 0) + (g?.store_revenue ?? 0),
      all_orders: allByDay.get(date)?.n ?? 0,
      all_revenue: allByDay.get(date)?.rev ?? 0,
      clicks: clicksByDay.get(date)?.c ?? 0,
      impressions: clicksByDay.get(date)?.i ?? 0,
      spend_avg: null,
      orders_avg: null,
    };
  });
  const spendSeries = days.map((d) => d.meta_spend + d.google_spend);
  const orderSeries = days.map((d) => d.all_orders);
  days.forEach((d, i) => {
    const s = movingAvg(spendSeries, i);
    const o = movingAvg(orderSeries, i);
    d.spend_avg = s == null ? null : Math.round(s);
    d.orders_avg = o == null ? null : Math.round(o * 10) / 10;
  });

  // Totals and KPIs.
  const sum = (o: { meta: MarketingOverview; google: MarketingOverview }) => {
    const t = { spend: 0, impressions: 0, clicks: 0, orders: 0, revenue: 0, pv: 0 };
    for (const p of [o.meta, o.google]) {
      t.spend += p.totals.spend;
      t.impressions += p.totals.impressions;
      t.clicks += p.totals.link_clicks;
      t.orders += p.totals.store_orders;
      t.revenue += p.totals.store_revenue;
      t.pv += p.totals.platform_value;
    }
    return t;
  };
  const allTotals = (f: string, t: string) =>
    db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(o.total), 0) rev FROM orders o WHERE ${SOLD} AND date(o.placed_at, ${IST}) BETWEEN ? AND ?`).get(f, t) as { n: number; rev: number };
  const T = sum(cur);
  const P = sum(prev);
  const A = allTotals(from, to);
  const AP = allTotals(prevFrom, prevTo);
  const spark = (f: (d: AnalyticsDay) => number | null) => days.map(f);
  const kpi = (k: Omit<AnalyticsKpi, 'change'>): AnalyticsKpi => ({ ...k, change: change(k.value, k.prev) });
  const kpis: AnalyticsKpi[] = [
    kpi({ key: 'spend', label: 'Ad spend', value: T.spend, prev: P.spend, better: 'none', format: 'money', spark: spark((d) => d.meta_spend + d.google_spend), hint: 'Meta and Google together.' }),
    kpi({ key: 'revenue', label: 'Sales from ads', value: T.revenue, prev: P.revenue, better: 'up', format: 'money', spark: spark((d) => d.ad_revenue), hint: 'Store orders tied to an ad by its link tags or discount code.' }),
    kpi({ key: 'roas', label: 'Return on ad spend', value: div(T.revenue, T.spend), prev: div(P.revenue, P.spend), better: 'up', format: 'x', spark: spark((d) => div(d.ad_revenue, d.meta_spend + d.google_spend)), hint: 'Sales from ads ÷ ad spend. 3× means ₹3 of sales for each ₹1.' }),
    kpi({ key: 'cpa', label: 'Cost per order', value: div(T.spend, T.orders), prev: div(P.spend, P.orders), better: 'down', format: 'money', spark: spark((d) => div(d.meta_spend + d.google_spend, d.ad_orders)), hint: `Ad spend ÷ orders from ads. Your goal: ${rupees(economics.target_cpa)}.` }),
    kpi({ key: 'ctr', label: 'Click rate', value: div(T.clicks, T.impressions), prev: div(P.clicks, P.impressions), better: 'up', format: 'pct', spark: spark((d) => div(d.clicks, d.impressions)), hint: 'Clicks ÷ times shown. Shows whether the pictures grab people.' }),
    kpi({ key: 'cpc', label: 'Cost per click', value: div(T.spend, T.clicks), prev: div(P.spend, P.clicks), better: 'down', format: 'money', spark: spark((d) => div(d.meta_spend + d.google_spend, d.clicks)), hint: 'What one visit to the website costs.' }),
    kpi({ key: 'all_revenue', label: 'All sales', value: A.rev, prev: AP.rev, better: 'up', format: 'money', spark: spark((d) => d.all_revenue), hint: 'Every sold order from any source, for context.' }),
    kpi({ key: 'all_orders', label: 'All orders', value: A.n, prev: AP.n, better: 'up', format: 'num', spark: spark((d) => d.all_orders), hint: 'Every sold order from any source.' }),
  ];

  const platforms: PlatformSummary[] = (['meta', 'google'] as const).map((p) => {
    const t = cur[p].totals;
    return {
      platform: p,
      connected: cur[p].meta.connected,
      spend: t.spend,
      impressions: t.impressions,
      clicks: t.link_clicks,
      add_to_cart: t.add_to_cart,
      checkouts: t.checkouts,
      platform_purchases: t.platform_purchases,
      platform_value: t.platform_value,
      store_orders: t.store_orders,
      store_revenue: t.store_revenue,
    };
  });
  const funnel = [
    { key: 'impressions', label: 'Saw an ad' },
    { key: 'clicks', label: 'Clicked' },
    { key: 'add_to_cart', label: 'Added to cart' },
    { key: 'checkouts', label: 'Started checkout' },
    { key: 'store_orders', label: 'Ordered (store)' },
  ].map((s) => ({ ...s, meta: Math.round((platforms[0] as any)[s.key]), google: Math.round((platforms[1] as any)[s.key]) }));

  // Ads and campaigns, each with what to do.
  const campaigns: AdScore[] = [];
  const ads: AdScore[] = [];
  for (const p of ['meta', 'google'] as const) {
    const daily = dailyByAd(db, p, from, to);
    const campaignOf = new Map<string, string>();
    for (const c of cur[p].campaigns) for (const id of adIds(c)) campaignOf.set(id, c.name);
    const leafRows = leaves(cur[p].campaigns, 'ad');
    const ctrs = leafRows.filter((r) => r.impressions >= 1000).map((r) => r.link_clicks / r.impressions);
    const medianCtr = ctrs.length >= 3 ? median(ctrs) : ctrs.length ? T.clicks / Math.max(1, T.impressions) : null;
    campaigns.push(...scoreRows(cur[p].campaigns, 'campaign', p, dates, daily, campaignOf, limit, medianCtr));
    ads.push(...scoreRows(leafRows, 'ad', p, dates, daily, campaignOf, limit, medianCtr));
  }
  campaigns.sort((a, b) => b.spend - a.spend);
  ads.sort((a, b) => b.spend - a.spend);

  // Spend and sales, the trend, unusual days.
  const link = spendLink(spendSeries, orderSeries);
  let trend: number | null = null;
  if (len >= 14 && orderSeries.some((n) => n > 0)) {
    const { m } = linearRegression(orderSeries.map((y, x) => [x, y]));
    trend = Math.round(m * 7 * 10) / 10;
  }
  const anomalies: Anomaly[] = [];
  const cpcs = days.map((d) => (d.clicks >= 10 ? (d.meta_spend + d.google_spend) / d.clicks : null));
  for (const o of outliers(cpcs)) anomalies.push({ date: days[o.i].date, what: `A click cost ${rupees(cpcs[o.i]!)}, ${o.ratio.toFixed(1)}× the usual`, tone: o.ratio > 1 ? 'bad' : 'good' });
  for (const o of outliers(orderSeries.map((n) => n))) anomalies.push({ date: days[o.i].date, what: `${orderSeries[o.i]} orders, ${o.ratio.toFixed(1)}× a usual day`, tone: o.ratio > 1 ? 'good' : 'bad' });
  anomalies.sort((a, b) => b.date.localeCompare(a.date));

  // Buyers.
  const wdOrders = Array(7).fill(0);
  const wdSpend = Array(7).fill(0);
  days.forEach((d) => {
    wdOrders[weekday(d.date)] += d.all_orders;
    wdSpend[weekday(d.date)] += d.meta_spend + d.google_spend;
  });
  const totO = wdOrders.reduce((a, b) => a + b, 0);
  const totS = wdSpend.reduce((a, b) => a + b, 0);
  const weekdays = WEEKDAYS.map((day, i) => ({ day, orders: wdOrders[i], spend: Math.round(wdSpend[i]), orders_share: totO ? wdOrders[i] / totO : 0, spend_share: totS ? wdSpend[i] / totS : 0 }));
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0) as number[]);
  for (const r of db
    .prepare(
      `SELECT (CAST(strftime('%w', o.placed_at, ${IST}) AS INTEGER) + 6) % 7 wd, CAST(strftime('%H', o.placed_at, ${IST}) AS INTEGER) h, COUNT(*) n
       FROM orders o WHERE ${SOLD} AND date(o.placed_at, ${IST}) BETWEEN ? AND ? GROUP BY wd, h`,
    )
    .all(from, to) as { wd: number; h: number; n: number }[])
    heat[r.wd][r.h] = r.n;
  const bc = buyerStats(db, from, to);
  const bp = buyerStats(db, prevFrom, prevTo);
  const months = [...new Set(dates.map((d) => d.slice(0, 7)))];
  const audience: SegmentRow[] = (
    db
      .prepare(
        `SELECT seg_a || CASE WHEN seg_b != '' THEN ' ' || seg_b ELSE '' END label, SUM(spend) spend, SUM(clicks) clicks, SUM(purchases) purchases
         FROM ad_audience WHERE platform = 'meta' AND breakdown = 'age_gender' AND month IN (${months.map(() => '?').join(',')})
         GROUP BY label HAVING spend > 0 ORDER BY spend DESC LIMIT 12`,
      )
      .all(...months) as { label: string; spend: number; clicks: number; purchases: number }[]
  ).map((s) => ({ ...s, cost_per_purchase: div(s.spend, s.purchases) }));

  const websiteSold = (
    db
      .prepare(`SELECT COUNT(*) n, SUM(CASE WHEN o.attr_channel IN ('meta_ads', 'google_ads') THEN 1 ELSE 0 END) ads FROM orders o WHERE ${SOLD} AND o.channel = 'website' AND date(o.placed_at, ${IST}) BETWEEN ? AND ?`)
      .get(from, to) as { n: number; ads: number | null }
  );

  const result: AdAnalytics = {
    from,
    to,
    prev_from: prevFrom,
    prev_to: prevTo,
    target_cpa: economics.target_cpa,
    break_even_cpa: economics.break_even_cpa,
    kpis,
    days,
    platforms,
    funnel,
    campaigns,
    ads,
    tracked_share: websiteSold.n ? T.orders / websiteSold.n : null,
    spend_link: link,
    orders_trend_per_week: trend,
    anomalies: anomalies.slice(0, 6),
    buyers: {
      weekdays,
      heat,
      products: shareRows(bc.products, bp.products),
      places: shareRows(bc.places, bp.places),
      returning_share: bc.n ? bc.returning / bc.n : null,
      prev_returning_share: bp.n ? bp.returning / bp.n : null,
      aov: div(bc.revenue, bc.n),
      prev_aov: div(bp.revenue, bp.n),
      audience,
    },
    findings: [],
  };
  result.findings = findings(result);
  return result;
}

// ---------- the written read, in code ----------

export function findings(a: AdAnalytics): Finding[] {
  const out: Finding[] = [];
  const k = Object.fromEntries(a.kpis.map((x) => [x.key, x]));
  const spend = k.spend.value ?? 0;
  if (spend < 1) {
    out.push({ tone: 'info', weight: 100, title: 'No ad spend in this period', detail: 'Pick a longer period, or sync the ad accounts on the Ads page.' });
  } else {
    const cpa = k.cpa.value;
    if (cpa != null) {
      const good = cpa <= a.target_cpa;
      out.push({
        tone: good ? 'good' : 'bad',
        weight: 95,
        title: good ? `Orders from ads cost ${rupees(cpa)} each: within your goal` : `Orders from ads cost ${rupees(cpa)} each: above your ${rupees(a.target_cpa)} goal`,
        detail: `${rupees(spend)} spent for ${Math.round(spend / cpa)} orders tied to ads${k.cpa.change != null ? `, ${k.cpa.change < 0 ? 'cheaper' : 'dearer'} by ${pct(Math.abs(k.cpa.change))} than the period before` : ''}.`,
      });
    } else out.push({ tone: 'bad', weight: 90, title: `${rupees(spend)} spent and no orders tied to ads`, detail: 'Either the ads are not selling, or their links have no tracking tags. Check the campaigns marked "Can\'t see its sales".' });
  }

  const best = a.ads.filter((x) => x.diagnosis === 'scale').sort((x, y) => (x.cpa ?? 1e9) - (y.cpa ?? 1e9))[0];
  if (best) out.push({ tone: 'good', weight: 88, title: `Best ad: ${best.name}`, detail: best.why });
  const waste = a.ads.filter((x) => x.diagnosis === 'stop').reduce((s, x) => s + x.spend, 0);
  if (waste > 0) out.push({ tone: 'bad', weight: 86, title: `${rupees(waste)} went to ads that aren't selling`, detail: `${a.ads.filter((x) => x.diagnosis === 'stop').length} ads to stop. They're listed below under "${DIAGNOSIS_LABELS.stop}".` });
  const tired = a.ads.filter((x) => x.diagnosis === 'tired');
  if (tired.length) out.push({ tone: 'bad', weight: 80, title: `${tired.length} ad${tired.length === 1 ? ' is' : 's are'} getting tired`, detail: `${tired.map((x) => x.name).slice(0, 3).join(', ')}: people click less than they did at first. Make a fresh version.` });
  const creative = a.ads.filter((x) => x.diagnosis === 'fix_creative');
  if (creative.length) out.push({ tone: 'bad', weight: 70, title: `${creative.length} ad${creative.length === 1 ? ' needs' : 's need'} a better picture`, detail: `${creative.map((x) => x.name).slice(0, 3).join(', ')}: far fewer clicks than your other ads.` });
  const page = a.ads.filter((x) => x.diagnosis === 'fix_page');
  if (page.length) out.push({ tone: 'bad', weight: 72, title: `People click but don't buy on ${page.length} ad${page.length === 1 ? '' : 's'}`, detail: `${page.map((x) => x.name).slice(0, 3).join(', ')}. The ad works; the page, price or delivery charge loses them.` });

  const m = a.platforms.find((p) => p.platform === 'meta')!;
  const g = a.platforms.find((p) => p.platform === 'google')!;
  const cm = div(m.spend, m.store_orders);
  const cg = div(g.spend, g.store_orders);
  if (cm != null && cg != null && m.spend > 0 && g.spend > 0) {
    const [cheap, dear, cc, cd] = cm <= cg ? ['Meta', 'Google', cm, cg] : ['Google', 'Meta', cg, cm];
    if (cd / cc >= 1.3) out.push({ tone: 'info', weight: 75, title: `${cheap} brings orders cheaper than ${dear}`, detail: `${rupees(cc)} against ${rupees(cd)} per order. Move budget towards ${cheap} a little at a time.` });
  }

  if (a.spend_link) {
    const l = a.spend_link;
    const when = l.lag === 0 ? 'the same day' : l.lag === 1 ? 'a day later' : `${l.lag} days later`;
    if (l.strength === 'strong' || l.strength === 'moderate')
      out.push({ tone: 'good', weight: 65, title: `Sales rise and fall with ad spend (${l.strength} link)`, detail: `Over ${l.days} days, orders follow spend most closely ${when}. Spending more is likely to bring more orders.` });
    else
      out.push({ tone: 'info', weight: 55, title: `Sales barely follow ad spend (${l.strength} link)`, detail: `Over ${l.days} days, days with more spend didn't bring clearly more orders. Many orders come without ads, or the ads mostly reach people who'd buy anyway.` });
  }
  if (a.orders_trend_per_week != null && Math.abs(a.orders_trend_per_week) >= 1)
    out.push({ tone: a.orders_trend_per_week > 0 ? 'good' : 'bad', weight: 60, title: `Orders are ${a.orders_trend_per_week > 0 ? 'rising' : 'falling'} by about ${Math.abs(a.orders_trend_per_week)} a week`, detail: 'A straight line through every day of the period.' });

  const wd = a.buyers.weekdays;
  if (wd.some((w) => w.orders > 0) && wd.some((w) => w.spend > 0)) {
    const gap = [...wd].sort((x, y) => y.orders_share - y.spend_share - (x.orders_share - x.spend_share))[0];
    if (gap.orders_share - gap.spend_share >= 0.05)
      out.push({ tone: 'info', weight: 50, title: `${gap.day} brings ${pct(gap.orders_share)} of orders but gets ${pct(gap.spend_share)} of spend`, detail: `Buyers order more on ${gap.day}s. Put more budget there (Meta: ad scheduling with a lifetime budget; Google: ad schedule bid adjustments).` });
  }
  const heat = a.buyers.heat.flat();
  if (heat.reduce((s, n) => s + n, 0) >= 20) {
    const hours = Array(24).fill(0);
    a.buyers.heat.forEach((row) => row.forEach((n, h) => (hours[h] += n)));
    let bestH = 0;
    for (let h = 0; h < 24; h++) if (hours[h] + hours[(h + 1) % 24] + hours[(h + 2) % 24] > hours[bestH] + hours[(bestH + 1) % 24] + hours[(bestH + 2) % 24]) bestH = h;
    const share = (hours[bestH] + hours[(bestH + 1) % 24] + hours[(bestH + 2) % 24]) / hours.reduce((s, n) => s + n, 0);
    const fmtH = (h: number) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
    out.push({ tone: 'info', weight: 45, title: `Busiest buying hours: ${fmtH(bestH)}–${fmtH((bestH + 3) % 24)}`, detail: `${pct(share)} of orders land in these three hours (India time).` });
  }
  const rising = a.buyers.products.filter((p) => p.orders >= 3 && p.change != null && p.change >= 0.3).sort((x, y) => y.change! - x.change!)[0];
  if (rising) out.push({ tone: 'good', weight: 48, title: `${rising.label} is selling more`, detail: `${rupees(rising.revenue)} against ${rupees(rising.prev_revenue)} the period before (+${pct(rising.change!)}). Worth its own ad.` });
  const falling = a.buyers.products.filter((p) => p.prev_orders >= 3 && p.change != null && p.change <= -0.3).sort((x, y) => x.change! - y.change!)[0];
  if (falling) out.push({ tone: 'bad', weight: 44, title: `${falling.label} is selling less`, detail: `${rupees(falling.revenue)} against ${rupees(falling.prev_revenue)} the period before (${pct(falling.change!)}).` });
  const aud = a.buyers.audience.filter((s) => s.purchases >= 2 && s.cost_per_purchase != null).sort((x, y) => x.cost_per_purchase! - y.cost_per_purchase!);
  if (aud.length >= 2) out.push({ tone: 'info', weight: 46, title: `Cheapest buyers on Meta: ${aud[0].label}`, detail: `${rupees(aud[0].cost_per_purchase!)} per purchase, against ${rupees(aud[aud.length - 1].cost_per_purchase!)} for ${aud[aud.length - 1].label} (Meta's own count).` });
  if (a.buyers.returning_share != null && a.buyers.returning_share >= 0.3)
    out.push({ tone: 'good', weight: 40, title: `${pct(a.buyers.returning_share)} of orders are from returning buyers`, detail: 'People come back. Ads to past buyers (a custom audience) are usually the cheapest orders.' });
  if (a.tracked_share != null && a.tracked_share < 0.15 && spend > 0)
    out.push({ tone: 'info', weight: 58, title: `Only ${pct(a.tracked_share)} of website orders are tied to an ad`, detail: 'If the ads sell more than that, the links are missing tracking tags. Set them up under "Trace every order to its ad" on the Ads page.' });
  for (const x of a.anomalies.slice(0, 2)) out.push({ tone: x.tone, weight: 35, title: `Unusual day: ${x.date}`, detail: x.what });
  return out.sort((x, y) => y.weight - x.weight);
}

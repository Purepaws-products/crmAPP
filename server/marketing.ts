// Marketing overview: ad spend and results next to the store orders the ads actually brought in,
// with a keep / test / drop verdict for every campaign, ad set and ad.
import { getSetting, setSetting, type Db } from './db.ts';
import { listCoupons } from './store-coupons.ts';
import {
  type AdPlatform,
  DEFAULT_MARKETING_SETTINGS,
  ORDER_CHANNELS,
  type AdAlert,
  type AdBurst,
  type AdLevel,
  type AdMetrics,
  type AdRow,
  type AdVerdict,
  type ChannelShare,
  type MarketingAnalysis,
  type MarketingDay,
  type MarketingOverview,
  type MarketingSettings,
  type MetaAdsStatus,
  type OrderAttrChannel,
  type OrderEconomics,
  type SalesWithAndWithoutAds,
} from '../shared/marketing.ts';

/** Orders that count as sales: paid, cash on delivery or on credit, and not cancelled. */
const SOLD = "o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled'";
/** An order's date in India (orders are stored in UTC). */
const ORDER_DATE = "date(o.placed_at, '+330 minutes')";

const zero = (): AdMetrics => ({
  spend: 0,
  impressions: 0,
  reach: 0,
  link_clicks: 0,
  platform_purchases: 0,
  platform_value: 0,
  add_to_cart: 0,
  checkouts: 0,
  store_orders: 0,
  store_revenue: 0,
});

const METRICS = Object.keys(zero()) as (keyof AdMetrics)[];

function add(into: AdMetrics, m: Partial<AdMetrics>) {
  for (const k of METRICS) into[k] += Number(m[k]) || 0;
}

/** Our URL tags (META_URL_TAGS) on the ad's link: its store orders can be tied back to it. */
const TAGGED = /utm_(content|campaign|term)=/i;

interface ObjectRow {
  id: string;
  level: AdLevel;
  parent_id: string | null;
  campaign_id: string | null;
  name: string;
  status: string | null;
  objective: string | null;
  daily_budget: number | null;
  thumbnail_url: string | null;
  headline: string | null;
  body: string | null;
  url_tags: string | null;
  link_url: string | null;
}

// ---------- settings and what an order is worth ----------

export function marketingSettings(db: Db): MarketingSettings {
  try {
    return { ...DEFAULT_MARKETING_SETTINGS, ...JSON.parse(getSetting(db, 'marketing_settings') || '{}') };
  } catch {
    return { ...DEFAULT_MARKETING_SETTINGS };
  }
}

export function saveMarketingSettings(db: Db, s: MarketingSettings) {
  setSetting(db, 'marketing_settings', JSON.stringify(s));
}

const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const indiaToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * What an average order leaves to pay for ads, over the last 90 days (website orders; all orders
 * when there are none). The shipping a customer pays goes to the courier, so it is taken out first;
 * then the product cost, packing, the payment fee on online payments, and the courier on
 * free-shipping orders.
 */
export function orderEconomics(db: Db, today = indiaToday()): OrderEconomics {
  const s = marketingSettings(db);
  const q = (where: string) =>
    db
      .prepare(
        `SELECT COUNT(*) n, AVG(o.total) aov, AVG(o.total - COALESCE(o.shipping_total, 0)) product_aov,
                AVG(CASE WHEN o.payment_status = 'paid' THEN 1.0 ELSE 0 END) prepaid,
                AVG(CASE WHEN o.shipping_total = 0 THEN 1.0 ELSE 0 END) free_ship
         FROM orders o WHERE ${SOLD} AND o.total > 0 AND ${where} AND ${ORDER_DATE} BETWEEN ? AND ?`,
      )
      .get(shift(today, -89), today) as { n: number; aov: number | null; product_aov: number | null; prepaid: number | null; free_ship: number | null };
  let r = q("o.channel = 'website'");
  if (!r.n) r = q('1 = 1');
  const aov = r.n ? round2(r.aov!) : null;
  const productAov = r.n ? round2(r.product_aov!) : null;
  const prepaid = r.prepaid ?? 0;
  const freeShip = r.free_ship ?? 0;
  const costs = aov == null ? s.packing_cost : round2(s.packing_cost + (prepaid * aov * s.payment_fee_pct) / 100 + freeShip * s.free_ship_cost);
  const breakEven = productAov == null ? null : Math.max(0, round2(productAov * (1 - s.product_cost_pct / 100) - costs));
  return { ...s, orders_90d: r.n, aov, product_aov: productAov, prepaid_share: round2(prepaid), free_ship_share: round2(freeShip), costs_per_order: costs, break_even_cpa: breakEven };
}

// ---------- verdicts ----------

const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/**
 * Keep, test or drop, from store orders (UTM-matched, plus the campaign's own discount code):
 *  - orders at or under the goal cost: Winner; under break-even: Keep; well past break-even: Drop.
 *  - no orders: too early until it has spent what one order is worth (break-even), then Drop,
 *    with extra room when people are adding to cart.
 *  - an ad without our URL tags (and no code) can't be judged on orders: Not tracked.
 */
export function judge(row: Pick<AdRow, 'spend' | 'store_orders' | 'add_to_cart' | 'tracked' | 'coupon_code'>, e: OrderEconomics): AdVerdict | null {
  if (row.spend < 1) return null;
  const goal = e.target_cpa;
  // One order is worth at most break-even; without sales data, allow three times the goal.
  const limit = Math.max(goal, e.break_even_cpa ?? goal * 3);
  if (row.store_orders > 0) {
    const cpo = row.spend / row.store_orders;
    const per = `${rupees(cpo)} per order (${row.store_orders} order${row.store_orders === 1 ? '' : 's'})`;
    if (cpo <= goal) return { verdict: 'winner', reason: `${per}, within your ${rupees(goal)} goal.`, cost_per_order: cpo };
    if (cpo <= limit) return { verdict: 'keep', reason: `${per}: above the ${rupees(goal)} goal but still profitable (break-even ${rupees(limit)}).`, cost_per_order: cpo };
    if (row.spend >= 2 * limit) return { verdict: 'drop', reason: `${per}: more than the ${rupees(limit)} an order leaves you.`, cost_per_order: cpo };
    return { verdict: 'testing', reason: `${per} so far, above break-even. Decide after ${rupees(2 * limit)} spent.`, cost_per_order: cpo };
  }
  if (!row.tracked && !row.coupon_code)
    return { verdict: 'untracked', reason: "Its link has no tracking tags, so store orders can't be tied to it. See \"Did past ads move sales?\".", cost_per_order: null };
  if (row.spend < limit) return { verdict: 'testing', reason: `${rupees(row.spend)} spent, no orders yet. Judge it after ${rupees(limit)}.`, cost_per_order: null };
  if (row.add_to_cart > 0 && row.spend < 2 * limit)
    return { verdict: 'testing', reason: `${rupees(row.spend)} spent and ${Math.round(row.add_to_cart)} add-to-cart, but no orders yet. Judge it after ${rupees(2 * limit)}.`, cost_per_order: null };
  return { verdict: 'drop', reason: `${rupees(row.spend)} spent with no orders: more than one order is worth (${rupees(limit)}).`, cost_per_order: null };
}

// ---------- the campaign tree for a period ----------

interface Built {
  rows: Map<string, AdRow>;
  objects: ObjectRow[];
  campaigns: AdRow[];
  totals: AdMetrics;
  storeByDay: Map<string, { revenue: number; orders: number }>;
  unmatched: number;
  unmatchedRevenue: number;
}

function build(db: Db, from: string, to: string, platform: AdPlatform = 'meta'): Built {
  const objects = db
    .prepare("SELECT id, level, parent_id, campaign_id, name, status, objective, daily_budget, thumbnail_url, headline, body, url_tags, link_url FROM ad_objects WHERE platform = ?")
    .all(platform) as unknown as ObjectRow[];
  const byId = new Map(objects.map((o) => [o.id, o]));
  const coupons = new Map(
    (db.prepare('SELECT campaign_id, code FROM ad_coupons WHERE platform = ?').all(platform) as { campaign_id: string; code: string }[]).map((c) => [c.campaign_id, c.code]),
  );
  const lastSpend = new Map(
    (db.prepare('SELECT ad_id, MAX(date) d FROM ad_daily WHERE platform = ? AND spend > 0 GROUP BY ad_id').all(platform) as { ad_id: string; d: string }[]).map((r) => [r.ad_id, r.d]),
  );
  const rows = new Map<string, AdRow>(
    objects.map((o) => [
      o.id,
      {
        ...zero(),
        id: o.id,
        level: o.level,
        name: o.name,
        status: o.status,
        daily_budget: o.daily_budget,
        objective: o.objective,
        thumbnail_url: o.thumbnail_url,
        headline: o.headline,
        body: o.body,
        children: [],
        // Meta tags each ad; Google tags the campaign or the whole account (final URL suffix).
        tracked: (o.level === 'ad' || platform === 'google') && (TAGGED.test(o.url_tags ?? '') || TAGGED.test(o.link_url ?? '')),
        coupon_code: o.level === 'campaign' ? (coupons.get(o.id) ?? null) : null,
        coupon_orders: 0,
        last_spend: null,
        verdict: null,
      },
    ]),
  );

  // Ancestors of an object, itself first: ad -> ad set -> campaign.
  const chain = (id: string) => {
    const out: AdRow[] = [];
    for (let cur = byId.get(id), n = 0; cur && n < 3; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined, n++) out.push(rows.get(cur.id)!);
    return out;
  };
  for (const [adId, d] of lastSpend)
    for (const r of chain(adId)) {
      if (!r.last_spend || d > r.last_spend) r.last_spend = d;
      if (rows.get(adId)?.tracked) r.tracked = true;
    }

  const totals = zero();
  const perAd = db
    .prepare(
      `SELECT ad_id, SUM(spend) spend, SUM(impressions) impressions, SUM(reach) reach, SUM(link_clicks) link_clicks, SUM(purchases) platform_purchases,
              SUM(purchase_value) platform_value, SUM(add_to_cart) add_to_cart, SUM(checkouts) checkouts
       FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ? GROUP BY ad_id`,
    )
    .all(platform, from, to) as unknown as (Partial<AdMetrics> & { ad_id: string })[];
  for (const r of perAd) {
    const { ad_id, ...m } = r;
    add(totals, m);
    for (const row of chain(ad_id)) add(row, m);
  }

  // Store orders from Meta ads, matched by their UTM tags: ad id, else ad set id, else campaign id or name.
  const campaignByName = new Map(objects.filter((o) => o.level === 'campaign').map((o) => [o.name.trim().toLowerCase(), o.id]));
  const metaOrders = db
    .prepare(`SELECT o.id, o.total, o.attr_campaign, o.attr_term, o.attr_content, ${ORDER_DATE} AS day FROM orders o WHERE o.attr_channel = ? AND ${SOLD} AND ${ORDER_DATE} BETWEEN ? AND ?`)
    .all(`${platform}_ads`, from, to) as { id: number; total: number; attr_campaign: string | null; attr_term: string | null; attr_content: string | null; day: string }[];
  let unmatched = 0;
  let unmatchedRevenue = 0;
  const storeByDay = new Map<string, { revenue: number; orders: number }>();
  const countDay = (day: string, total: number) => {
    const d = storeByDay.get(day) ?? { revenue: 0, orders: 0 };
    d.revenue += total;
    d.orders++;
    storeByDay.set(day, d);
  };
  const campaignOf = new Map<number, string | null>();
  for (const o of metaOrders) {
    countDay(o.day, o.total);
    add(totals, { store_orders: 1, store_revenue: o.total });
    const key =
      [o.attr_content, o.attr_term, o.attr_campaign].find((k) => k && byId.has(k)) ??
      (o.attr_campaign ? campaignByName.get(o.attr_campaign.trim().toLowerCase()) : undefined);
    if (!key) {
      unmatched++;
      unmatchedRevenue += o.total;
      campaignOf.set(o.id, null);
      continue;
    }
    const path = chain(key);
    for (const row of path) add(row, { store_orders: 1, store_revenue: o.total });
    campaignOf.set(o.id, path[path.length - 1]?.id ?? null);
  }

  // Orders that used a campaign's own discount code count for that campaign too (once).
  if (coupons.size) {
    const byCode = new Map([...coupons].map(([cid, code]) => [code, cid]));
    const withCodes = db
      .prepare(`SELECT o.id, o.total, o.coupon_codes, ${ORDER_DATE} AS day FROM orders o WHERE o.coupon_codes IS NOT NULL AND ${SOLD} AND ${ORDER_DATE} BETWEEN ? AND ?`)
      .all(from, to) as { id: number; total: number; coupon_codes: string; day: string }[];
    for (const o of withCodes) {
      const cid = o.coupon_codes.split(',').map((c) => byCode.get(c)).find(Boolean);
      const camp = cid ? rows.get(cid) : undefined;
      if (!cid || !camp) continue;
      camp.coupon_orders++;
      if (campaignOf.get(o.id) === cid) continue; // already counted from its URL tags
      add(camp, { store_orders: 1, store_revenue: o.total });
      if (campaignOf.has(o.id)) {
        // Counted in the totals already, but unmatched: now it has a campaign.
        if (campaignOf.get(o.id) === null) {
          unmatched--;
          unmatchedRevenue -= o.total;
        }
        continue;
      }
      add(totals, { store_orders: 1, store_revenue: o.total });
      countDay(o.day, o.total);
    }
  }

  // Tree: campaigns > ad sets > ads, keeping what spent, sold or is running now.
  const keep = (r: AdRow) => r.spend > 0 || r.store_orders > 0 || r.status === 'ACTIVE';
  for (const o of objects) {
    if (o.level === 'campaign' || !o.parent_id) continue;
    const parent = rows.get(o.parent_id);
    const row = rows.get(o.id)!;
    if (parent && keep(row)) parent.children.push(row);
  }
  const bySpend = (a: AdRow, b: AdRow) => b.spend - a.spend || b.store_revenue - a.store_revenue || a.name.localeCompare(b.name);
  const campaigns = objects
    .filter((o) => o.level === 'campaign')
    .map((o) => rows.get(o.id)!)
    .filter(keep);
  const sortTree = (list: AdRow[]) => {
    list.sort(bySpend);
    for (const r of list) sortTree(r.children);
  };
  sortTree(campaigns);
  return { rows, objects, campaigns, totals, storeByDay, unmatched, unmatchedRevenue };
}

// ---------- alerts ----------

/**
 * Running ads that are burning money: no orders in the last 14 days after spending what an order is
 * worth, or a cost per order this week more than twice the month before.
 */
export function adAlerts(db: Db, e: OrderEconomics, today = indiaToday(), platform: AdPlatform = 'meta'): AdAlert[] {
  const limit = Math.max(e.target_cpa, e.break_even_cpa ?? e.target_cpa * 3);
  const recent = build(db, shift(today, -13), today, platform);
  const week = build(db, shift(today, -6), today, platform);
  const before = build(db, shift(today, -34), shift(today, -7), platform);
  // Meta is judged ad by ad; Google keeps results per campaign.
  const unit = platform === 'meta' ? 'ad' : 'campaign';
  const campaignName = (r: ObjectRow) => (r.level === 'campaign' ? 'Google Ads' : r.campaign_id ? (recent.rows.get(r.campaign_id)?.name ?? '') : '');
  const out: AdAlert[] = [];
  for (const o of recent.objects) {
    if (o.level !== unit || o.status !== 'ACTIVE') continue;
    const r = recent.rows.get(o.id)!;
    if (r.spend <= 0) continue;
    if (r.tracked && r.store_orders === 0 && r.spend >= limit) {
      out.push({ ad_id: o.id, name: o.name, campaign: campaignName(o), kind: 'no_orders', message: `${rupees(r.spend)} spent in the last 14 days with no store orders (one order is worth ${rupees(limit)}).` });
      continue;
    }
    const w = week.rows.get(o.id)!;
    const b = before.rows.get(o.id)!;
    if (b.store_orders >= 2 && w.spend >= e.target_cpa) {
      const was = b.spend / b.store_orders;
      const now = w.store_orders ? w.spend / w.store_orders : null;
      if (now == null ? w.spend > 2 * was : now > 2 * was)
        out.push({
          ad_id: o.id,
          name: o.name,
          campaign: campaignName(o),
          kind: 'cost_jump',
          message: now == null ? `${rupees(w.spend)} this week with no orders; it used to get one per ${rupees(was)}.` : `Cost per order jumped to ${rupees(now)} this week from ${rupees(was)}.`,
        });
    }
  }
  return out;
}

// ---------- written analysis (saved) ----------

/** Where each platform's written analysis is kept. */
export const analysisKey = (platform: AdPlatform) => (platform === 'meta' ? 'marketing_analysis' : 'google_ads_analysis');

export function savedAnalysis(db: Db, platform: AdPlatform = 'meta'): MarketingAnalysis | null {
  try {
    return JSON.parse(getSetting(db, analysisKey(platform)) || 'null');
  } catch {
    return null;
  }
}

// ---------- the overview ----------

export function marketingOverview(
  db: Db,
  from: string,
  to: string,
  meta: MetaAdsStatus,
  opts: { analysisReady?: boolean; today?: string; platform?: AdPlatform } = {},
): MarketingOverview {
  const platform = opts.platform ?? 'meta';
  const isMeta = platform === 'meta';
  const b = build(db, from, to, platform);
  const economics = orderEconomics(db, opts.today);
  const setVerdicts = (list: AdRow[]) => {
    for (const r of list) {
      r.verdict = judge(r, economics);
      if (!isMeta && r.verdict?.verdict === 'untracked') r.verdict.reason = "No tracking on this campaign yet, so store orders can't be tied to it. Set the Final URL suffix below.";
      setVerdicts(r.children);
    }
  };
  setVerdicts(b.campaigns);

  // Spend and sales per day.
  const daily = new Map(
    (
      db
        .prepare('SELECT date, SUM(spend) spend, SUM(purchase_value) platform_value FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ? GROUP BY date')
        .all(platform, from, to) as { date: string; spend: number; platform_value: number }[]
    ).map((d) => [d.date, d]),
  );
  const days: MarketingDay[] = [];
  for (let d = from, n = 0; d <= to && n < 800; d = nextDay(d), n++) {
    const a = daily.get(d);
    const s = b.storeByDay.get(d);
    days.push({ date: d, spend: a?.spend ?? 0, platform_value: a?.platform_value ?? 0, store_revenue: s?.revenue ?? 0, store_orders: s?.orders ?? 0 });
  }

  // Where every website sale in the period came from.
  const channelRows = db
    .prepare(
      `SELECT COALESCE(o.attr_channel, 'unknown') channel, COUNT(*) orders, SUM(o.total) revenue FROM orders o
       WHERE o.channel = 'website' AND ${SOLD} AND ${ORDER_DATE} BETWEEN ? AND ? GROUP BY 1`,
    )
    .all(from, to) as unknown as ChannelShare[];
  const channels = channelRows
    .map((c) => ({ ...c, channel: (ORDER_CHANNELS as readonly string[]).includes(c.channel) ? c.channel : ('other' as OrderAttrChannel) }))
    .sort((a, b) => b.revenue - a.revenue);
  const website = channels.reduce((n, c) => n + c.orders, 0);
  const attributed = channels.filter((c) => c.channel !== 'unknown').reduce((n, c) => n + c.orders, 0);

  return {
    from,
    to,
    platform,
    meta,
    totals: b.totals,
    days,
    campaigns: b.campaigns,
    channels,
    website_orders: website,
    attributed_orders: attributed,
    unmatched_meta_orders: b.unmatched,
    unmatched_meta_revenue: b.unmatchedRevenue,
    ...adBursts(db, undefined, platform),
    economics,
    alerts: adAlerts(db, economics, opts.today, platform),
    coupons: listCoupons(db, opts.today),
    analysis: savedAnalysis(db, platform),
    analysis_ready: !!opts.analysisReady,
  };
}

/** Gives a campaign its own discount code (or takes it away with null). */
export function setCampaignCoupon(db: Db, campaignId: string, code: string | null, platform: AdPlatform = 'meta') {
  if (!code) db.prepare('DELETE FROM ad_coupons WHERE platform = ? AND campaign_id = ?').run(platform, campaignId);
  else
    db.prepare('INSERT INTO ad_coupons (platform, campaign_id, code) VALUES (?, ?, ?) ON CONFLICT(platform, campaign_id) DO UPDATE SET code = excluded.code').run(
      platform,
      campaignId,
      code.trim().toLowerCase(),
    );
}

const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// ---------- did past ads move sales? ----------

/** Store orders that were real sales (the store's full history, imported with customers). */
const STORE_SOLD = "status NOT IN ('cancelled', 'failed', 'refunded', 'pending', 'checkout-draft', 'trash', 'on-hold', 'draft')";
const STORE_DATE = "date(created_at, '+330 minutes')";
const span = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;
const AFTER_DAYS = 3; // orders often come a few days after someone sees an ad
const BEFORE_DAYS = 14;

/**
 * Each campaign's run against store sales: orders while it ran (and 3 days after) versus the 14 days
 * before. Works for old ads that had no tracking, because it only needs dates.
 */
export function adBursts(db: Db, today = new Date().toISOString().slice(0, 10), platform: AdPlatform = 'meta'): { bursts: AdBurst[]; with_without: SalesWithAndWithoutAds | null } {
  const runs = db
    .prepare(
      `SELECT c.id campaign_id, c.name, MIN(d.date) start, MAX(d.date) end, SUM(d.spend) spend, SUM(d.link_clicks) link_clicks
       FROM ad_daily d JOIN ad_objects a ON a.platform = d.platform AND a.id = d.ad_id JOIN ad_objects c ON c.platform = a.platform AND c.id = a.campaign_id
       WHERE d.platform = ? AND d.spend > 0 GROUP BY c.id ORDER BY start DESC`,
    )
    .all(platform) as { campaign_id: string; name: string; start: string; end: string; spend: number; link_clicks: number }[];
  if (!runs.length || !db.prepare(`SELECT 1 FROM store_orders WHERE ${STORE_SOLD} LIMIT 1`).get()) return { bursts: [], with_without: null };

  const sales = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) revenue FROM store_orders WHERE ${STORE_SOLD} AND ${STORE_DATE} BETWEEN ? AND ?`);
  const otherSpend = db.prepare(
    `SELECT 1 FROM ad_daily d JOIN ad_objects a ON a.platform = d.platform AND a.id = d.ad_id
     WHERE d.platform = ? AND d.spend > 0 AND a.campaign_id != ? AND d.date BETWEEN ? AND ? LIMIT 1`,
  );
  const bursts = runs.map((r) => {
    const end = shift(r.end, AFTER_DAYS) < today ? shift(r.end, AFTER_DAYS) : today;
    const bFrom = shift(r.start, -BEFORE_DAYS);
    const bTo = shift(r.start, -1);
    const during = sales.get(r.start, end) as { n: number; revenue: number };
    const before = sales.get(bFrom, bTo) as { n: number; revenue: number };
    return {
      ...r,
      during_days: span(r.start, end),
      during_orders: during.n,
      during_revenue: during.revenue,
      before_days: BEFORE_DAYS,
      before_orders: before.n,
      before_revenue: before.revenue,
      overlaps: !!otherSpend.get(platform, r.campaign_id, bFrom, bTo),
    };
  });

  // Every day since the first ad: days with ads running versus quiet days.
  const since = runs[runs.length - 1].start;
  // A day counts as an ad day when ads ran on it or up to 3 days before (people buy a few days later).
  const adDays = new Set<string>();
  for (const { date } of db.prepare('SELECT DISTINCT date FROM ad_daily WHERE platform = ? AND spend > 0').all(platform) as { date: string }[])
    for (let k = 0; k <= AFTER_DAYS; k++) adDays.add(shift(date, k));
  const perDay = new Map(
    (
      db
        .prepare(`SELECT ${STORE_DATE} day, COUNT(*) n, SUM(total) revenue FROM store_orders WHERE ${STORE_SOLD} AND ${STORE_DATE} BETWEEN ? AND ? GROUP BY 1`)
        .all(since, today) as { day: string; n: number; revenue: number }[]
    ).map((d) => [d.day, d]),
  );
  const ww: SalesWithAndWithoutAds = { since, ad_days: 0, ad_day_orders: 0, ad_day_revenue: 0, quiet_days: 0, quiet_day_orders: 0, quiet_day_revenue: 0 };
  for (let d = since, n = 0; d <= today && n < 4000; d = shift(d, 1), n++) {
    const s = perDay.get(d);
    if (adDays.has(d)) {
      ww.ad_days++;
      ww.ad_day_orders += s?.n ?? 0;
      ww.ad_day_revenue += s?.revenue ?? 0;
    } else {
      ww.quiet_days++;
      ww.quiet_day_orders += s?.n ?? 0;
      ww.quiet_day_revenue += s?.revenue ?? 0;
    }
  }
  return { bursts, with_without: ww };
}


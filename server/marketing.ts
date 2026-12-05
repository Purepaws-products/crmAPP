// Marketing overview: ad spend and results next to the store orders the ads actually brought in.
import type { Db } from './db.ts';
import { ORDER_CHANNELS, type AdBurst, type AdLevel, type AdMetrics, type SalesWithAndWithoutAds, type AdRow, type ChannelShare, type MarketingDay, type MarketingOverview, type MetaAdsStatus, type OrderAttrChannel } from '../shared/marketing.ts';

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
}

export function marketingOverview(db: Db, from: string, to: string, meta: MetaAdsStatus): MarketingOverview {
  const objects = db
    .prepare("SELECT id, level, parent_id, campaign_id, name, status, objective, daily_budget, thumbnail_url, headline, body FROM ad_objects WHERE platform = 'meta'")
    .all() as unknown as ObjectRow[];
  const byId = new Map(objects.map((o) => [o.id, o]));
  const rows = new Map<string, AdRow>(
    objects.map((o) => [
      o.id,
      { ...zero(), id: o.id, level: o.level, name: o.name, status: o.status, daily_budget: o.daily_budget, objective: o.objective, thumbnail_url: o.thumbnail_url, headline: o.headline, body: o.body, children: [] },
    ]),
  );

  // Ancestors of an object, itself first: ad -> ad set -> campaign.
  const chain = (id: string) => {
    const out: AdRow[] = [];
    for (let cur = byId.get(id), n = 0; cur && n < 3; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined, n++) out.push(rows.get(cur.id)!);
    return out;
  };

  const totals = zero();
  const perAd = db
    .prepare(
      `SELECT ad_id, SUM(spend) spend, SUM(impressions) impressions, SUM(reach) reach, SUM(link_clicks) link_clicks, SUM(purchases) platform_purchases,
              SUM(purchase_value) platform_value, SUM(add_to_cart) add_to_cart, SUM(checkouts) checkouts
       FROM ad_daily WHERE platform = 'meta' AND date BETWEEN ? AND ? GROUP BY ad_id`,
    )
    .all(from, to) as unknown as (Partial<AdMetrics> & { ad_id: string })[];
  for (const r of perAd) {
    const { ad_id, ...m } = r;
    add(totals, m);
    for (const row of chain(ad_id)) add(row, m);
  }

  // Store orders from Meta ads, matched by their UTM tags: ad id, else ad set id, else campaign id or name.
  const campaignByName = new Map(objects.filter((o) => o.level === 'campaign').map((o) => [o.name.trim().toLowerCase(), o.id]));
  const metaOrders = db
    .prepare(`SELECT o.total, o.attr_campaign, o.attr_term, o.attr_content, ${ORDER_DATE} AS day FROM orders o WHERE o.attr_channel = 'meta_ads' AND ${SOLD} AND ${ORDER_DATE} BETWEEN ? AND ?`)
    .all(from, to) as { total: number; attr_campaign: string | null; attr_term: string | null; attr_content: string | null; day: string }[];
  let unmatched = 0;
  let unmatchedRevenue = 0;
  const storeByDay = new Map<string, { revenue: number; orders: number }>();
  for (const o of metaOrders) {
    const d = storeByDay.get(o.day) ?? { revenue: 0, orders: 0 };
    d.revenue += o.total;
    d.orders++;
    storeByDay.set(o.day, d);
    add(totals, { store_orders: 1, store_revenue: o.total });
    const key =
      [o.attr_content, o.attr_term, o.attr_campaign].find((k) => k && byId.has(k)) ??
      (o.attr_campaign ? campaignByName.get(o.attr_campaign.trim().toLowerCase()) : undefined);
    if (!key) {
      unmatched++;
      unmatchedRevenue += o.total;
      continue;
    }
    for (const row of chain(key)) add(row, { store_orders: 1, store_revenue: o.total });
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

  // Spend and sales per day.
  const daily = new Map(
    (
      db
        .prepare("SELECT date, SUM(spend) spend, SUM(purchase_value) platform_value FROM ad_daily WHERE platform = 'meta' AND date BETWEEN ? AND ? GROUP BY date")
        .all(from, to) as { date: string; spend: number; platform_value: number }[]
    ).map((d) => [d.date, d]),
  );
  const days: MarketingDay[] = [];
  for (let d = from, n = 0; d <= to && n < 800; d = nextDay(d), n++) {
    const a = daily.get(d);
    const s = storeByDay.get(d);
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
    meta,
    totals,
    days,
    campaigns,
    channels,
    website_orders: website,
    attributed_orders: attributed,
    unmatched_meta_orders: unmatched,
    unmatched_meta_revenue: unmatchedRevenue,
    ...adBursts(db),
  };
}

const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

// ---------- did past ads move sales? ----------

/** Store orders that were real sales (the store's full history, imported with customers). */
const STORE_SOLD = "status NOT IN ('cancelled', 'failed', 'refunded', 'pending', 'checkout-draft', 'trash', 'on-hold', 'draft')";
const STORE_DATE = "date(created_at, '+330 minutes')";
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const span = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000) + 1;
const AFTER_DAYS = 3; // orders often come a few days after someone sees an ad
const BEFORE_DAYS = 14;

/**
 * Each campaign's run against store sales: orders while it ran (and 3 days after) versus the 14 days
 * before. Works for old ads that had no tracking, because it only needs dates.
 */
export function adBursts(db: Db, today = new Date().toISOString().slice(0, 10)): { bursts: AdBurst[]; with_without: SalesWithAndWithoutAds | null } {
  const runs = db
    .prepare(
      `SELECT c.id campaign_id, c.name, MIN(d.date) start, MAX(d.date) end, SUM(d.spend) spend, SUM(d.link_clicks) link_clicks
       FROM ad_daily d JOIN ad_objects a ON a.platform = d.platform AND a.id = d.ad_id JOIN ad_objects c ON c.platform = a.platform AND c.id = a.campaign_id
       WHERE d.platform = 'meta' AND d.spend > 0 GROUP BY c.id ORDER BY start DESC`,
    )
    .all() as { campaign_id: string; name: string; start: string; end: string; spend: number; link_clicks: number }[];
  if (!runs.length || !db.prepare(`SELECT 1 FROM store_orders WHERE ${STORE_SOLD} LIMIT 1`).get()) return { bursts: [], with_without: null };

  const sales = db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(total), 0) revenue FROM store_orders WHERE ${STORE_SOLD} AND ${STORE_DATE} BETWEEN ? AND ?`);
  const otherSpend = db.prepare(
    `SELECT 1 FROM ad_daily d JOIN ad_objects a ON a.platform = d.platform AND a.id = d.ad_id
     WHERE d.platform = 'meta' AND d.spend > 0 AND a.campaign_id != ? AND d.date BETWEEN ? AND ? LIMIT 1`,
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
      overlaps: !!otherSpend.get(r.campaign_id, bFrom, bTo),
    };
  });

  // Every day since the first ad: days with ads running versus quiet days.
  const since = runs[runs.length - 1].start;
  // A day counts as an ad day when ads ran on it or up to 3 days before (people buy a few days later).
  const adDays = new Set<string>();
  for (const { date } of db.prepare("SELECT DISTINCT date FROM ad_daily WHERE platform = 'meta' AND spend > 0").all() as { date: string }[])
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


// Ads → Insights (see shared/ad-intel.ts). All worked out here from what the syncs stored; Claude is
// only asked for extra test ideas when the owner presses the button, and gets totals, never people.
import { z } from 'zod';
import type { Db } from './db.ts';
import { getSetting, setSetting } from './db.ts';
import { marketingOverview, marketingSettings } from './marketing.ts';
import { audienceProfile, audienceText, stateName } from './audience.ts';
import { buyerInsights } from './buyer-insights.ts';
import { cleanPincode, googleBuyers } from './google-plan.ts';
import { adAnalytics } from './ad-analytics.ts';
import { sold } from './sold.ts';
import type { ContentCaller } from './content-ai.ts';
import type { MetaAdsStatus } from '../shared/marketing.ts';
import type { AudienceIntel, Grain, IdeaList, IncomeMap, PeopleRow, PerfNumbers, PerfPeriod, Performance, SplitRow, TestIdea } from '../shared/ad-intel.ts';

type Status = { meta: MetaAdsStatus; google: MetaAdsStatus };

const SOLD = sold('o');
const IST = "'+330 minutes'";
const DAY = 86_400_000;
const indiaToday = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------- performance by period ----------

/** How many periods each view shows, newest last. */
const SHOWN: Record<Grain, number> = { day: 30, week: 12, month: 12, quarter: 8, year: 4 };

/** The first day of the period a date falls in. Weeks start on Monday; years are April to March. */
export function periodStart(grain: Grain, date: string): string {
  const [y, m] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  const first = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}-01`;
  if (grain === 'day') return date;
  if (grain === 'week') return addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7));
  if (grain === 'month') return first(y, m);
  if (grain === 'quarter') return first(y, m - ((m - 1) % 3));
  return first(m >= 4 ? y : y - 1, 4);
}

function nextStart(grain: Grain, start: string): string {
  if (grain === 'day') return addDays(start, 1);
  if (grain === 'week') return addDays(start, 7);
  const d = new Date(`${start}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + (grain === 'month' ? 1 : grain === 'quarter' ? 3 : 12));
  return d.toISOString().slice(0, 10);
}

export function periodLabel(grain: Grain, start: string): string {
  const [y, m, d] = start.split('-').map(Number);
  if (grain === 'day' || grain === 'week') return `${d} ${MONTHS[m - 1]}`;
  if (grain === 'month') return `${MONTHS[m - 1]} ${String(y).slice(2)}`;
  if (grain === 'quarter') return `${MONTHS[m - 1]}–${MONTHS[m + 1]} ${String(y).slice(2)}`;
  return `FY ${y}-${String(y + 1).slice(2)}`;
}

const zero = (): PerfNumbers => ({ spend: 0, impressions: 0, clicks: 0, landing_views: 0, video_views: 0, engagements: 0, add_to_cart: 0, checkouts: 0, purchases: 0, orders: 0, revenue: 0 });

export function performance(db: Db, grain: Grain, status: Status, today = indiaToday()): Performance {
  const first = (db.prepare('SELECT MIN(date) d FROM ad_daily WHERE spend > 0').get() as { d: string | null }).d;
  // Period starts, walked forward from far enough back, cut to the newest few.
  const yearAgo = addDays(today, -370);
  let from = periodStart(grain, addDays(today, -{ day: 40, week: 100, month: 400, quarter: 800, year: 1500 }[grain]));
  const starts: string[] = [];
  for (let s = from; s <= today; s = nextStart(grain, s)) starts.push(s);
  const periods: PerfPeriod[] = starts.slice(-SHOWN[grain]).map((start) => {
    const end = addDays(nextStart(grain, start), -1);
    return { start, end, label: periodLabel(grain, start), partial: end >= today, meta: zero(), google: zero(), all_orders: 0, all_revenue: 0 };
  });
  from = periods[0].start;
  const byStart = new Map(periods.map((p) => [p.start, p]));
  const span = from < yearAgo ? from : yearAgo;
  const calendar = new Map<string, Performance['calendar'][number]>();
  for (let d = yearAgo; d <= today; d = addDays(d, 1)) calendar.set(d, { date: d, spend: 0, orders: 0, ad_orders: 0 });

  for (const platform of ['meta', 'google'] as const) {
    for (const r of db
      .prepare(
        `SELECT date, SUM(spend) spend, SUM(impressions) impressions, SUM(link_clicks) clicks, SUM(landing_views) landing_views, SUM(video_views) video_views,
           SUM(engagements) engagements, SUM(add_to_cart) add_to_cart, SUM(checkouts) checkouts, SUM(purchases) purchases
         FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ? GROUP BY date`,
      )
      .all(platform, span, today) as unknown as (Omit<PerfNumbers, 'orders' | 'revenue'> & { date: string })[]) {
      const p = byStart.get(periodStart(grain, r.date))?.[platform];
      if (p) for (const k of ['spend', 'impressions', 'clicks', 'landing_views', 'video_views', 'engagements', 'add_to_cart', 'checkouts', 'purchases'] as const) p[k] += r[k];
      const c = calendar.get(r.date);
      if (c) c.spend += r.spend;
    }
    // Store orders tied to ads: the same rules as the Ads page (link tags and discount codes).
    for (const d of marketingOverview(db, span, today, status[platform], { platform, today }).days) {
      const p = byStart.get(periodStart(grain, d.date))?.[platform];
      if (p) (p.orders += d.store_orders), (p.revenue += d.store_revenue);
      const c = calendar.get(d.date);
      if (c) c.ad_orders += d.store_orders;
    }
  }
  for (const r of db
    .prepare(`SELECT date(o.placed_at, ${IST}) d, COUNT(*) n, COALESCE(SUM(o.total), 0) rev FROM orders o WHERE ${SOLD} AND date(o.placed_at, ${IST}) BETWEEN ? AND ? GROUP BY d`)
    .all(span, today) as { d: string; n: number; rev: number }[]) {
    const p = byStart.get(periodStart(grain, r.d));
    if (p) (p.all_orders += r.n), (p.all_revenue += r.rev);
    const c = calendar.get(r.d);
    if (c) c.orders += r.n;
  }
  return { grain, periods, calendar: [...calendar.values()], first_ad_day: first };
}

// ---------- audience ----------

const GENDERS: Record<string, string> = { male: 'Men', female: 'Women', unknown: 'Not said' };
const PLACE_NAMES: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Other apps', messenger: 'Messenger', threads: 'Threads', whatsapp: 'WhatsApp' };
const DEVICES: Record<string, string> = { iphone: 'iPhone', ipad: 'iPad', ipod: 'iPod', android_smartphone: 'Android phone', android_tablet: 'Android tablet', desktop: 'Computer', other: 'Other' };

const add = (m: Map<string, SplitRow>, label: string, r: Omit<SplitRow, 'label'>) => {
  const x = m.get(label) ?? { label, spend: 0, impressions: 0, clicks: 0, add_to_cart: 0, purchases: 0 };
  x.spend += r.spend;
  x.impressions += r.impressions;
  x.clicks += r.clicks;
  x.add_to_cart += r.add_to_cart;
  x.purchases += r.purchases;
  m.set(label, x);
};

export function audienceIntel(db: Db, months: number, today = indiaToday()): AudienceIntel {
  const since = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
  since.setUTCMonth(since.getUTCMonth() - (months - 1));
  const from = months ? since.toISOString().slice(0, 7) : '0000-00';
  const rows = db
    .prepare("SELECT breakdown, seg_a a, seg_b b, month, spend, impressions, clicks, add_to_cart, purchases FROM ad_audience WHERE platform = 'meta' AND month >= ?")
    .all(from) as unknown as (Omit<SplitRow, 'label'> & { breakdown: string; a: string; b: string; month: string })[];

  const people: PeopleRow[] = [];
  const maps = { placement: new Map<string, SplitRow>(), device: new Map<string, SplitRow>(), region: new Map<string, SplitRow>(), hour: new Map<string, SplitRow>() };
  for (const r of rows) {
    if (r.breakdown === 'age_gender') {
      people.push({ label: `${GENDERS[r.b] ?? r.b} ${r.a}`, month: r.month, age: r.a, gender: GENDERS[r.b] ?? r.b, spend: r.spend, impressions: r.impressions, clicks: r.clicks, add_to_cart: r.add_to_cart, purchases: r.purchases });
    } else if (r.breakdown === 'placement') {
      const spot = r.b.replace(/^(facebook|instagram)_/, '').replaceAll('_', ' ').trim();
      add(maps.placement, `${PLACE_NAMES[r.a] ?? r.a}${spot && spot !== 'unknown' ? ` ${spot}` : ''}`, r);
    } else if (r.breakdown === 'device') add(maps.device, DEVICES[r.a] ?? r.a, r);
    else if (r.breakdown === 'region') add(maps.region, stateName(r.a) ?? r.a, r);
    // Meta writes hours as "14:00:00 - 14:59:59".
    else if (r.breakdown === 'hour') add(maps.hour, r.a.slice(0, 2), r);
  }
  const bySpend = (m: Map<string, SplitRow>) => [...m.values()].sort((a, b) => b.spend - a.spend);

  const google = db.prepare('SELECT kind, label, spend, impressions, clicks, conversions FROM google_insights ORDER BY spend DESC').all() as unknown as { kind: string; label: string; spend: number; impressions: number; clicks: number; conversions: number }[];
  const g = (kind: string): SplitRow[] => google.filter((r) => r.kind === kind).map((r) => ({ label: r.label, spend: r.spend, impressions: r.impressions, clicks: r.clicks, add_to_cart: 0, purchases: r.conversions }));

  const hours = Array<number>(24).fill(0);
  for (const r of db
    .prepare(`SELECT CAST(strftime('%H', o.placed_at, ${IST}) AS INTEGER) h, COUNT(*) n FROM orders o WHERE ${SOLD} AND o.channel IN ('website', 'whatsapp') AND substr(date(o.placed_at, ${IST}), 1, 7) >= ? GROUP BY h`)
    .all(from) as { h: number; n: number }[])
    hours[r.h] = r.n;

  const out: AudienceIntel = {
    months,
    meta: {
      people,
      placement: bySpend(maps.placement),
      device: bySpend(maps.device),
      region: bySpend(maps.region),
      hour: [...maps.hour.values()].sort((a, b) => a.label.localeCompare(b.label)),
      synced_at: getSetting(db, 'ad_audience_at') || null,
      error: getSetting(db, 'ad_audience_error') || null,
    },
    google: { age: g('age'), gender: g('gender'), income: g('income'), device: g('device'), region: g('region'), hour: g('hour'), weekday: g('weekday'), synced_at: getSetting(db, 'google_insights_at') || null },
    store_hours: hours,
    patterns: [],
  };
  out.patterns = patterns(out);
  return out;
}

/** Plain sentences about who responds. Groups with very little money behind them are ignored. */
export function patterns(a: AudienceIntel): string[] {
  const out: string[] = [];
  const total = a.meta.people.reduce((s, r) => s + r.spend, 0);
  const enough = (r: SplitRow) => r.spend >= Math.max(100, total * 0.03) && r.impressions >= 1000;
  const group = (rows: SplitRow[], key: (r: SplitRow) => string) => {
    const m = new Map<string, SplitRow>();
    for (const r of rows) add(m, key(r), r);
    return [...m.values()];
  };
  const clickers = (what: string, rows: SplitRow[]) => {
    const x = rows.filter(enough).sort((p, q) => q.clicks / q.impressions - p.clicks / p.impressions);
    if (x.length < 2) return;
    const [best, worst] = [x[0], x.at(-1)!];
    const ratio = best.clicks / best.impressions / Math.max(worst.clicks / worst.impressions, 1e-9);
    if (ratio >= 1.25) out.push(`${what}: ${best.label} clicks ${ratio.toFixed(1)}× as often as ${worst.label} (${rupees(best.spend / Math.max(best.clicks, 1))} against ${rupees(worst.spend / Math.max(worst.clicks, 1))} a click).`);
  };
  const people = a.meta.people as PeopleRow[];
  clickers('Age', group(people, (r) => (r as PeopleRow).age));
  clickers('Gender', group(people.filter((r) => r.gender !== 'Not said'), (r) => (r as PeopleRow).gender));
  clickers('Placement', a.meta.placement);
  clickers('Device', a.meta.device);
  const buys = group(people, (r) => r.label).filter((r) => r.purchases >= 3);
  if (buys.length >= 2) {
    const x = buys.sort((p, q) => p.spend / p.purchases - q.spend / q.purchases);
    out.push(`Cheapest Meta purchases: ${x[0].label} at ${rupees(x[0].spend / x[0].purchases)} each; dearest ${x.at(-1)!.label} at ${rupees(x.at(-1)!.spend / x.at(-1)!.purchases)}.`);
  }
  // Is the audience shifting? The last three months of spend against everything before.
  const months = [...new Set(people.map((r) => r.month))].sort();
  if (months.length >= 6) {
    const recent = new Set(months.slice(-3));
    const share = (rows: PeopleRow[]) => {
      const t = rows.reduce((s, r) => s + r.clicks, 0);
      const m = new Map<string, number>();
      for (const r of rows) m.set(r.age, (m.get(r.age) ?? 0) + r.clicks / Math.max(t, 1));
      return m;
    };
    const now = share(people.filter((r) => recent.has(r.month)));
    const before = share(people.filter((r) => !recent.has(r.month)));
    const moved = [...now].map(([age, s]) => ({ age, d: s - (before.get(age) ?? 0) })).sort((p, q) => Math.abs(q.d) - Math.abs(p.d))[0];
    if (moved && Math.abs(moved.d) >= 0.05) out.push(`In the last three months, ages ${moved.age} made up ${pct(Math.abs(moved.d))} ${moved.d > 0 ? 'more' : 'less'} of all clicks than before.`);
  }
  const orders = a.store_hours.reduce((s, n) => s + n, 0);
  if (orders >= 20) {
    const h = peakHours(a.store_hours);
    out.push(`${pct(h.share)} of store orders arrive between ${clock(h.from)} and ${clock((h.from + 3) % 24)} (India time).`);
  }
  if (a.google.income.some((r) => r.clicks >= 20)) {
    const x = a.google.income.filter((r) => r.clicks >= 20).sort((p, q) => q.clicks / Math.max(q.impressions, 1) - p.clicks / Math.max(p.impressions, 1))[0];
    out.push(`On Google, the household income group that clicks most is ${x.label}.`);
  }
  return out;
}

const clock = (h: number) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`;
function peakHours(hours: number[]) {
  const three = (h: number) => hours[h] + hours[(h + 1) % 24] + hours[(h + 2) % 24];
  let from = 0;
  for (let h = 1; h < 24; h++) if (three(h) > three(from)) from = h;
  return { from, share: three(from) / Math.max(1, hours.reduce((s, n) => s + n, 0)) };
}

// ---------- income map ----------

export function incomeMap(db: Db, today = indiaToday()): IncomeMap {
  const b = googleBuyers(db, today);
  const pins = db
    .prepare(`SELECT o.postcode FROM orders o WHERE ${SOLD} AND o.channel IN ('website', 'whatsapp') AND date(o.placed_at, ${IST}) BETWEEN ? AND ?`)
    .all(b.since, today) as { postcode: string | null }[];
  return { since: b.since, states: b.map, pincodes: b.pincodes, tiers: b.tiers, orders: b.orders, with_pincode: pins.filter((o) => cleanPincode(o.postcode)).length };
}

// ---------- test suggestions ----------

const ANGLES = ['Taste and heat, close-up of the jerky', 'Protein snack for work, gym and travel', 'Made in small batches in Kochi'];
const EVERYONE = { age_min: 18, age_max: 65, gender: 'all' as const, states: [] as string[] };
const DAYS = 7;

export function testIdeas(db: Db, status: Status, today = indiaToday()): { ideas: TestIdea[]; cpc: number; cpc_measured: boolean } {
  const profile = audienceProfile(db);
  const buyers = buyerInsights(db);
  const map = incomeMap(db, today);
  const a = adAnalytics(db, addDays(today, -30), addDays(today, -1), status);
  const target = marketingSettings(db).target_cpa;
  const clicks = db.prepare('SELECT COALESCE(SUM(spend), 0) s, COALESCE(SUM(link_clicks), 0) c FROM ad_daily WHERE date >= ?').get(addDays(today, -180)) as { s: number; c: number };
  const measured = clicks.c >= 100;
  const cpc = measured ? Math.round((clicks.s / clicks.c) * 10) / 10 : 8;
  // Enough for about 100 clicks per creative in a week, within sensible limits.
  const daily = Math.min(1000, Math.max(100, Math.ceil((100 * cpc) / DAYS / 10) * 10));

  const out: (TestIdea & { score: number })[] = [];
  const idea = (score: number, i: Pick<TestIdea, 'id' | 'title' | 'why' | 'plan' | 'confidence'> & Partial<TestIdea>) => {
    const angles = i.angles ?? ANGLES;
    const budget = i.daily_budget ?? daily;
    const days = i.days ?? DAYS;
    out.push({
      score,
      platform: 'meta',
      audience: EVERYONE,
      success: `Keep whatever brings store orders for ${rupees(target)} or less. Stop a creative that spends ${rupees(target * 3)} with no order.`,
      link: null,
      ...i,
      angles,
      daily_budget: budget,
      days,
      total: budget * days * Math.max(1, angles.length),
    });
  };

  const known = profile.goal === 'purchases' || profile.goal === 'add_to_cart';
  if (!known)
    idea(100, {
      id: 'learn-who',
      title: 'Find out who actually buys',
      why: profile.goal
        ? `Meta has only ${Math.round(profile.meta_totals.purchases)} purchases and ${Math.round(profile.meta_totals.add_to_cart)} add-to-carts on record, too few to name a buying age or gender.`
        : 'There are no Meta results by age and gender yet.',
      plan: 'Three creatives, everyone 18 to 65 across India, optimised for purchases. Meta finds the buyers and this screen then shows their age and gender.',
      confidence: 'thin',
    });
  else {
    const s = profile.suggestion;
    if (s && (s.age_min > 18 || s.age_max < 65 || s.gender !== 'all'))
      idea(90, {
        id: 'best-audience',
        title: `Aim at ${s.gender === 'all' ? 'everyone' : s.gender} aged ${s.age_min} to ${s.age_max === 65 ? '65+' : s.age_max}`,
        why: s.reasons.slice(0, 2).join(' '),
        plan: 'Run three creatives to this audience only, and compare its cost per order with your open-audience ads.',
        confidence: s.confidence,
        audience: { age_min: s.age_min, age_max: s.age_max, gender: s.gender, states: s.states },
      });
  }

  const storeTotal = map.states.reduce((s, x) => s + x.orders, 0);
  const spendTotal = map.states.reduce((s, x) => s + x.meta_spend, 0);
  if (storeTotal >= 20) {
    const strong = map.states.filter((x) => x.orders / storeTotal >= 0.08 && (!spendTotal || x.meta_spend / spendTotal < (x.orders / storeTotal) * 0.6)).slice(0, 3);
    if (strong.length)
      idea(85, {
        id: 'states-underfed',
        title: `Put ads where orders already come from: ${strong.map((x) => x.name).join(', ')}`,
        why: strong.map((x) => `${x.name} gives ${pct(x.orders / storeTotal)} of orders but got ${spendTotal ? pct(x.meta_spend / spendTotal) : 'none'} of Meta spend`).join('; ') + '.',
        plan: 'Three creatives shown only in these states.',
        confidence: storeTotal >= 100 ? 'strong' : 'some',
        audience: { ...EVERYONE, states: strong.map((x) => x.name) },
      });
    const cold = map.states.filter((x) => spendTotal && x.meta_spend / spendTotal >= 0.1 && x.orders / storeTotal < (x.meta_spend / spendTotal) * 0.4).slice(0, 2);
    if (cold.length)
      idea(60, {
        id: 'states-cold',
        title: `${cold.map((x) => x.name).join(' and ')}: ads run, orders don't follow`,
        why: cold.map((x) => `${x.name} took ${pct(x.meta_spend / spendTotal)} of Meta spend and gave ${pct(x.orders / storeTotal)} of orders`).join('; ') + '.',
        plan: 'One more try with ads written for the state (local language, local food pairing). If it still doesn’t sell, leave the state out.',
        confidence: 'some',
        audience: { ...EVERYONE, states: cold.map((x) => x.name) },
        angles: ['A line in the local language', 'Jerky with a local food or drink'],
      });
  }

  const tier = (k: string) => map.tiers.find((t) => t.tier === k)!;
  const [high, mid, unset] = [tier('high'), tier('mid'), tier('unset')];
  const located = map.tiers.reduce((s, t) => s + t.orders, 0);
  if (located >= 20 && unset.orders / located > 0.2)
    idea(55, {
      id: 'sort-pincodes',
      title: 'Sort more pincodes by income',
      why: `${pct(unset.orders / located)} of orders with a pincode are in areas with no income level yet, so income can't guide ads fully.`,
      plan: 'Open the income map, pick a state and mark its busiest pincodes High, Mid or Low. No ad money needed.',
      confidence: 'some',
      angles: [],
      link: '/marketing/insights?tab=map',
    });
  if (high.orders >= 10 && mid.orders >= 10 && high.aov > mid.aov * 1.15)
    idea(70, {
      id: 'high-income',
      title: 'Offer a bigger pack to high-income areas',
      why: `High-income pincodes order ${rupees(high.aov)} at a time against ${rupees(mid.aov)} in mid-income ones (${high.orders} and ${mid.orders} orders).`,
      plan: 'A Google Search test limited to your high-income pincodes, with a combo or gift pack against a single pack.',
      platform: 'google',
      confidence: high.orders >= 30 && mid.orders >= 30 ? 'strong' : 'some',
      angles: ['Combo or gift pack', 'Single pack'],
      link: '/marketing/google-tests',
    });

  if (profile.goal && profile.goal !== 'clicks') {
    const p = profile.placements.filter((x) => x.verdict === 'strong').sort((x, y) => y.index - x.index)[0];
    if (p)
      idea(50, {
        id: 'placement',
        title: `Make creatives for ${p.label}`,
        why: `${p.label} returns ${p.index.toFixed(1)}× the average result for each rupee (${p.results} results).`,
        plan: 'Make two upright (9:16) creatives made for this spot and run them against your best square one.',
        confidence: p.results >= 30 ? 'strong' : 'some',
      });
  }

  if (buyers.entry.length >= 2)
    idea(75, {
      id: 'lead-product',
      title: `Lead new-customer ads with ${buyers.entry[0].product}`,
      why: `${buyers.entry[0].repeat_rate}% of people whose first pack was ${buyers.entry[0].product} bought again, against ${buyers.entry.at(-1)!.repeat_rate}% for ${buyers.entry.at(-1)!.product}.`,
      plan: 'The same words and audience, a different product in each picture.',
      confidence: buyers.entry[0].customers >= 30 ? 'strong' : 'some',
      angles: [buyers.entry[0].product, buyers.entry[1].product],
    });
  if (buyers.pairs[0]?.orders >= 5)
    idea(45, {
      id: 'combo',
      title: `Try a combo of ${buyers.pairs[0].a} and ${buyers.pairs[0].b}`,
      why: `They were bought together in ${buyers.pairs[0].orders} orders.`,
      plan: 'A combo creative against your best single-product creative.',
      confidence: buyers.pairs[0].orders >= 20 ? 'strong' : 'some',
      angles: ['The two as one combo', 'Your best single product'],
    });
  const f = buyers.free_ship;
  if (f && f.just_above > f.just_below * 1.3 && f.just_above >= 5)
    idea(40, {
      id: 'free-delivery',
      title: `Say "Free delivery from ${rupees(f.threshold)}" in the ad`,
      why: `${f.just_above} orders sit just above that line against ${f.just_below} just below: people add a pack to reach it.`,
      plan: 'The same picture twice, one with the free delivery line on it.',
      confidence: 'some',
      angles: ['With the free delivery line', 'Without it'],
    });

  const weak = a.ads.filter((x) => x.diagnosis === 'tired' || x.diagnosis === 'fix_creative').slice(0, 3);
  if (weak.length)
    idea(80, {
      id: 'refresh',
      title: `Replace ${weak.length === 1 ? 'a worn or weak creative' : `${weak.length} worn or weak creatives`}`,
      why: weak.map((x) => `${x.name}: ${x.why}`).join(' ').slice(0, 400),
      plan: 'A new picture and first line for each, against the old best one.',
      platform: weak[0].platform,
      confidence: 'strong',
      link: weak[0].platform === 'google' ? '/marketing/google-tests' : null,
    });

  const peak = (() => {
    const hours = buyers.hours.map((h) => h.orders);
    return buyers.orders >= 40 ? peakHours(hours) : null;
  })();
  if (peak && peak.share >= 0.2)
    idea(30, {
      id: 'timing',
      title: `Spend more from ${clock(peak.from)} to ${clock((peak.from + 3) % 24)}`,
      why: `${pct(peak.share)} of orders arrive in those three hours; an even spread would give them 13%.`,
      plan: 'In Ads Manager, give one ad set a lifetime budget with a schedule for these hours, and compare its cost per order with an all-day ad set.',
      confidence: buyers.orders >= 150 ? 'strong' : 'some',
      angles: ['Your best creative'],
      link: '/marketing/tests',
    });

  const repeaters = buyers.segments.reduce((s, x) => s + x.customers, 0) * (buyers.repeat_rate / 100);
  if (repeaters >= 100)
    idea(65, {
      id: 'lookalike',
      title: 'Find people like your repeat buyers',
      why: `${Math.round(repeaters)} customers have bought more than once: enough for Meta to build a lookalike audience.`,
      plan: 'Send the repeat-buyer list to Meta from the Ads page, make the lookalike, and run your best creative to it against an open audience.',
      confidence: 'some',
      link: '/marketing',
    });

  if (!a.platforms.find((p) => p.platform === 'google')!.spend)
    idea(35, {
      id: 'google-search',
      title: 'Start a small Google Search test',
      why: 'No Google spend in the last 30 days, so there is nothing to compare Meta with. Search reaches people already looking for jerky.',
      plan: 'Two text ads on buying words ("buy beef jerky online"), India, a week.',
      platform: 'google',
      confidence: 'thin',
      angles: ['Taste and range', 'Price and free delivery'],
      link: '/marketing/google-tests',
    });

  return { ideas: out.sort((x, y) => y.score - x.score).map(({ score: _score, ...i }) => i), cpc, cpc_measured: measured };
}

// ---------- Claude's extra ideas ----------

const ClaudeIdeas = z.object({
  ideas: z.array(
    z.object({
      title: z.string(),
      why: z.string(),
      plan: z.string(),
      success: z.string(),
      platform: z.enum(['meta', 'google']),
      confidence: z.enum(['strong', 'some', 'thin']),
      age_min: z.number(),
      age_max: z.number(),
      gender: z.enum(['all', 'men', 'women']),
      states: z.array(z.string()),
      angles: z.array(z.string()),
    }),
  ),
});

const SYSTEM = `You plan ad tests for Kochin Jerky Company, a small Indian maker of meat jerky selling on its own website, with a very small ad budget.
From the totals given, suggest 3 to 5 tests that the listed ideas do NOT already cover. Look for patterns across data sets (product with state, hour with audience, price point with income level).
Each test changes one thing, says which numbers led to it, how to run it and how to judge it on real store orders. Use only the numbers given; mark thin evidence as thin.
Plain English, Indian rupees. No health or weight-loss claims, never "no preservatives". Ads must not point at the reader's age, gender, religion, health or income.`;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

export async function claudeIdeas(db: Db, call: ContentCaller, status: Status, now = new Date()) {
  const today = indiaToday(now);
  const rules = testIdeas(db, status, today);
  const b = buyerInsights(db, now);
  const perf = performance(db, 'month', status, today).periods.filter((p) => p.meta.spend || p.google.spend || p.all_orders);
  const map = incomeMap(db, today);
  const user = JSON.stringify({
    audience: audienceText(audienceProfile(db)),
    months: perf.map((p) => ({ month: p.label, partial: p.partial, meta: p.meta, google: p.google, all_orders: p.all_orders, all_revenue: p.all_revenue })),
    buyers: { products: b.entry, pairs: b.pairs, basket: b.basket, hours: b.hours, weekdays: b.weekdays, repeat_rate: b.repeat_rate, free_delivery: b.free_ship },
    income_levels: map.tiers,
    states: map.states.slice(0, 12).map((s) => ({ state: s.name, orders: s.orders, average_order: Math.round(s.aov), best_product: s.top_product, meta_spend: Math.round(s.meta_spend) })),
    already_suggested: rules.ideas.map((i) => i.title),
    cost_per_click: rules.cpc,
    cost_per_order_goal: marketingSettings(db).target_cpa,
  });
  const out = await call(SYSTEM, user, ClaudeIdeas);
  const daily = Math.min(1000, Math.max(100, Math.ceil((100 * rules.cpc) / DAYS / 10) * 10));
  const ideas: TestIdea[] = out.ideas.slice(0, 5).map((i, n) => {
    const angles = i.angles.slice(0, 4);
    const age_min = clamp(i.age_min, 18, 65);
    return {
      id: `claude-${n + 1}`,
      title: i.title,
      why: i.why,
      plan: i.plan,
      success: i.success,
      platform: i.platform,
      confidence: i.confidence,
      audience: { age_min, age_max: clamp(i.age_max, age_min, 65), gender: i.gender, states: i.states.map((s) => stateName(s) ?? s).slice(0, 8) },
      angles,
      daily_budget: daily,
      days: DAYS,
      total: daily * DAYS * Math.max(1, angles.length),
      link: i.platform === 'google' ? '/marketing/google-tests' : null,
    };
  });
  setSetting(db, 'ad_intel_claude', JSON.stringify({ at: now.toISOString(), ideas }));
  return ideas;
}

export function ideaList(db: Db, status: Status, claudeReady: boolean, today = indiaToday()): IdeaList {
  let claude: IdeaList['claude'] = null;
  try {
    claude = JSON.parse(getSetting(db, 'ad_intel_claude') || 'null') as IdeaList['claude'];
  } catch {
    claude = null;
  }
  return { ...testIdeas(db, status, today), claude, claude_ready: claudeReady };
}

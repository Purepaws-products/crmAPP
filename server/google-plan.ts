// The Google Ads planner (see shared/google-plan.ts). Reads the store's own orders (what sells, which
// pincodes, when), Meta's buyers by age and gender, and Google's own details, then:
//   - says why Google isn't bringing orders, most serious first;
//   - picks every setting for the next search ad, each with its reason;
//   - turns those settings into a draft test (server/google-tests.ts), which is created paused.
// Nothing here spends money. Blocking searches is the one change it makes in Google, on the owner's press.
import { audienceProfile, stateName } from './audience.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import type { GoogleAdsConfig, GoogleMutate, GoogleSearch } from './google-ads.ts';
import { googleInsights, purchaseTracking } from './google-insights.ts';
import { addGoogleAd, createGoogleTest, googleMinDaily, googleStates, getGoogleTest } from './google-tests.ts';
import { HttpError } from './http.ts';
import { orderEconomics } from './marketing.ts';
import { pincodePlace } from './pincodes.ts';
import { mapState } from '../shared/india-map.ts';
import { AUDIENCE_GOAL_LABELS } from '../shared/audience.ts';
import {
  AREA_ESTIMATES,
  AREA_TIERS,
  type AreaTier,
  type AreaTierOrUnset,
  type GoogleBuyers,
  type GooglePlan,
  type GooglePlanDraftInput,
  type GooglePlanSettings,
  type PlanFinding,
  type PlanMath,
  type PlanPincode,
  type PlanPlatform,
  type PlanShare,
  type PlanState,
  type PlanStep,
  type PurchaseTracking,
  type ResolvedPlaces,
} from '../shared/google-plan.ts';
import { GOOGLE_INDIA, GOOGLE_LIMITS as L, GOOGLE_MIN_DAILY_PER_AD, type GoogleAdInput, type GooglePlace, type GoogleTest } from '../shared/google-tests.ts';
import type { GoogleInsights } from '../shared/google-insights.ts';

const SOLD = "o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled'";
const ONLINE = "o.channel IN ('website', 'whatsapp')";
const ORDER_DATE = "date(o.placed_at, '+330 minutes')";
const WHO = "COALESCE(NULLIF(LOWER(TRIM(o.email)), ''), o.phone, 'order ' || o.id)";
const HISTORY_DAYS = 365;
const VERSUS_DAYS = 90;
const SHOP = 'https://kochinjerkycompany.com/store/';
/** Orders per click to assume before there is a real figure: cautious on purpose. */
const GUESS_RATE = 0.01;
/** Orders needed before a pattern is used to narrow who sees the ads. */
const ENOUGH_ORDERS = 20;
const ADS_PER_PLAN = 2;

const indiaToday = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
type Row = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Row) : {});

// ---------- areas ----------

export function areaTiers(db: Db): Record<string, AreaTier> {
  try {
    return JSON.parse(getSetting(db, 'google_area_tiers') || '{}') as Record<string, AreaTier>;
  } catch {
    return {};
  }
}

/** The owner's own label for a pincode; null goes back to the estimate. */
export function setAreaTier(db: Db, pincode: string, tier: AreaTier | null) {
  const all = areaTiers(db);
  if (tier) all[pincode] = tier;
  else delete all[pincode];
  setSetting(db, 'google_area_tiers', JSON.stringify(all));
}

export function confirmPurchase(db: Db, on: boolean, now = new Date()) {
  setSetting(db, 'google_purchase_confirmed', on ? now.toISOString() : '');
}

// ---------- who buys ----------

export const cleanPincode = (v: string | null) => {
  const d = v?.replace(/\D/g, '') ?? '';
  return /^[1-9]\d{5}$/.test(d) ? d : null;
};

const shares = (rows: { label: string; value: number }[]): PlanShare[] => {
  const total = rows.reduce((s, r) => s + r.value, 0);
  return rows.map((r) => ({ ...r, share: total ? r.value / total : 0 }));
};

export function googleBuyers(db: Db, today = indiaToday()): GoogleBuyers {
  const since = shift(today, -HISTORY_DAYS);
  const orders = db
    .prepare(
      `SELECT o.id, o.total, o.state, o.city, o.postcode, o.attr_channel, CAST(strftime('%H', o.placed_at, '+330 minutes') AS INTEGER) hour, ${WHO} who
       FROM orders o WHERE ${SOLD} AND ${ONLINE} AND ${ORDER_DATE} BETWEEN ? AND ?`,
    )
    .all(since, today) as { id: number; total: number; state: string | null; city: string | null; postcode: string | null; attr_channel: string | null; hour: number; who: string }[];
  const perPerson = new Map<string, number>();
  for (const o of orders) perPerson.set(o.who, (perPerson.get(o.who) ?? 0) + 1);

  const products = (
    db
      .prepare(
        `SELECT MIN(TRIM(i.name)) name, COUNT(DISTINCT o.id) orders, SUM(i.quantity) units,
                SUM(CASE WHEN i.line_total > 0 THEN i.line_total ELSE i.quantity * i.unit_price END) revenue
         FROM order_items i JOIN orders o ON o.id = i.order_id
         WHERE ${SOLD} AND ${ONLINE} AND ${ORDER_DATE} BETWEEN ? AND ? GROUP BY LOWER(TRIM(i.name)) ORDER BY revenue DESC, units DESC`,
      )
      .all(since, today) as { name: string; orders: number; units: number; revenue: number }[]
  ).filter((p) => p.name);
  const productTotal = products.reduce((s, p) => s + p.revenue, 0);

  const own = areaTiers(db);
  const pins = new Map<string, PlanPincode & { who: Set<string> }>();
  const states = new Map<string, number>();
  const cities = new Map<string, number>();
  const hours = Array.from({ length: 24 }, () => 0);
  for (const o of orders) {
    hours[o.hour] = (hours[o.hour] ?? 0) + 1;
    const state = stateName(o.state);
    if (state) states.set(state, (states.get(state) ?? 0) + 1);
    const pin = cleanPincode(o.postcode);
    if (!pin) continue;
    let p = pins.get(pin);
    if (!p) {
      const guess = AREA_ESTIMATES[pin];
      const at = pincodePlace(pin);
      pins.set(pin, (p = { pincode: pin, area: guess?.area ?? (o.city?.trim() || at?.district || null), state, orders: 0, customers: 0, revenue: 0, aov: 0, tier: own[pin] ?? guess?.tier ?? 'unset', tier_by: own[pin] ? 'you' : guess ? 'estimate' : null, lat: at?.lat ?? null, lng: at?.lng ?? null, who: new Set() }));
    }
    p.orders++;
    p.revenue += o.total;
    p.who.add(o.who);
  }
  const onMap = new Map<string, PlanState & { who: Set<string> }>();
  const mapped = (raw: string | null) => {
    const name = stateName(raw);
    if (!name || name.toLowerCase() === 'unknown') return null;
    const key = mapState(name);
    let x = onMap.get(key);
    if (!x) onMap.set(key, (x = { name: key, orders: 0, customers: 0, repeat_customers: 0, revenue: 0, aov: 0, top_product: null, meta_spend: 0, meta_orders: 0, who: new Set() }));
    return x;
  };
  for (const o of orders) {
    const x = mapped(o.state);
    if (!x) continue;
    x.orders++;
    x.revenue += o.total;
    x.who.add(o.who);
    if (o.attr_channel === 'meta_ads') x.meta_orders++;
  }
  // Best seller per state, by packs sold.
  const bestIn = new Map<string, number>();
  const sold = new Map<string, { state: PlanState; name: string; units: number }>();
  for (const r of db
    .prepare(`SELECT o.state, TRIM(i.name) name, SUM(i.quantity) units FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${SOLD} AND ${ONLINE} AND ${ORDER_DATE} BETWEEN ? AND ? GROUP BY o.state, LOWER(TRIM(i.name))`)
    .all(since, today) as { state: string | null; name: string; units: number }[]) {
    const x = mapped(r.state);
    if (!x || !r.name) continue;
    const key = `${x.name}|${r.name.toLowerCase()}`;
    const s = sold.get(key) ?? { state: x, name: r.name, units: 0 };
    s.units += r.units;
    sold.set(key, s);
    if (s.units > (bestIn.get(x.name) ?? 0)) (bestIn.set(x.name, s.units), (x.top_product = s.name));
  }

  const tiers = ([...AREA_TIERS, 'unset'] as AreaTierOrUnset[]).map((tier) => {
    const rows = [...pins.values()].filter((p) => p.tier === tier);
    const who = new Set(rows.flatMap((p) => [...p.who]));
    const n = rows.reduce((s, p) => s + p.orders, 0);
    const revenue = rows.reduce((s, p) => s + p.revenue, 0);
    return { tier, orders: n, customers: who.size, revenue, aov: n ? revenue / n : 0, repeat_customers: [...who].filter((w) => perPerson.get(w)! > 1).length };
  });

  const profile = audienceProfile(db);
  for (const s of profile.states) if (s.ad_spend > 0) mapped(s.name)!.meta_spend += s.ad_spend;
  for (const c of profile.cities) cities.set(c.name, c.orders);
  const known = profile.goal === 'purchases' || profile.goal === 'add_to_cart' ? profile.goal : null;
  const people = (rows: typeof profile.ages) => (known ? shares(rows.map((r) => ({ label: r.label, value: r.results }))) : []);
  return {
    since,
    orders: orders.length,
    customers: perPerson.size,
    revenue: orders.reduce((s, o) => s + o.total, 0),
    products: products.slice(0, 12).map((p) => ({ ...p, share: productTotal ? p.revenue / productTotal : 0 })),
    states: shares([...states].map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value)),
    map: [...onMap.values()]
      .map(({ who, ...x }) => ({ ...x, customers: who.size, repeat_customers: [...who].filter((w) => perPerson.get(w)! > 1).length, aov: x.orders ? x.revenue / x.orders : 0 }))
      .sort((a, b) => b.orders - a.orders || b.meta_spend - a.meta_spend),
    cities: shares([...cities].map(([label, value]) => ({ label, value }))),
    pincodes: [...pins.values()].map(({ who, ...p }) => ({ ...p, customers: who.size, aov: p.revenue / p.orders })).sort((a, b) => b.orders - a.orders || b.revenue - a.revenue),
    tiers,
    hours,
    ages: people(profile.ages),
    genders: people(profile.genders),
    people_from: known,
    people_total: known ? profile.goal_total : 0,
  };
}

// ---------- the money ----------

function platform(db: Db, name: 'google' | 'meta', today: string): PlanPlatform {
  const from = shift(today, -(VERSUS_DAYS - 1));
  const a = db.prepare('SELECT COALESCE(SUM(spend), 0) spend, COALESCE(SUM(link_clicks), 0) clicks, COUNT(DISTINCT CASE WHEN spend > 0 THEN date END) days FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ?').get(name, from, today) as { spend: number; clicks: number; days: number };
  const o = db.prepare(`SELECT COUNT(*) orders, COALESCE(SUM(o.total), 0) revenue FROM orders o WHERE o.attr_channel = ? AND ${SOLD} AND ${ORDER_DATE} BETWEEN ? AND ?`).get(`${name}_ads`, from, today) as { orders: number; revenue: number };
  return { ...a, ...o };
}

export function planMath(db: Db, google: PlanPlatform, meta: PlanPlatform, today = indiaToday()): PlanMath {
  const e = orderEconomics(db, today);
  const good = (p: PlanPlatform) => p.clicks >= 200 && p.orders >= 3 && p.orders <= p.clicks;
  const rate_from = good(google) ? 'google' : good(meta) ? 'meta' : 'guess';
  const rate = rate_from === 'google' ? google.orders / google.clicks : rate_from === 'meta' ? meta.orders / meta.clicks : GUESS_RATE;
  return {
    break_even: e.break_even_cpa,
    aov: e.aov,
    rate,
    rate_from,
    affordable_cpc: e.break_even_cpa == null ? null : e.break_even_cpa * rate,
    google_cpc: google.clicks ? google.spend / google.clicks : null,
  };
}

// ---------- the settings ----------

/** Searches by people who want something else. Dog treats are the big one: many "jerky" searches in India are for pets. */
export const KEEP_AWAY = [
  'dog', 'dogs', 'puppy', 'pet', 'pets', 'cat', 'cats', 'recipe', 'recipes', 'how to make', 'homemade', 'dehydrator', 'machine',
  'free', 'job', 'jobs', 'salary', 'meaning', 'wikipedia', 'images', 'calories', 'swiggy', 'zomato', 'restaurant',
];

const MEATS: [RegExp, string][] = [[/beef/i, 'beef'], [/chicken/i, 'chicken'], [/pork/i, 'pork'], [/mutton|lamb|sheep/i, 'mutton'], [/duck/i, 'duck'], [/buff/i, 'buff']];

/** Phrases of people ready to buy the meats that sell, best seller first, after searches that already sold. */
export function buyingKeywords(products: string[], proven: string[], negatives: string[]) {
  const meats: string[] = [];
  for (const p of products) for (const [re, m] of MEATS) if (re.test(p) && !meats.includes(m)) meats.push(m);
  if (!meats.length) meats.push('beef');
  const words = [
    ...proven,
    ...meats.slice(0, 3).flatMap((m) => [`${m} jerky`, `buy ${m} jerky`, `${m} jerky online`, `${m} jerky india`, `${m} jerky price`]),
    'jerky online', 'buy jerky', 'jerky india', 'kochin jerky',
  ];
  const away = (k: string) => negatives.some((n) => ` ${k} `.includes(` ${n} `));
  return [...new Set(words.map((k) => k.toLowerCase().replace(/\s+/g, ' ').trim()))].filter((k) => k && !away(k) && k.length <= L.keyword && k.split(' ').length <= 10).slice(0, 25);
}

export function planSettings(db: Db, buyers: GoogleBuyers, math: PlanMath, tracking: PurchaseTracking, i: GoogleInsights): GooglePlanSettings {
  const profile = audienceProfile(db);
  const who = profile.suggestion;
  const be = math.break_even;
  const recent = i.conversion_actions.filter((a) => a.category === 'PURCHASE' && a.primary && a.status === 'ENABLED').reduce((s, a) => s + a.recent, 0);
  const sales = tracking === 'ready';

  const afford = math.affordable_cpc;
  const cpc = Math.round(clamp(afford ?? 10, 8, 30));
  const rateWord = math.rate_from === 'guess' ? 'a careful guess of 1 order in 100 clicks' : `${(math.rate * 100).toFixed(1)} orders per 100 clicks from your ${math.rate_from === 'meta' ? 'Meta' : 'Google'} ads`;
  const minDaily = Math.max(GOOGLE_MIN_DAILY_PER_AD * ADS_PER_PLAN, googleMinDaily(db).search ?? 0);
  const daily = Math.ceil(clamp(be ?? 0, minDaily, Math.max(minDaily, 1000)) / 10) * 10;

  const located = buyers.pincodes.reduce((s, p) => s + p.orders, 0);
  const sorted = located - (buyers.tiers.find((t) => t.tier === 'unset')?.orders ?? 0);
  const upper = buyers.tiers.filter((t) => t.tier === 'high' || t.tier === 'mid').reduce((s, t) => s + t.orders, 0);
  // Measured against every order with a pincode, not just the sorted ones: the estimates never say "low",
  // so counting only sorted orders would always look like high and mid.
  const incomeKnown = located >= ENOUGH_ORDERS && sorted >= located * 0.8 && upper >= located * 0.7;
  const states = who?.states ?? [];
  const pincodes = buyers.pincodes.filter((p) => p.tier === 'high' || p.tier === 'mid').map((p) => p.pincode).slice(0, 40);
  const strong = who?.confidence === 'strong' ? who : null;
  const allAges = !strong || (strong.age_min === 18 && strong.age_max === 65);

  const proven = i.search_terms.filter((t) => (t.action === 'add' || t.action === 'keep') && t.conversions > 0).map((t) => t.term);
  const negatives = [...new Set([...KEEP_AWAY, ...i.search_terms.filter((t) => t.action === 'block').map((t) => t.term)])].filter((n) => !proven.some((p) => ` ${p} `.includes(` ${n} `))).slice(0, L.maxNegatives);
  const lead = buyers.products[0] ?? null;
  return {
    goal: sales
      ? { value: 'sales', from: 'data', why: 'Google knows when someone buys, so it can bid for people likely to order.' }
      : { value: 'clicks', from: 'rule', why: 'Google has no proof of purchases yet, so it can only be paid per click. The price is capped until tracking works.' },
    target_cpa:
      sales && recent >= 15 && be
        ? { value: Math.round(be * 0.9), from: 'data', why: `${Math.round(recent)} purchases in 30 days is enough to set a limit: 10% under the ${rupees(be)} an order leaves you.` }
        : { value: null, from: 'rule', why: 'No limit per order yet: with few orders a limit can stop the ads showing at all.' },
    max_cpc: {
      value: cpc,
      from: math.rate_from === 'guess' ? 'rule' : 'data',
      why:
        be == null || afford == null
          ? 'A cautious start until there are orders to work from.'
          : `An order leaves ${rupees(be)} for ads, and ${rateWord}: a click is worth ₹${afford.toFixed(1)}.${afford < cpc ? ` Under ₹${cpc} the ad would hardly show, so expect to pay to learn.` : ''}`,
    },
    daily_budget: { value: daily, from: be == null ? 'rule' : 'data', why: be == null || be < minDaily ? `The least that shows both ads often enough to compare.` : `About what one order leaves you (${rupees(be)}): one order a day covers it.` },
    days: { value: 14, from: 'rule', why: 'Google suggests judging after two weeks. Sooner is mostly luck.' },
    where: states.length
      ? { value: 'states', from: 'data', why: `${states.join(', ')} already place most of your online orders.` }
      : { value: 'india', from: 'rule', why: 'Too few orders yet to pick states.' },
    states,
    pincodes,
    ages: strong
      ? { value: { min: strong.age_min, max: strong.age_max }, from: 'data', why: allAges ? 'Every age group buys well enough to keep.' : strong.reasons[0] }
      : { value: { min: 18, max: 65 }, from: 'rule', why: `Everyone for now: ${profile.goal ? `Meta has ${Math.round(profile.goal_total)} ${AUDIENCE_GOAL_LABELS[profile.goal]}, and only purchases (30 or more) are strong enough to leave people out` : 'no buyer ages known yet'}.` },
    gender: strong && strong.gender !== 'all' ? { value: strong.gender, from: 'data', why: strong.reasons[1] ?? 'They buy clearly better for the money.' } : { value: 'all', from: strong ? 'data' : 'rule', why: strong ? 'Men and women buy at a similar cost.' : 'Not enough purchases to leave anyone out.' },
    skip_incomes: incomeKnown
      ? { value: ['INCOME_RANGE_0_50'], from: 'data', why: `${pct(upper / located)} of your orders with a pincode come from high and mid income areas, so Google's lower-income half is left out.` }
      : { value: [], from: 'rule', why: located < ENOUGH_ORDERS ? `All incomes: ${plural(located, 'order')} with a pincode so far, ${ENOUGH_ORDERS} needed to see a pattern.` : sorted < located * 0.8 ? 'All incomes until most of your pincodes are sorted on the Buyers screen.' : 'All incomes: low income areas buy a good share too.' },
    keywords: { value: buyingKeywords(buyers.products.map((p) => p.name), proven, negatives), from: buyers.products.length ? 'data' : 'rule', why: proven.length ? 'Searches that already sold, then buying words for the meats that sell most.' : 'Buying words for the meats that sell most.' },
    negatives: { value: negatives, from: 'rule', why: 'Keeps the ads away from dog treats, recipes, jobs and anything that already wasted money.' },
    lead_product: { value: lead?.name ?? null, from: lead ? 'data' : 'rule', why: lead ? `Your best seller: ${pct(lead.share)} of online product sales.` : 'No product sales yet.' },
    link: SHOP,
    min_daily: minDaily,
  };
}

// ---------- why Google isn't selling ----------

const TRACKING_STEPS = [
  'In WordPress open Marketing → Google for WooCommerce (it is a free plugin).',
  'Connect your WordPress.com account, then the Google account that owns your ads.',
  'Under Google Ads choose your existing ad account, and accept the invitation email if one arrives.',
  'In Google Ads open Goals → Conversions: "Purchase" should be there and marked Primary.',
  'Click one of your own ads, place a small order, and wait a day for it to show.',
];

export function planFindings(p: { tracking: PurchaseTracking; google: PlanPlatform; meta: PlanPlatform; math: PlanMath; insights: GoogleInsights; buyers: GoogleBuyers }): PlanFinding[] {
  const { tracking, google, meta, math, insights: i, buyers } = p;
  const out: PlanFinding[] = [];
  const be = math.break_even;
  if (tracking === 'unknown')
    out.push({ id: 'unread', level: 'info', title: "Google's setup hasn't been read yet", detail: 'Press Sync now at the top. The checks below need it.', steps: [], action: null });
  if (tracking === 'missing')
    out.push({ id: 'tracking', level: 'stop', title: 'Google is never told when someone buys', detail: 'So it cannot look for more buyers. It treats a person who left in two seconds the same as one who ordered.', steps: TRACKING_STEPS, action: 'guide' });
  if (tracking === 'secondary')
    out.push({ id: 'tracking', level: 'stop', title: 'Google sees purchases but ignores them when bidding', detail: 'The purchase goal is marked Secondary, so it is only counted, not used.', steps: ['In Google Ads open Goals → Conversions → Summary.', 'Open the Purchase action → Edit settings.', 'Set it to Primary action and save.'], action: 'guide' });
  if (tracking === 'silent')
    out.push({ id: 'tracking', level: 'fix', title: 'Purchase tracking is set up but not proven', detail: 'Nothing was recorded in 30 days. That is normal before the first order from an ad, but it can also mean the tag is broken. One test order settles it.', steps: ['Search on Google, click your own ad, and place a small order.', 'After a day open Goals → Conversions in Google Ads: Purchase should say "Recording conversions".', 'Then press the button here.'], action: 'confirm_purchase' });

  const others = i.conversion_actions.filter((a) => a.primary && a.status === 'ENABLED' && a.category !== 'PURCHASE');
  if (others.length && tracking !== 'unknown')
    out.push({ id: 'goals', level: 'fix', title: `Google also counts "${others[0].name}"${others.length > 1 ? ` and ${others.length - 1} more` : ''} as a win`, detail: 'It will chase whichever is easiest, which is rarely an order. Only Purchase should be Primary.', steps: ['In Google Ads open Goals → Conversions → Summary.', `Set ${others.slice(0, 4).map((a) => `"${a.name}"`).join(', ')} to Secondary action.`], action: 'guide' });

  const forClicks = i.campaigns.filter((c) => c.spend > 0 && /^(TARGET_SPEND|MANUAL_CPC|MANUAL_CPM|ENHANCED_CPC|MAXIMIZE_CLICKS)$/.test(c.bidding ?? ''));
  if (forClicks.length)
    out.push({ id: 'bidding', level: tracking === 'ready' ? 'stop' : 'fix', title: `${plural(forClicks.length, 'campaign')} ${forClicks.length === 1 ? 'pays' : 'pay'} Google for clicks, not orders`, detail: `${forClicks.slice(0, 3).map((c) => c.name).join(', ')}: Google brings the cheapest clicks it can find, and those people rarely buy.`, steps: [tracking === 'ready' ? 'Build a new ad here: it bids for orders. Then stop the old one.' : 'Fix purchase tracking first, then build a new ad here that bids for orders.'], action: tracking === 'ready' ? 'build' : null });

  const feeds = i.campaigns.filter((c) => c.spend > 0 && /DEMAND_GEN|DISPLAY|VIDEO|DISCOVERY/.test(c.channel ?? ''));
  const feedSpend = feeds.reduce((s, c) => s + c.spend, 0);
  const allSpend = i.campaigns.reduce((s, c) => s + c.spend, 0);
  if (feeds.length && feedSpend >= allSpend * 0.4)
    out.push({ id: 'feeds', level: 'fix', title: `${pct(feedSpend / allSpend)} of Google money goes to picture feeds`, detail: 'YouTube, Discover and Gmail work like Instagram, but without the buyer history Meta has on you. On a small budget, people already searching for jerky are the better first bet.', steps: ['Build a search ad here first.', 'Bring picture ads back once purchases are being recorded.'], action: 'build' });

  const limit = be ?? 0;
  if (google.spend > 0 && google.orders === 0 && limit > 0 && google.spend < limit * 2)
    out.push({ id: 'early', level: 'info', title: `Too early to call: ${rupees(google.spend)} over ${plural(google.days, 'day')}`, detail: `An order leaves about ${rupees(limit)} for ads, so no orders after ${rupees(google.spend)} proves little. Judge it after about ${rupees(limit * 3)}.`, steps: [], action: null });
  else if (google.spend > 0 && google.orders === 0 && limit > 0)
    out.push({ id: 'none', level: 'fix', title: `${rupees(google.spend)} spent and no order traced to Google`, detail: `That is ${(google.spend / limit).toFixed(1)} orders' worth. Fix the items marked Fix first, before spending more.`, steps: [], action: null });

  if (math.affordable_cpc != null && math.google_cpc != null && math.rate_from !== 'guess' && math.google_cpc > math.affordable_cpc * 1.2)
    out.push({ id: 'cpc', level: 'fix', title: `Clicks cost ₹${math.google_cpc.toFixed(1)}, but one is worth ₹${math.affordable_cpc.toFixed(1)}`, detail: 'Even with everything set up right, this loses money until orders are bigger or more visitors buy.', steps: ['Send ads to combos, so each order is worth more.', 'Ask for free delivery over an amount a little above your average order.'], action: null });

  const blocks = i.search_terms.filter((t) => t.action === 'block');
  if (blocks.length)
    out.push({ id: 'waste', level: 'fix', title: `${plural(blocks.length, 'search').replace('searchs', 'searches')} wasted ${rupees(i.wasted)}`, detail: `${blocks.slice(0, 4).map((t) => `"${t.term}"`).join(', ')}: money spent, nothing bought.`, steps: [], action: 'block' });

  const pets = i.search_terms.filter((t) => t.action !== 'blocked' && t.action !== 'block' && !t.conversions && t.clicks > 0 && /\b(dogs?|pupp(y|ies)|pets?|cats?)\b/i.test(t.term));
  if (pets.length)
    out.push({ id: 'pets', level: 'fix', title: `People looking for pet treats are clicking (${rupees(pets.reduce((s, t) => s + t.spend, 0))})`, detail: `${pets.slice(0, 3).map((t) => `"${t.term}"`).join(', ')}. Ads built here keep away from pet searches from the start.`, steps: [], action: 'build' });

  const unset = buyers.tiers.find((t) => t.tier === 'unset')!;
  if (unset.orders > 0 && buyers.pincodes.length >= 5)
    out.push({ id: 'areas', level: 'info', title: `${buyers.pincodes.filter((x) => x.tier === 'unset').length} pincodes aren't sorted by income yet`, detail: 'Tap High, Mid or Low on the Buyers screen. Once 8 in 10 orders are sorted, the app can use income by itself.', steps: [], action: 'pincodes' });

  if (meta.orders > 0 && google.spend > 0 && google.spend < meta.spend * 0.5)
    out.push({ id: 'history', level: 'info', title: 'Meta had a long head start', detail: `In the last ${VERSUS_DAYS} days Meta ran on ${meta.days} days and Google on ${google.days}. Meta has already learned who buys from you.`, steps: [], action: null });
  const order = { stop: 0, fix: 1, info: 2, ok: 3 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

// ---------- the whole plan ----------

export function googlePlan(db: Db, opts: { connected: boolean }, today = indiaToday()): GooglePlan {
  const insights = googleInsights(db);
  const tracking = purchaseTracking(db);
  const google = platform(db, 'google', today);
  const meta = platform(db, 'meta', today);
  const math = planMath(db, google, meta, today);
  const buyers = googleBuyers(db, today);
  const settings = planSettings(db, buyers, math, tracking, insights);
  const tests = db.prepare('SELECT status, settings FROM google_tests').all() as { status: string; settings: string }[];
  const findings = planFindings({ tracking, google, meta, math, insights, buyers });
  const linkOk = !!insights.synced_at && insights.checks.filter((c) => /suffix|tagging/i.test(c.label)).every((c) => c.ok);
  const located = buyers.pincodes.reduce((s, p) => s + p.orders, 0);
  const unset = buyers.tiers.find((t) => t.tier === 'unset')!.orders;
  const steps: (PlanStep & { weight: number })[] = [
    { id: 'connect', label: 'Connect Google Ads', done: opts.connected, go: 'guide', weight: 10 },
    { id: 'tracking', label: 'Tell Google when someone buys', done: tracking === 'ready' || tracking === 'silent', go: 'guide', weight: 30 },
    { id: 'proof', label: 'Prove it with one test order', done: tracking === 'ready', go: 'guide', weight: 20 },
    { id: 'links', label: 'Mark ad links, so orders name their ad', done: linkOk, go: 'results', weight: 15 },
    { id: 'areas', label: 'Sort your pincodes by income', done: located > 0 && unset <= located * 0.2, go: 'buyers', weight: 5 },
    { id: 'build', label: 'Build your search ad', done: tests.some((t) => (JSON.parse(t.settings) as { kind?: string }).kind !== 'picture'), go: 'build', weight: 10 },
    { id: 'run', label: 'Start it and leave it for 14 days', done: tests.some((t) => t.status === 'running' || t.status === 'finished'), go: 'build', weight: 10 },
  ];
  return {
    synced_at: insights.synced_at,
    tracking,
    purchase_confirmed: !!getSetting(db, 'google_purchase_confirmed'),
    ready: steps.reduce((s, x) => s + (x.done ? x.weight : 0), 0),
    steps: steps.map(({ weight: _w, ...s }) => s),
    findings,
    versus: { google, meta, days: VERSUS_DAYS },
    math,
    buyers,
    settings,
    block: { terms: insights.search_terms.filter((t) => t.action === 'block').map((t) => t.term), wasted: insights.wasted },
  };
}

// ---------- building the ad ----------

/** Google's ids for pincodes, read once each and kept. Pincodes Google doesn't know are listed as missing. */
export async function resolvePincodes(db: Db, search: GoogleSearch, pins: string[]): Promise<ResolvedPlaces> {
  let kept: Record<string, string> = {};
  try {
    kept = JSON.parse(getSetting(db, 'google_pincode_ids') || '{}');
  } catch {
    kept = {};
  }
  const ask = pins.filter((p) => /^\d{6}$/.test(p) && !kept[p]);
  if (ask.length) {
    const rows = await search(
      `SELECT geo_target_constant.id, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.country_code = 'IN' AND geo_target_constant.target_type = 'Postal Code' AND geo_target_constant.status = 'ENABLED' AND geo_target_constant.name IN (${ask.map((p) => `'${p}'`).join(', ')})`,
    );
    for (const r of rows) {
      const g = obj(r.geoTargetConstant);
      if (g.id && g.name) kept[String(g.name)] = String(g.id);
    }
    setSetting(db, 'google_pincode_ids', JSON.stringify(kept));
  }
  return { places: pins.filter((p) => kept[p]).map((p) => ({ id: kept[p], name: p })), missing: pins.filter((p) => !kept[p]) };
}

const fits = (list: string[], max: number) => [...new Set(list)].filter((x) => x.length <= max);

/** Two ads with different reasons to buy. Only facts the shop's own site states; no prices or offers, which change. */
export function planAds(s: Pick<GooglePlanSettings, 'keywords' | 'lead_product'>): GoogleAdInput[] {
  const meat = s.keywords.value.map((k) => /^(\w+) jerky$/.exec(k)?.[1]).find((m) => m && MEATS.some(([, x]) => x === m)) ?? 'beef';
  const Meat = meat[0].toUpperCase() + meat.slice(1);
  const lead = (s.lead_product.value ?? '').replace(/\s*[-–(|].*$/, '').replace(/\s+\d+\s*g(m|rams?)?$/i, '').trim();
  const base = { path1: `${meat}-jerky`, path2: 'shop', link: null };
  return [
    {
      ...base,
      label: `${Meat} jerky, ready to buy`,
      headlines: fits([`Buy ${Meat} Jerky Online`, 'Kochin Jerky Company', ...(lead ? [lead] : []), 'Made in Kochi, Kerala', 'Ships Across India', 'Real Meat, Bold Flavours', '100% Halal Sourced', `${Meat} Jerky for People`], L.headline),
      descriptions: fits([`Real ${meat} jerky with bold flavours, made in Kochi and shipped across India.`, 'Sealed packs that keep well. Pick your flavour and order online today.', 'Halal sourced meat, dried in our own unit in Kochi.'], L.description),
    },
    {
      ...base,
      label: 'High protein snack',
      headlines: fits(['High Protein Meat Snack', `${Meat} Jerky, Made in Kochi`, 'Kochin Jerky Company', 'For Treks, Gym and Travel', 'No Fridge, No Cooking', 'Order Online, Ships India', 'Skip the Chips, Eat Jerky'], L.headline),
      descriptions: fits([`Lean ${meat} jerky for treks, road trips and the gym bag. Open the pack and eat.`, 'A real meat snack from Kochi, delivered across India. Choose your flavour online.'], L.description),
    },
  ];
}

/** Turns the plan into a draft: settings filled in and two ads written. Nothing is sent to Google. */
export async function draftFromPlan(db: Db, search: GoogleSearch, change: GooglePlanDraftInput, now = new Date()): Promise<{ test: GoogleTest; missing: string[] }> {
  const today = indiaToday(now);
  const plan = googlePlan(db, { connected: true }, today);
  const s = plan.settings;
  const goal = change.goal ?? s.goal.value;
  if (goal === 'sales' && plan.tracking !== 'ready') throw new HttpError(400, 'Google can only bid for orders once purchase tracking is proven. See Start here.');
  const where = change.where ?? s.where.value;
  let places: GooglePlace[] = [GOOGLE_INDIA];
  let missing: string[] = [];
  if (where === 'states') {
    if (!s.states.length) throw new HttpError(400, 'There are too few orders to pick states yet. Choose all of India.');
    const all = await googleStates(db, search);
    places = all.filter((g) => s.states.some((x) => (stateName(g.name) ?? g.name).toLowerCase() === x.toLowerCase()));
    missing = s.states.filter((x) => !places.some((g) => (stateName(g.name) ?? g.name).toLowerCase() === x.toLowerCase()));
  } else if (where === 'pincodes') {
    if (!s.pincodes.length) throw new HttpError(400, 'Sort some pincodes as High or Mid income on the Buyers screen first.');
    ({ places, missing } = await resolvePincodes(db, search, s.pincodes));
  }
  if (!places.length) throw new HttpError(400, `Google doesn't offer those ${where} as places. Choose a wider area.`);
  const ads = planAds(s);
  const id = transaction(db, () => {
    const t = createGoogleTest(db, {
      name: `Smart ad ${today.slice(8)}/${today.slice(5, 7)}${s.lead_product.value ? `: ${s.lead_product.value}` : ''}`.slice(0, 80),
      kind: 'search',
      bidding: goal,
      target_cpa: goal === 'sales' ? s.target_cpa.value : null,
      daily_budget: change.daily_budget ?? s.daily_budget.value,
      max_cpc: s.max_cpc.value,
      days: change.days ?? s.days.value,
      start_date: today,
      locations: places,
      age_min: s.ages.value.min,
      age_max: s.ages.value.max,
      gender: s.gender.value,
      skip_incomes: s.skip_incomes.value,
      keywords: s.keywords.value,
      negatives: s.negatives.value,
      link: s.link,
      coupon_code: null,
    });
    for (const a of ads) addGoogleAd(db, t.id, a);
    return t.id;
  });
  const test = getGoogleTest(db, id)!;
  return { test, missing };
}

// ---------- blocking wasted searches ----------

/** Adds the searches marked Block as exact negative keywords to every search and Performance Max campaign that isn't removed. */
export async function blockSearches(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, terms: string[]) {
  const allowed = new Set(googleInsights(db).search_terms.filter((t) => t.action === 'block').map((t) => t.term));
  // Google takes at most 10 words and 80 letters in a keyword, and no symbols.
  const list = [...new Set(terms)].filter((t) => allowed.has(t));
  const usable = list.filter((t) => t.length <= L.keyword && t.split(' ').length <= 10 && !/[!@%,*()={};~`<>?\\|]/.test(t)).slice(0, 200);
  if (!usable.length) throw new HttpError(400, 'None of those searches can be blocked now. Sync Google and try again.');
  const camps = db.prepare("SELECT id FROM ad_objects WHERE platform = 'google' AND level = 'campaign' AND status IN ('ACTIVE', 'PAUSED') AND objective IN ('SEARCH', 'PERFORMANCE_MAX')").all() as { id: string }[];
  if (!camps.length) throw new HttpError(409, 'There is no search campaign to block them in.');
  const c = `customers/${cfg.customerId}`;
  const ops = camps.flatMap((k) => usable.map((text) => ({ campaignCriterionOperation: { create: { campaign: `${c}/campaigns/${k.id}`, negative: true, keyword: { text, matchType: 'EXACT' } } } })));
  const log = (detail: string, ok: boolean) =>
    db.prepare("INSERT INTO ad_actions (platform, test_id, at, by, action, object_id, detail, ok) VALUES ('google', NULL, ?, 'owner', 'block', ?, ?, ?)").run(new Date().toISOString(), camps.map((k) => k.id).join(','), detail.slice(0, 500), ok ? 1 : 0);
  try {
    await mutate(ops);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Block ${plural(usable.length, 'search')}: ${msg}`, false);
    throw new HttpError(502, `Google refused: ${msg}`);
  }
  log(`Blocked in ${plural(camps.length, 'campaign')}: ${usable.join(', ')}`, true);
  // Shown as blocked at once; the next sync reads it back from Google.
  const mark = db.prepare("UPDATE google_insights SET extra = json_set(COALESCE(extra, '{}'), '$.status', 'EXCLUDED') WHERE kind = 'search_term' AND label = ?");
  for (const t of usable) mark.run(t);
  return { blocked: usable.length, campaigns: camps.length };
}

// Who buys (see shared/audience.ts): reads Meta's results by age and gender, by state and by
// placement, month by month for as far back as Meta keeps them, and joins them with store orders.
//
// How groups are compared: results per rupee against the average of all groups, on purchases when
// there are enough, else add-to-carts, else clicks. Small groups are pulled towards the average so
// one lucky order doesn't look like a finding. Meta gives no purchases by state, so states are
// judged on the store's own orders. The store doesn't know a buyer's age or gender; nor do we guess.
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { dateIn, httpMetaGet, metaActions, metaPages, type MetaAdsConfig, type MetaGet } from './meta-ads.ts';
import {
  AUDIENCE_GOAL_LABELS,
  type AdGender,
  type AudienceGoal,
  type AudienceProfile,
  type AudienceSegment,
  type AudienceState,
  type AudienceSuggestion,
  type SegmentVerdict,
} from '../shared/audience.ts';

const SOLD = "payment_status IN ('paid', 'cod', 'credit') AND stage != 'cancelled'";
/** Meta answers for up to 37 months back; stay inside it. */
const HISTORY_MONTHS = 35;
const REFRESH_MS = 20 * 3_600_000;

const BREAKDOWNS = [
  { key: 'age_gender', fields: 'age,gender', a: 'age', b: 'gender' },
  { key: 'region', fields: 'region', a: 'region', b: null },
  { key: 'placement', fields: 'publisher_platform,platform_position', a: 'publisher_platform', b: 'platform_position' },
] as const;
// Added for the Insights screen. Meta keeps these for a shorter time and may refuse them, so each is
// read on its own and a refusal never loses the splits above.
const EXTRA = [
  { key: 'device', fields: 'impression_device', a: 'impression_device', b: null },
  { key: 'hour', fields: 'hourly_stats_aggregated_by_advertiser_time_zone', a: 'hourly_stats_aggregated_by_advertiser_time_zone', b: null },
] as const;
const EXTRA_MONTHS = 12;

const monthStart = (date: string, back: number) => {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - back);
  return d.toISOString().slice(0, 10);
};
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

// ---------- reading from Meta ----------

let running = false;

/**
 * Reads the splits: all history the first time, then the last two months once a day (or now, with
 * force). Errors are kept for the page and never stop the main ads sync.
 */
export async function syncAudience(db: Db, cfg: MetaAdsConfig, get: MetaGet = httpMetaGet(cfg), opts: { now?: Date; force?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const last = Date.parse(getSetting(db, 'ad_audience_at') || '') || 0;
  if (running || (!opts.force && now.getTime() - last < REFRESH_MS)) return 0;
  running = true;
  try {
    const today = dateIn('Asia/Kolkata', now);
    const done = getSetting(db, 'ad_audience_history') === cfg.accountId;
    const ins = db.prepare(
      `INSERT INTO ad_audience (platform, breakdown, seg_a, seg_b, month, spend, impressions, clicks, add_to_cart, purchases) VALUES ('meta', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, breakdown, seg_a, seg_b, month) DO UPDATE SET spend = spend + excluded.spend, impressions = impressions + excluded.impressions,
         clicks = clicks + excluded.clicks, add_to_cart = add_to_cart + excluded.add_to_cart, purchases = purchases + excluded.purchases`,
    );
    const del = db.prepare("DELETE FROM ad_audience WHERE platform = 'meta' AND breakdown = ? AND month BETWEEN ? AND ?");
    let stored = 0;
    const extraDone = getSetting(db, 'ad_audience_extra') === cfg.accountId;
    const refused: string[] = [];
    const read = async (b: { key: string; fields: string; a: string; b: string | null }, months: number) => {
      // A year per request, whole months, so a re-read replaces exactly what it read.
      for (let back = months; back >= 0; back -= 12) {
        const since = monthStart(today, back);
        const until = back - 12 >= 0 ? dayBefore(monthStart(today, back - 12)) : today;
        const range = encodeURIComponent(JSON.stringify({ since, until }));
        const rows = await metaPages<Record<string, unknown>>(
          get,
          `${cfg.accountId}/insights?level=account&breakdowns=${b.fields}&time_increment=monthly&time_range=${range}&limit=500&fields=date_start,spend,impressions,inline_link_clicks,actions`,
        );
        transaction(db, () => {
          del.run(b.key, since.slice(0, 7), until.slice(0, 7));
          for (const r of rows) {
            const a = r[b.a];
            if (typeof a !== 'string' || !a) continue;
            const x = metaActions(r.actions);
            ins.run(b.key, a, b.b ? String(r[b.b] ?? '') : '', String(r.date_start).slice(0, 7), Number(r.spend) || 0, Number(r.impressions) || 0, Number(r.inline_link_clicks) || 0, x.add_to_cart, x.purchases);
            stored++;
          }
        });
      }
    };
    for (const b of BREAKDOWNS) await read(b, done ? 1 : HISTORY_MONTHS);
    for (const b of EXTRA)
      await read(b, extraDone ? 1 : EXTRA_MONTHS - 1).catch((err) => refused.push(`${b.key}: ${err instanceof Error ? err.message : String(err)}`));
    if (!refused.length) setSetting(db, 'ad_audience_extra', cfg.accountId);
    else console.error('Meta extra splits refused:', refused.join('; '));
    setSetting(db, 'ad_audience_history', cfg.accountId);
    setSetting(db, 'ad_audience_at', now.toISOString());
    setSetting(db, 'ad_audience_error', '');
    console.log(`Meta audience splits synced: ${stored} rows${done ? '' : ', full history'}.`);
    return stored;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setSetting(db, 'ad_audience_error', msg.slice(0, 500));
    console.error('Meta audience splits failed:', msg);
    return 0;
  } finally {
    running = false;
  }
}

// ---------- Indian states: the store's codes and Meta's names ----------

const STATES: Record<string, string> = {
  AP: 'Andhra Pradesh', AR: 'Arunachal Pradesh', AS: 'Assam', BR: 'Bihar', CT: 'Chhattisgarh', CG: 'Chhattisgarh', GA: 'Goa', GJ: 'Gujarat', HR: 'Haryana',
  HP: 'Himachal Pradesh', JK: 'Jammu and Kashmir', JH: 'Jharkhand', KA: 'Karnataka', KL: 'Kerala', LA: 'Ladakh', MP: 'Madhya Pradesh', MH: 'Maharashtra',
  MN: 'Manipur', ML: 'Meghalaya', MZ: 'Mizoram', NL: 'Nagaland', OR: 'Odisha', OD: 'Odisha', PB: 'Punjab', RJ: 'Rajasthan', SK: 'Sikkim', TN: 'Tamil Nadu',
  TS: 'Telangana', TG: 'Telangana', TR: 'Tripura', UK: 'Uttarakhand', UT: 'Uttarakhand', UP: 'Uttar Pradesh', WB: 'West Bengal', AN: 'Andaman and Nicobar Islands',
  CH: 'Chandigarh', DN: 'Dadra and Nagar Haveli', DD: 'Daman and Diu', DL: 'Delhi', LD: 'Lakshadweep', PY: 'Puducherry',
};
const ALIASES: Record<string, string> = { orissa: 'Odisha', 'new delhi': 'Delhi', pondicherry: 'Puducherry', uttaranchal: 'Uttarakhand', 'jammu & kashmir': 'Jammu and Kashmir' };
/** Old and alternative names buyers type, so one city isn't counted as two. */
const CITY_ALIASES: Record<string, string> = {
  bangalore: 'bengaluru', 'bangalore urban': 'bengaluru', 'bengaluru urban': 'bengaluru', banglore: 'bengaluru', bombay: 'mumbai', madras: 'chennai', cochin: 'kochi', ernakulam: 'kochi',
  trivandrum: 'thiruvananthapuram', calicut: 'kozhikode', trichur: 'thrissur', quilon: 'kollam', alleppey: 'alappuzha', palghat: 'palakkad', cannanore: 'kannur',
  delhi: 'new delhi', gurgaon: 'gurugram', mysore: 'mysuru', mangalore: 'mangaluru', calcutta: 'kolkata', poona: 'pune',
};
const BY_NAME = new Map(Object.values(STATES).map((n) => [n.toLowerCase(), n]));

/** "KL", "kerala" and Meta's "Kerala" all become "Kerala"; anything unknown is kept as written. */
export function stateName(raw: string | null): string | null {
  const s = raw?.trim();
  if (!s) return null;
  return STATES[s.toUpperCase()] ?? BY_NAME.get(s.toLowerCase()) ?? ALIASES[s.toLowerCase()] ?? s;
}

// ---------- comparing groups ----------

interface Sums {
  spend: number;
  clicks: number;
  add_to_cart: number;
  purchases: number;
}
const SMOOTH = 5;
const ENOUGH = 30;

function compare(rows: (Sums & { key: string; label: string })[], goal: AudienceGoal): AudienceSegment[] {
  const total = rows.reduce((s, r) => s + r[goal], 0);
  const spend = rows.reduce((s, r) => s + r.spend, 0);
  return rows.map((r) => {
    const results = r[goal];
    const expected = spend ? (r.spend / spend) * total : 0;
    const index = (results + SMOOTH) / (expected + SMOOTH);
    const verdict: SegmentVerdict = results < SMOOTH && expected < SMOOTH ? 'thin' : index >= 1.2 && results >= SMOOTH ? 'strong' : index <= 0.8 ? 'weak' : 'average';
    return { ...r, results, cost_per_result: results ? r.spend / results : null, index: Math.round(index * 100) / 100, verdict };
  });
}

const GENDER_LABELS: Record<string, string> = { male: 'Men', female: 'Women' };
const PLACEMENTS: Record<string, string> = { facebook: 'Facebook', instagram: 'Instagram', audience_network: 'Other apps', messenger: 'Messenger', threads: 'Threads', whatsapp: 'WhatsApp' };
const placementLabel = (a: string, b: string) => {
  const platform = PLACEMENTS[a] ?? a;
  const spot = b.replace(/^(facebook|instagram)_/, '').replaceAll('_', ' ').trim();
  return spot && spot !== 'unknown' ? `${platform} ${spot}` : platform;
};
const ageBounds = (k: string) => {
  const [lo, hi] = k.split('-').map((x) => Number.parseInt(x, 10));
  return { lo: Math.max(18, lo), hi: hi || 65 };
};

/** The unbroken run of ages that brings the most results beyond what its spend would on average. */
function bestAges(ages: AudienceSegment[]) {
  const total = ages.reduce((s, a) => s + a.results, 0);
  const spend = ages.reduce((s, a) => s + a.spend, 0);
  let best = { gain: -Infinity, i: 0, j: ages.length - 1 };
  for (let i = 0; i < ages.length; i++) {
    let gain = 0;
    for (let j = i; j < ages.length; j++) {
      // Slightly under average still belongs: only clearly weaker ages are left out.
      gain += ages[j].results - 0.9 * (ages[j].spend / spend) * total;
      if (gain > best.gain) best = { gain, i, j };
    }
  }
  return ages.slice(best.i, best.j + 1);
}

export function audienceProfile(db: Db): AudienceProfile {
  const raw = db
    .prepare(
      `SELECT breakdown, seg_a a, seg_b b, SUM(spend) spend, SUM(clicks) clicks, SUM(add_to_cart) add_to_cart, SUM(purchases) purchases
       FROM ad_audience WHERE platform = 'meta' GROUP BY breakdown, seg_a, seg_b`,
    )
    .all() as unknown as (Sums & { breakdown: string; a: string; b: string })[];
  const span = db.prepare("SELECT MIN(month) a, MAX(month) b FROM ad_audience WHERE platform = 'meta' AND spend > 0").get() as { a: string | null; b: string | null };
  const people = raw.filter((r) => r.breakdown === 'age_gender' && GENDER_LABELS[r.b] && /^(18|25|35|45|55|65)/.test(r.a));
  const sum = (k: keyof Sums) => people.reduce((s, r) => s + r[k], 0);
  const goal: AudienceGoal | null = !people.length || !sum('spend') ? null : sum('purchases') >= ENOUGH ? 'purchases' : sum('add_to_cart') >= ENOUGH ? 'add_to_cart' : 'clicks';

  const group = (rows: typeof raw, key: (r: (typeof raw)[number]) => string, label: (r: (typeof raw)[number]) => string) => {
    const m = new Map<string, Sums & { key: string; label: string }>();
    for (const r of rows) {
      const k = key(r);
      const x = m.get(k) ?? { key: k, label: label(r), spend: 0, clicks: 0, add_to_cart: 0, purchases: 0 };
      x.spend += r.spend;
      x.clicks += r.clicks;
      x.add_to_cart += r.add_to_cart;
      x.purchases += r.purchases;
      m.set(k, x);
    }
    return goal ? compare([...m.values()], goal) : [];
  };
  const ages = group(people, (r) => r.a, (r) => r.a).sort((a, b) => a.key.localeCompare(b.key));
  const genders = group(people, (r) => r.b, (r) => GENDER_LABELS[r.b]).sort((a, b) => b.spend - a.spend);
  const groups = group(people, (r) => `${r.b} ${r.a}`, (r) => `${GENDER_LABELS[r.b]} ${r.a}`).sort((a, b) => b.index - a.index || b.spend - a.spend);
  const placements = group(raw.filter((r) => r.breakdown === 'placement'), (r) => placementLabel(r.a, r.b), (r) => placementLabel(r.a, r.b)).sort((a, b) => b.spend - a.spend);

  // Store orders by state and city, one person per email or phone.
  const orders = db
    .prepare(`SELECT state, city, total, date(placed_at, '+330 minutes') day, COALESCE(NULLIF(LOWER(TRIM(email)), ''), phone, 'order ' || id) who FROM orders WHERE ${SOLD} AND channel IN ('website', 'whatsapp')`)
    .all() as { state: string | null; city: string | null; total: number; day: string; who: string }[];
  const perPerson = new Map<string, number>();
  for (const o of orders) perPerson.set(o.who, (perPerson.get(o.who) ?? 0) + 1);
  const states = new Map<string, AudienceState & { who: Set<string> }>();
  const stateOf = (name: string) => {
    let s = states.get(name);
    if (!s) states.set(name, (s = { name, orders: 0, customers: 0, repeat_customers: 0, revenue: 0, ad_spend: 0, ad_clicks: 0, who: new Set() }));
    return s;
  };
  const cities = new Map<string, number>();
  for (const o of orders) {
    const name = stateName(o.state);
    if (name) {
      const s = stateOf(name);
      s.orders++;
      s.revenue += o.total;
      s.who.add(o.who);
    }
    const typed = o.city?.trim().toLowerCase().replace(/[.,]+$/, '');
    const c = typed && (CITY_ALIASES[typed] ?? typed);
    if (c) cities.set(c, (cities.get(c) ?? 0) + 1);
  }
  for (const r of raw.filter((x) => x.breakdown === 'region')) {
    const name = stateName(r.a);
    if (!name || name.toLowerCase() === 'unknown') continue;
    const s = stateOf(name);
    s.ad_spend += r.spend;
    s.ad_clicks += r.clicks;
  }
  const stateList = [...states.values()]
    .map(({ who, ...s }) => ({ ...s, customers: who.size, repeat_customers: [...who].filter((w) => perPerson.get(w)! > 1).length }))
    .sort((a, b) => b.orders - a.orders || b.ad_spend - a.ad_spend);

  const p = {
    from: span.a,
    to: span.b,
    synced_at: getSetting(db, 'ad_audience_at') || null,
    error: getSetting(db, 'ad_audience_error') || null,
    goal,
    goal_total: goal ? sum(goal) : 0,
    meta_totals: { clicks: sum('clicks'), add_to_cart: sum('add_to_cart'), purchases: sum('purchases') },
    spend: sum('spend'),
    ages,
    genders,
    groups,
    placements,
    states: stateList,
    cities: [...cities].map(([k, n]) => ({ name: k.replace(/(^| )[a-z]/g, (x) => x.toUpperCase()), orders: n })).sort((a, b) => b.orders - a.orders).slice(0, 10),
    buyers: { orders: orders.length, customers: perPerson.size, repeat_customers: [...perPerson.values()].filter((n) => n > 1).length, since: orders.reduce<string | null>((m, o) => (!m || o.day < m ? o.day : m), null) },
  };
  return { ...p, suggestion: suggest(p) };
}

function suggest(p: Omit<AudienceProfile, 'suggestion'>): AudienceSuggestion | null {
  const reasons: string[] = [];
  let [age_min, age_max] = [18, 65];
  let gender: AdGender = 'all';
  // Clicks say who is curious (and cheap to reach), not who buys: they never narrow ages or gender.
  if (p.goal && p.goal !== 'clicks' && p.goal_total >= ENOUGH) {
    const word = AUDIENCE_GOAL_LABELS[p.goal];
    const run = bestAges(p.ages);
    age_min = ageBounds(run[0].key).lo;
    age_max = ageBounds(run.at(-1)!.key).hi;
    const share = Math.round((run.reduce((s, a) => s + a.results, 0) / p.goal_total) * 100);
    const money = Math.round((run.reduce((s, a) => s + a.spend, 0) / p.spend) * 100);
    reasons.push(`Ages ${age_min} to ${age_max === 65 ? '65+' : age_max} brought ${share}% of ${word} on ${money}% of the spend.`);
    const men = p.genders.find((g) => g.key === 'male');
    const women = p.genders.find((g) => g.key === 'female');
    // Only leave half the country out when one side is clearly weaker on real buying signals.
    if (men && women) {
      if (women.verdict === 'weak' && men.index > women.index) gender = 'men';
      if (men.verdict === 'weak' && women.index > men.index) gender = 'women';
    }
    if (men && women) {
      const each = [men, women].filter((g) => g.cost_per_result != null).map((g) => `${g.label.toLowerCase()} ₹${Math.round(g.cost_per_result!)}`);
      if (each.length) reasons.push(`Cost per ${word.replace(/s$/, '')}: ${each.join(', ')}.${gender === 'all' ? ' Not enough of a gap to leave either out.' : ''}`);
    }
  }
  const sold = p.states.filter((s) => s.orders > 0);
  const total = sold.reduce((s, x) => s + x.orders, 0);
  const states: string[] = [];
  if (total >= 10) {
    let n = 0;
    for (const s of sold) {
      if (n >= total * 0.8 || s.orders < 3 || states.length >= 8) break;
      states.push(s.name);
      n += s.orders;
    }
    if (states.length) reasons.push(`${states.join(', ')} placed ${Math.round((n / total) * 100)}% of store orders.`);
  }
  if (!reasons.length) return null;
  const confidence = p.goal === 'purchases' ? 'strong' : p.goal === 'add_to_cart' ? 'some' : 'thin';
  return { age_min, age_max, gender, states, confidence, reasons };
}

/** The profile as a few lines of text, for Claude (ad analysis and post planning). */
export function audienceText(p: AudienceProfile): string[] {
  const out: string[] = [];
  if (p.goal) {
    const line = (s: AudienceSegment) => `${s.label}: spent ₹${Math.round(s.spend)}, ${s.results} ${AUDIENCE_GOAL_LABELS[p.goal!]}${s.cost_per_result ? ` at ₹${Math.round(s.cost_per_result)} each` : ''} (${s.verdict})`;
    out.push(`Ad results by group, ${p.from} to ${p.to}, compared on ${AUDIENCE_GOAL_LABELS[p.goal]} as counted by Meta:`);
    out.push(...p.ages.map((s) => `- Age ${line(s)}`), ...p.genders.map((s) => `- ${line(s)}`), ...p.placements.slice(0, 6).map((s) => `- ${line(s)}`));
  }
  const sold = p.states.filter((s) => s.orders).slice(0, 8);
  if (sold.length)
    out.push(
      `Store buyers since ${p.buyers.since}: ${p.buyers.customers} people, ${p.buyers.orders} orders, ${p.buyers.repeat_customers} bought more than once. By state: ${sold.map((s) => `${s.name} ${s.orders} orders (ads spent ₹${Math.round(s.ad_spend)})`).join('; ')}.`,
    );
  if (p.goal === 'clicks') out.push(`Meta recorded only ${p.meta_totals.purchases} purchases and ${p.meta_totals.add_to_cart} add-to-carts from ${p.meta_totals.clicks} clicks, so ages and gender of buyers are not known. Do not name a buying age or gender.`);
  if (p.cities.length) out.push(`Top cities: ${p.cities.slice(0, 6).map((c) => `${c.name} ${c.orders}`).join(', ')}.`);
  if (p.suggestion) out.push(`Suggested audience (${p.suggestion.confidence} evidence): ages ${p.suggestion.age_min}-${p.suggestion.age_max}, ${p.suggestion.gender}, ${p.suggestion.states.join(', ') || 'all India'}.`);
  return out;
}

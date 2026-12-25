// Google Ads details, read once a day (or on Sync): search terms, keywords and their quality, ad
// groups, results by device, age, gender, state, hour and weekday, searches lost to budget or rank,
// and the conversion setup. Kept for the last 90 days in google_insights; read-only towards Google.
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { stateName } from './audience.ts';
import { orderEconomics } from './marketing.ts';
import type { GoogleSearch } from './google-ads.ts';
import { GOOGLE_INCOMES, type GoogleIncome } from '../shared/google-tests.ts';
import type { PurchaseTracking } from '../shared/google-plan.ts';
import type {
  GoogleAdGroup,
  GoogleCampaignReach,
  GoogleCheck,
  GoogleConversionAction,
  GoogleInsights,
  GoogleKeyword,
  GoogleMetrics,
  GoogleSearchTerm,
  GoogleSegment,
  GoogleSplit,
} from '../shared/google-insights.ts';

const WINDOW_DAYS = 90;
const REFRESH_MS = 20 * 3_600_000;
/** Below this many results a group can't be called stronger or weaker. */
const SMOOTH = 5;

type Row = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Row) : {});
const str = (v: unknown) => (v == null ? '' : String(v));
const num = (v: unknown) => Number(v) || 0;
const metrics = (r: Row): GoogleMetrics => {
  const m = obj(r.metrics);
  return { spend: num(m.costMicros) / 1_000_000, impressions: num(m.impressions), clicks: num(m.clicks), conversions: num(m.conversions), conv_value: num(m.conversionsValue) };
};
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const indiaToday = (now: Date) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const METRIC_FIELDS = 'metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value';

const DEVICES: Record<string, string> = { MOBILE: 'Phones', DESKTOP: 'Computers', TABLET: 'Tablets', CONNECTED_TV: 'TV screens', OTHER: 'Other' };
const GENDERS: Record<string, string> = { MALE: 'Men', FEMALE: 'Women', UNDETERMINED: 'Unknown' };
const WEEKDAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
const ageLabel = (t: string) => (t === 'AGE_RANGE_UNDETERMINED' ? 'Unknown' : t.replace('AGE_RANGE_', '').replace('_UP', '+').replace('_', '-'));
const hourLabel = (h: number) => `${h % 12 || 12} ${h < 12 ? 'am' : 'pm'}`;

/** One report: GAQL plus how to turn a row into a key, a label and extra details. */
interface Report {
  kind: string;
  query: (since: string, until: string) => string;
  row: (r: Row) => { key: string; label: string; extra?: Row } | null;
}

const REPORTS: Report[] = [
  {
    kind: 'search_term',
    query: (a, b) => `SELECT search_term_view.search_term, search_term_view.status, ${METRIC_FIELDS} FROM search_term_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const v = obj(r.searchTermView);
      const t = str(v.searchTerm).trim().toLowerCase();
      return t ? { key: t, label: t, extra: { status: str(v.status) || 'NONE' } } : null;
    },
  },
  {
    kind: 'keyword',
    query: (a, b) =>
      'SELECT ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ' +
      `ad_group_criterion.quality_info.quality_score, ad_group_criterion.status, ${METRIC_FIELDS} FROM keyword_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const c = obj(r.adGroupCriterion);
      const g = obj(r.adGroup);
      const text = str(obj(c.keyword).text);
      if (!text) return null;
      const q = obj(c.qualityInfo).qualityScore;
      return { key: `${str(g.id)}~${str(c.criterionId)}`, label: text, extra: { match: str(obj(c.keyword).matchType), quality: q == null ? null : num(q), status: str(c.status), ad_group: str(g.name) || null } };
    },
  },
  {
    kind: 'ad_group',
    query: (a, b) => `SELECT ad_group.id, ad_group.name, ad_group.status, campaign.name, ${METRIC_FIELDS} FROM ad_group WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const g = obj(r.adGroup);
      return str(g.id) ? { key: str(g.id), label: str(g.name) || str(g.id), extra: { status: str(g.status), campaign: str(obj(r.campaign).name) || null } } : null;
    },
  },
  {
    kind: 'device',
    query: (a, b) => `SELECT segments.device, ${METRIC_FIELDS} FROM campaign WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const d = str(obj(r.segments).device);
      return d && d !== 'UNSPECIFIED' && d !== 'UNKNOWN' ? { key: d, label: DEVICES[d] ?? d.toLowerCase() } : null;
    },
  },
  {
    kind: 'hour',
    query: (a, b) => `SELECT segments.hour, ${METRIC_FIELDS} FROM campaign WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const h = obj(r.segments).hour;
      return h == null ? { key: '00', label: hourLabel(0) } : { key: String(num(h)).padStart(2, '0'), label: hourLabel(num(h)) };
    },
  },
  {
    kind: 'weekday',
    query: (a, b) => `SELECT segments.day_of_week, ${METRIC_FIELDS} FROM campaign WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const d = str(obj(r.segments).dayOfWeek);
      const i = WEEKDAYS.indexOf(d);
      return i < 0 ? null : { key: String(i), label: d[0] + d.slice(1).toLowerCase() };
    },
  },
  {
    kind: 'age',
    query: (a, b) => `SELECT ad_group_criterion.age_range.type, ${METRIC_FIELDS} FROM age_range_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const t = str(obj(obj(r.adGroupCriterion).ageRange).type);
      return t ? { key: t, label: ageLabel(t) } : null;
    },
  },
  {
    kind: 'gender',
    query: (a, b) => `SELECT ad_group_criterion.gender.type, ${METRIC_FIELDS} FROM gender_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const t = str(obj(obj(r.adGroupCriterion).gender).type);
      return t ? { key: t, label: GENDERS[t] ?? t.toLowerCase() } : null;
    },
  },
  {
    kind: 'income',
    query: (a, b) => `SELECT ad_group_criterion.income_range.type, ${METRIC_FIELDS} FROM income_range_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const t = str(obj(obj(r.adGroupCriterion).incomeRange).type);
      return t ? { key: t, label: GOOGLE_INCOMES[t as GoogleIncome] ?? 'Unknown' } : null;
    },
  },
  {
    kind: 'region',
    query: (a, b) => `SELECT segments.geo_target_region, ${METRIC_FIELDS} FROM geographic_view WHERE segments.date BETWEEN '${a}' AND '${b}'`,
    row: (r) => {
      const g = str(obj(r.segments).geoTargetRegion);
      return g ? { key: g, label: g } : null; // named after the sync, from geo_target_constant
    },
  },
];

let running = false;
export const googleInsightsRunning = () => running;

/**
 * Reads every report for the last 90 days and replaces what was kept. A report Google refuses keeps
 * its old rows and is listed in partial errors; it never stops the others. Runs at most every 20
 * hours unless forced.
 */
export async function syncGoogleInsights(db: Db, search: GoogleSearch, opts: { now?: Date; force?: boolean } = {}) {
  const now = opts.now ?? new Date();
  const last = Date.parse(getSetting(db, 'google_insights_at') || '') || 0;
  if (running || (!opts.force && now.getTime() - last < REFRESH_MS)) return 0;
  running = true;
  const errors: string[] = [];
  const attempt = async <T,>(what: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      errors.push(`${what}: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300));
      return null;
    }
  };
  try {
    const until = indiaToday(now);
    const since = addDays(until, -(WINDOW_DAYS - 1));
    const ins = db.prepare(
      `INSERT INTO google_insights (kind, key, label, extra, spend, impressions, clicks, conversions, conv_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let stored = 0;
    for (const rep of REPORTS) {
      const rows = await attempt(rep.kind.replace('_', ' '), () => search(rep.query(since, until)));
      if (!rows) continue;
      const sums = new Map<string, { label: string; extra?: Row } & GoogleMetrics>();
      for (const r of rows) {
        const k = rep.row(r);
        if (!k) continue;
        const m = metrics(r);
        const x = sums.get(k.key) ?? { label: k.label, extra: k.extra, spend: 0, impressions: 0, clicks: 0, conversions: 0, conv_value: 0 };
        x.spend += m.spend;
        x.impressions += m.impressions;
        x.clicks += m.clicks;
        x.conversions += m.conversions;
        x.conv_value += m.conv_value;
        sums.set(k.key, x);
      }
      // State names: Google gives "geoTargetConstants/20xxx".
      if (rep.kind === 'region' && sums.size) {
        const names = await attempt('state names', () =>
          search(`SELECT geo_target_constant.resource_name, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.resource_name IN (${[...sums.keys()].map((k) => `'${k.replace(/'/g, '')}'`).join(', ')})`),
        );
        for (const n of names ?? []) {
          const g = obj(n.geoTargetConstant);
          const s = sums.get(str(g.resourceName));
          if (s && g.name) s.label = stateName(str(g.name)) ?? str(g.name);
        }
      }
      transaction(db, () => {
        db.prepare('DELETE FROM google_insights WHERE kind = ?').run(rep.kind);
        for (const [key, x] of sums) {
          ins.run(rep.kind, key, x.label, x.extra ? JSON.stringify(x.extra) : null, x.spend, x.impressions, x.clicks, x.conversions, x.conv_value);
          stored++;
        }
      });
    }

    // Per campaign, last 30 days: how many of the searches it could have shown on it did show on.
    const from30 = addDays(until, -29);
    const reach = await attempt('search share', () =>
      search(
        'SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.bidding_strategy_type, metrics.search_impression_share, ' +
          `metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share, metrics.cost_micros, metrics.conversions FROM campaign WHERE segments.date BETWEEN '${from30}' AND '${until}'`,
      ),
    );
    const share = (v: unknown) => (v == null ? null : Math.min(1, Math.max(0, num(v))));
    const campaigns = (reach ?? []).map((r) => {
      const c = obj(r.campaign);
      const m = obj(r.metrics);
      return {
        id: str(c.id),
        name: str(c.name),
        channel: str(c.advertisingChannelType) || null,
        bidding: str(c.biddingStrategyType) || null,
        spend: num(m.costMicros) / 1_000_000,
        conversions: num(m.conversions),
        shown: share(m.searchImpressionShare),
        lost_budget: share(m.searchBudgetLostImpressionShare),
        lost_rank: share(m.searchRankLostImpressionShare),
      };
    });

    const actions = await attempt('conversion actions', () =>
      search(
        'SELECT conversion_action.id, conversion_action.name, conversion_action.status, conversion_action.category, conversion_action.type, conversion_action.primary_for_goal ' +
          "FROM conversion_action WHERE conversion_action.status != 'REMOVED'",
      ),
    );
    const recent = await attempt('recent conversions', () =>
      search(`SELECT conversion_action.id, metrics.all_conversions FROM conversion_action WHERE segments.date BETWEEN '${from30}' AND '${until}'`),
    );
    const recentBy = new Map<string, number>();
    for (const r of recent ?? []) {
      const id = str(obj(r.conversionAction).id);
      recentBy.set(id, (recentBy.get(id) ?? 0) + num(obj(r.metrics).allConversions));
    }
    const conversionActions: GoogleConversionAction[] = (actions ?? []).map((r) => {
      const a = obj(r.conversionAction);
      return {
        id: str(a.id),
        name: str(a.name),
        status: str(a.status),
        category: str(a.category),
        type: str(a.type),
        primary: a.primaryForGoal === true,
        recent: recentBy.get(str(a.id)) ?? 0,
      };
    });

    const [acct] = (await attempt('account settings', () => search('SELECT customer.auto_tagging_enabled, customer.final_url_suffix FROM customer'))) ?? [];
    const c = obj(acct?.customer);

    const prev = readState(db);
    setSetting(
      db,
      'google_insights_state',
      JSON.stringify({
        from: since,
        to: until,
        campaigns: reach ? campaigns : prev.campaigns,
        conversion_actions: actions ? conversionActions : prev.conversion_actions,
        auto_tagging: acct ? c.autoTaggingEnabled === true : prev.auto_tagging,
        final_url_suffix: acct ? str(c.finalUrlSuffix) : prev.final_url_suffix,
      }),
    );
    setSetting(db, 'google_insights_at', now.toISOString());
    setSetting(db, 'google_insights_errors', JSON.stringify(errors));
    console.log(`Google ads details synced: ${stored} rows${errors.length ? `, ${errors.length} reports refused` : ''}.`);
    return stored;
  } finally {
    running = false;
  }
}

interface State {
  from: string | null;
  to: string | null;
  campaigns: Omit<GoogleCampaignReach, 'advice'>[];
  conversion_actions: GoogleConversionAction[];
  auto_tagging: boolean | null;
  final_url_suffix: string | null;
}

function readState(db: Db): State {
  const empty: State = { from: null, to: null, campaigns: [], conversion_actions: [], auto_tagging: null, final_url_suffix: null };
  try {
    return { ...empty, ...JSON.parse(getSetting(db, 'google_insights_state') || '{}') };
  } catch {
    return empty;
  }
}

/**
 * Is Google told when someone buys? unknown: never read from Google; missing: no purchase action;
 * secondary: there is one, but bidding ignores it; silent: set up, nothing recorded in 30 days (normal
 * before the first order from an ad); ready: recording, or the owner checked it with a test order.
 */
export function purchaseTracking(db: Db): PurchaseTracking {
  if (!getSetting(db, 'google_insights_at')) return 'unknown';
  const on = readState(db).conversion_actions.filter((a) => a.category === 'PURCHASE' && a.status === 'ENABLED');
  if (!on.length) return 'missing';
  const primary = on.filter((a) => a.primary);
  if (!primary.length) return 'secondary';
  return primary.some((a) => a.recent > 0) || getSetting(db, 'google_purchase_confirmed') ? 'ready' : 'silent';
}

// ---------- the page's view ----------

interface Stored extends GoogleMetrics {
  kind: string;
  key: string;
  label: string;
  extra: string | null;
}

function compare(rows: Stored[], goal: 'conversions' | 'clicks'): GoogleSegment[] {
  const total = rows.reduce((s, r) => s + r[goal], 0);
  const spend = rows.reduce((s, r) => s + r.spend, 0);
  return rows.map(({ kind: _k, extra: _e, ...r }) => {
    const results = r[goal];
    const expected = spend ? (r.spend / spend) * total : 0;
    const index = (results + SMOOTH) / (expected + SMOOTH);
    const verdict = results < SMOOTH && expected < SMOOTH ? 'thin' : index >= 1.2 && results >= SMOOTH ? 'strong' : index <= 0.8 ? 'weak' : 'average';
    return { ...r, index: Math.round(index * 100) / 100, verdict };
  });
}

const parse = (s: string | null): Row => {
  try {
    return s ? JSON.parse(s) : {};
  } catch {
    return {};
  }
};

export function googleInsights(db: Db): GoogleInsights {
  const all = db.prepare('SELECT kind, key, label, extra, spend, impressions, clicks, conversions, conv_value FROM google_insights').all() as unknown as Stored[];
  const of = (kind: string) => all.filter((r) => r.kind === kind);
  const st = readState(db);
  const e = orderEconomics(db);
  const limit = Math.max(e.target_cpa, e.break_even_cpa ?? e.target_cpa * 3);
  let partial: string[] = [];
  try {
    partial = JSON.parse(getSetting(db, 'google_insights_errors') || '[]');
  } catch {
    partial = [];
  }

  // Totals come from the device split: every click has a device.
  const totals: GoogleMetrics = { spend: 0, impressions: 0, clicks: 0, conversions: 0, conv_value: 0 };
  for (const r of of('device')) for (const k of Object.keys(totals) as (keyof GoogleMetrics)[]) totals[k] += r[k];
  const goal = totals.conversions >= 15 ? 'conversions' : 'clicks';

  // ---------- setup check ----------
  const purchase = st.conversion_actions.filter((a) => a.category === 'PURCHASE' && a.status === 'ENABLED');
  const tracksPurchases = purchase.length > 0;
  const campaignCount = (db.prepare("SELECT COUNT(*) n FROM ad_objects WHERE platform = 'google' AND level = 'campaign' AND status != 'DELETED'").get() as { n: number }).n;
  const tagged = /utm_campaign=/i.test(st.final_url_suffix ?? '');
  const recentSpend = st.campaigns.reduce((s, c) => s + c.spend, 0);
  const checks: GoogleCheck[] = [
    {
      ok: campaignCount > 0,
      label: campaignCount ? `${campaignCount} campaign${campaignCount === 1 ? '' : 's'} in the account` : 'No campaigns in the account yet',
      fix: campaignCount ? null : 'Create the first campaign in Google Ads. The CRM reads it at the next sync.',
    },
    {
      ok: tagged,
      label: tagged ? 'Final URL suffix set: store orders name their campaign' : 'Final URL suffix missing',
      fix: tagged ? null : 'Admin → Account settings → Tracking → Final URL suffix: paste the line shown below, so store orders can be tied to campaigns.',
    },
    {
      ok: st.auto_tagging !== false,
      label: st.auto_tagging === false ? 'Auto-tagging is off' : 'Auto-tagging on',
      fix: st.auto_tagging === false ? 'Admin → Account settings → Auto-tagging: tick "Tag the URL that people click through from my ad", so Google can count purchases.' : null,
    },
    {
      ok: tracksPurchases,
      label: tracksPurchases ? `Purchases tracked (${purchase.map((a) => a.name).join(', ')})` : 'Google is not told about purchases',
      fix: tracksPurchases
        ? null
        : 'Goals → Conversions → add a Purchase conversion from the website (the Google for WooCommerce plugin can do it). Without it Google bids for clicks, not buyers.',
    },
  ];
  if (tracksPurchases && recentSpend > 0) {
    const n = purchase.reduce((s, a) => s + a.recent, 0);
    checks.push({
      ok: n > 0,
      label: n > 0 ? `${Math.round(n)} purchases recorded in the last 30 days` : 'No purchases recorded in the last 30 days',
      fix: n > 0 ? null : 'Place a test order from an ad click, then check Goals → Conversions → the purchase action shows "Recording conversions".',
    },
    );
  }

  // ---------- search terms ----------
  const search_terms: GoogleSearchTerm[] = of('search_term')
    .map((r) => {
      const status = str(parse(r.extra).status) || 'NONE';
      const m = { spend: r.spend, impressions: r.impressions, clicks: r.clicks, conversions: r.conversions, conv_value: r.conv_value };
      const base = { term: r.label, status, ...m };
      if (status === 'EXCLUDED') return { ...base, action: 'blocked' as const, reason: 'Already a negative keyword.' };
      if (r.conversions > 0) {
        const cpc = r.spend / r.conversions;
        const per = `${rupees(cpc)} per conversion (${Math.round(r.conversions * 10) / 10})`;
        if (cpc <= limit)
          return status.startsWith('ADDED')
            ? { ...base, action: 'keep' as const, reason: `${per}, within break-even.` }
            : { ...base, action: 'add' as const, reason: `${per}, within break-even. Add it as a keyword so you control its bid.` };
        if (r.spend >= 2 * limit) return { ...base, action: 'block' as const, reason: `${per}: more than an order leaves you (${rupees(limit)}).` };
        return { ...base, action: 'watch' as const, reason: `${per} so far, above break-even.` };
      }
      if (!tracksPurchases) return { ...base, action: 'watch' as const, reason: "Google isn't counting purchases yet, so this can't be judged. Fix the setup check first." };
      if (r.spend >= limit) return { ...base, action: 'block' as const, reason: `${rupees(r.spend)} on ${r.clicks} clicks, nothing bought.` };
      return { ...base, action: 'watch' as const, reason: `${rupees(r.spend)} spent, nothing bought yet. Judge it after ${rupees(limit)}.` };
    })
    .sort((a, b) => b.spend - a.spend || b.clicks - a.clicks)
    .slice(0, 200);
  const blocks = search_terms.filter((t) => t.action === 'block');

  // ---------- keywords ----------
  const keywords: GoogleKeyword[] = of('keyword')
    .map((r) => {
      const x = parse(r.extra);
      const quality = x.quality == null ? null : num(x.quality);
      const notes: string[] = [];
      if (quality != null && quality <= 4) notes.push(`Low quality (${quality}/10): the ad and page don't match this search well, so Google charges more per click.`);
      if (tracksPurchases && r.conversions === 0 && r.spend >= limit) notes.push(`${rupees(r.spend)} spent with nothing bought: pause it or lower its bid.`);
      return {
        id: r.key,
        text: r.label,
        match: str(x.match).toLowerCase(),
        quality,
        status: str(x.status),
        ad_group: (x.ad_group as string | null) ?? null,
        note: notes.join(' ') || null,
        spend: r.spend,
        impressions: r.impressions,
        clicks: r.clicks,
        conversions: r.conversions,
        conv_value: r.conv_value,
      };
    })
    .sort((a, b) => b.spend - a.spend)
    .slice(0, 100);

  const ad_groups: GoogleAdGroup[] = of('ad_group')
    .map((r) => {
      const x = parse(r.extra);
      return { id: r.key, name: r.label, status: str(x.status), campaign: (x.campaign as string | null) ?? null, spend: r.spend, impressions: r.impressions, clicks: r.clicks, conversions: r.conversions, conv_value: r.conv_value };
    })
    .sort((a, b) => b.spend - a.spend);

  // ---------- splits ----------
  const storeByState = new Map<string, number>();
  for (const o of db
    .prepare("SELECT state, COUNT(*) n FROM orders o WHERE o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled' AND o.channel IN ('website', 'whatsapp') GROUP BY state")
    .all() as { state: string | null; n: number }[]) {
    const name = stateName(o.state);
    if (name) storeByState.set(name, (storeByState.get(name) ?? 0) + o.n);
  }
  const split = (kind: GoogleSplit, order: (a: GoogleSegment, b: GoogleSegment) => number) => compare(of(kind), goal).sort(order);
  const bySpend = (a: GoogleSegment, b: GoogleSegment) => b.spend - a.spend;
  const byKey = (a: GoogleSegment, b: GoogleSegment) => a.key.localeCompare(b.key);
  const splits = {
    device: split('device', bySpend),
    age: split('age', byKey),
    gender: split('gender', bySpend),
    income: split('income', (a, b) => b.key.localeCompare(a.key)),
    region: split('region', bySpend).map((s) => ({ ...s, store_orders: storeByState.get(s.label) ?? 0 })),
    hour: split('hour', byKey),
    weekday: split('weekday', byKey),
  };

  // ---------- reach per campaign ----------
  const campaigns: GoogleCampaignReach[] = st.campaigns
    .filter((c) => c.spend > 0 || c.shown != null)
    .map((c) => {
      const cpc = c.conversions ? c.spend / c.conversions : null;
      const advice: string[] = [];
      if ((c.lost_budget ?? 0) >= 0.2)
        advice.push(
          cpc != null && cpc <= limit
            ? `Missed ${pct(c.lost_budget!)} of searches because the daily budget ran out, and it earns its keep (${rupees(cpc)} per conversion): raise the budget.`
            : `Missed ${pct(c.lost_budget!)} of searches to budget, but it isn't profitable yet: fix that before spending more.`,
        );
      if ((c.lost_rank ?? 0) >= 0.3) advice.push(`Missed ${pct(c.lost_rank!)} to ad rank: sharpen the ad text and landing page, or raise bids.`);
      return { ...c, advice: advice.join(' ') || null };
    })
    .sort((a, b) => b.spend - a.spend);

  // ---------- to-dos ----------
  const tips: string[] = [];
  for (const ch of checks) if (!ch.ok && ch.fix && campaignCount) tips.push(ch.fix);
  const wasted = blocks.reduce((s, t) => s + t.spend, 0);
  if (blocks.length) tips.push(`Block ${blocks.length} search${blocks.length === 1 ? '' : 'es'} that cost ${rupees(wasted)} with nothing to show: copy the list under "What people searched" into Keywords → Negative keywords.`);
  const adds = search_terms.filter((t) => t.action === 'add');
  if (adds.length) tips.push(`Add ${adds.slice(0, 3).map((t) => `"${t.term}"`).join(', ')}${adds.length > 3 ? ` and ${adds.length - 3} more` : ''} as keywords: they bring conversions within break-even.`);
  for (const c of campaigns) if (c.advice) tips.push(`${c.name}: ${c.advice}`);
  const low = keywords.filter((k) => k.quality != null && k.quality <= 4 && k.spend > 0);
  if (low.length) tips.push(`${low.length} keyword${low.length === 1 ? ' has' : 's have'} low quality scores: write ads that repeat the keyword and send them to the matching product page.`);
  const weakDevice = splits.device.find((d) => d.verdict === 'weak' && d.spend >= limit);
  if (weakDevice) tips.push(`${weakDevice.label} bring fewer ${goal} for the money: try a lower bid there (campaign → Devices).`);

  return {
    synced_at: getSetting(db, 'google_insights_at') || null,
    error: getSetting(db, 'google_ads_last_error') || null,
    partial_errors: partial,
    from: st.from,
    to: st.to,
    goal,
    totals,
    checks,
    search_terms,
    negatives: blocks.map((t) => `[${t.term}]`),
    wasted,
    keywords,
    ad_groups,
    splits,
    campaigns,
    conversion_actions: st.conversion_actions,
    tips: tips.slice(0, 8),
  };
}

/** The details as text, for Claude's analysis of the Google tab. */
export function googleInsightsText(i: GoogleInsights): string[] {
  const out: string[] = [];
  const m = (x: GoogleMetrics) => `₹${Math.round(x.spend)}, ${x.clicks} clicks, ${Math.round(x.conversions * 10) / 10} conversions`;
  out.push(`Setup: ${i.checks.map((c) => `${c.ok ? 'OK' : 'PROBLEM'} ${c.label}`).join('; ')}.`);
  if (i.search_terms.length) {
    out.push('What people searched (top by spend), with the suggested action:');
    out.push(...i.search_terms.slice(0, 30).map((t) => `- "${t.term}": ${m(t)} → ${t.action} (${t.reason})`));
  }
  if (i.keywords.length) out.push('Keywords:', ...i.keywords.slice(0, 20).map((k) => `- "${k.text}" (${k.match}${k.quality != null ? `, quality ${k.quality}/10` : ''}): ${m(k)}`));
  if (i.campaigns.length)
    out.push(
      'Search share, last 30 days:',
      ...i.campaigns.map((c) => `- ${c.name}: shown on ${c.shown == null ? 'n/a' : pct(c.shown)}, lost to budget ${c.lost_budget == null ? 'n/a' : pct(c.lost_budget)}, lost to rank ${c.lost_rank == null ? 'n/a' : pct(c.lost_rank)}`),
    );
  for (const k of ['device', 'age', 'gender', 'income', 'region', 'weekday'] as GoogleSplit[]) {
    const rows = i.splits[k].filter((s) => s.spend > 0).slice(0, 10);
    if (rows.length) out.push(`By ${k} (compared on ${i.goal}): ${rows.map((s) => `${s.label} ${m(s)} (${s.verdict}${s.store_orders != null ? `, ${s.store_orders} store orders all-time` : ''})`).join('; ')}.`);
  }
  return out;
}

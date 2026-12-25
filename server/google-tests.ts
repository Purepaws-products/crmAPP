// Creative tests in Google Ads, built from the CRM (see shared/google-tests.ts).
//
// Picture tests (Demand Gen) instead make one campaign per ad, each with its own budget, the same
// places and people, and one picture ad with the test's logo: Google can't move money between
// them, like Meta's ad sets. Pausing a picture ad pauses its campaign.
//
// "Create in Google" makes, in one all-or-nothing change: a budget, a Search campaign (paused,
// manual cost per click, Google Search only, our Final URL suffix so orders name their ad), its
// places and English, one ad group that rotates ads evenly, the keywords, and one responsive search
// ad per variant. Nothing spends until the owner presses Start. After the end date the app pauses
// the campaign. Test mode, when on, may pause an ad judged Drop after its first 3 days; it never
// raises a budget or bid, never starts anything, and always leaves one ad running. Every change is
// logged in ad_actions (platform 'google').
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import type { GoogleAdsConfig, GoogleMutate, GoogleSearch } from './google-ads.ts';
import { GoogleAdsError } from './google-ads.ts';
import { judge, orderEconomics, setCampaignCoupon } from './marketing.ts';
import { googleInsights, purchaseTracking } from './google-insights.ts';
import { audienceProfile } from './audience.ts';
import { HttpError } from './http.ts';
import { GOOGLE_URL_SUFFIX } from '../shared/marketing.ts';
import { MAX_DAILY_TOTAL, type AdAction, type AdTestStatus } from '../shared/ad-tests.ts';
import {
  GOOGLE_INDIA,
  excludedAges,
  type GoogleTestKind,
  GOOGLE_LIMITS as L,
  GOOGLE_MAX_CPC,
  GOOGLE_MIN_DAILY_PER_AD,
  type GoogleAdInput,
  type GooglePlace,
  type GoogleTest,
  type GoogleTestAd,
  type GoogleTestInput,
  type GoogleTestSuggestions,
} from '../shared/google-tests.ts';

const iso = () => new Date().toISOString();
const SOLD = "o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled'";
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const indiaToday = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const micros = (rupees: number) => String(Math.round(rupees * 1_000_000));
type Row = Record<string, unknown>;
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Row) : {});
const lastId = (resourceName: unknown) => String(resourceName ?? '').split('/').pop()?.split('~').pop() ?? '';

// ---------- reading ----------

interface TestRow {
  id: number;
  name: string;
  settings: string;
  status: AdTestStatus;
  campaign_id: string | null;
  ad_group_id: string | null;
  autopilot: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
}
interface AdRow {
  id: number;
  ad: string;
  ad_id: string | null;
  campaign_id: string | null;
  ad_group_id: string | null;
  approval: string | null;
  paused_reason: string | null;
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
}

export function getGoogleTest(db: Db, id: number, today = indiaToday()): GoogleTest | null {
  const t = db.prepare('SELECT * FROM google_tests WHERE id = ?').get(id) as TestRow | undefined;
  if (!t) return null;
  const settings = JSON.parse(t.settings) as GoogleTestInput & { end_date?: string };
  const e = orderEconomics(db, today);
  const since = t.started_at ? indiaToday(new Date(t.started_at)) : settings.start_date;
  // utm_content={creative} in our Final URL suffix is the ad id.
  const ordersQ = db.prepare(
    `SELECT COUNT(*) n, COALESCE(SUM(o.total), 0) revenue FROM orders o
     WHERE o.attr_channel = 'google_ads' AND ${SOLD} AND o.attr_content = ? AND date(o.placed_at, '+330 minutes') >= ?`,
  );
  const ads = (db.prepare('SELECT * FROM google_test_ads WHERE test_id = ? ORDER BY id').all(id) as unknown as AdRow[]).map((a): GoogleTestAd => {
    const o = a.ad_id ? (ordersQ.get(a.ad_id, since) as { n: number; revenue: number }) : { n: 0, revenue: 0 };
    return {
      ...(JSON.parse(a.ad) as GoogleAdInput),
      id: a.id,
      ad_id: a.ad_id,
      campaign_id: a.campaign_id ?? t.campaign_id,
      ad_group_id: a.ad_group_id ?? t.ad_group_id,
      approval: a.approval,
      paused_reason: a.paused_reason,
      spend: a.spend,
      impressions: a.impressions,
      clicks: a.clicks,
      conversions: a.conversions,
      store_orders: o.n,
      store_revenue: o.revenue,
      verdict: a.ad_id ? judge({ spend: a.spend, store_orders: o.n, add_to_cart: 0, tracked: true, coupon_code: null }, e) : null,
    };
  });
  const { end_date, ...input } = settings;
  return {
    ...input,
    id: t.id,
    name: t.name,
    status: t.status,
    campaign_id: t.campaign_id,
    ad_group_id: t.ad_group_id,
    end_date: end_date ?? null,
    autopilot: !!t.autopilot,
    created_at: t.created_at,
    started_at: t.started_at,
    error: t.error,
    ads,
  };
}

export function listGoogleTests(db: Db): GoogleTest[] {
  return (db.prepare('SELECT id FROM google_tests ORDER BY id DESC').all() as { id: number }[]).map((r) => getGoogleTest(db, r.id)!);
}

export function listGoogleActions(db: Db, testId: number): AdAction[] {
  const rows = db.prepare("SELECT * FROM ad_actions WHERE platform = 'google' AND test_id = ? ORDER BY id DESC").all(testId) as unknown as (Omit<AdAction, 'ok'> & { ok: number })[];
  return rows.map((r) => ({ ...r, ok: !!r.ok }));
}

function log(db: Db, a: Omit<AdAction, 'id' | 'at'>) {
  db.prepare("INSERT INTO ad_actions (platform, test_id, at, by, action, object_id, detail, ok) VALUES ('google', ?, ?, ?, ?, ?, ?, ?)").run(
    a.test_id,
    iso(),
    a.by,
    a.action,
    a.object_id,
    a.detail.slice(0, 500),
    a.ok ? 1 : 0,
  );
}

// ---------- drafts ----------

const clean = (list: string[]) => [...new Map(list.map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).map((x) => [x.toLowerCase(), x])).values()];

export function cleanTest(s: GoogleTestInput): GoogleTestInput {
  const kind: GoogleTestKind = s.kind ?? 'search';
  return {
    ...s,
    kind,
    name: s.name.trim(),
    keywords: kind === 'picture' ? [] : clean(s.keywords.map((k) => k.toLowerCase().replace(/^["[]|["\]]$/g, ''))),
    business_name: (s.business_name ?? '').trim().slice(0, L.businessName) || 'Kochin Jerky Company',
    coupon_code: s.coupon_code?.trim().toLowerCase() || null,
    bidding: kind === 'picture' ? 'clicks' : (s.bidding ?? 'clicks'),
    target_cpa: kind !== 'picture' && s.bidding === 'sales' ? (s.target_cpa ?? null) : null,
    negatives: kind === 'picture' ? [] : clean((s.negatives ?? []).map((k) => k.toLowerCase())),
    skip_incomes: kind === 'picture' ? [] : (s.skip_incomes ?? []),
  };
}

/** Campaigns of a test: one for search, one per ad for pictures (only those already made). */
const campaignsOf = (t: GoogleTest) => [...new Set(t.kind === 'picture' ? t.ads.map((a) => a.campaign_id).filter((x): x is string => !!x) : t.campaign_id ? [t.campaign_id] : [])];

export function cleanAd(a: GoogleAdInput, kind: GoogleTestInput['kind'] = 'search'): GoogleAdInput {
  // Picture ads have no link words: Google shows the business name instead.
  if (kind === 'picture') a = { ...a, path1: null, path2: null };
  return {
    ...a,
    label: a.label.trim(),
    headlines: clean(a.headlines),
    descriptions: clean(a.descriptions),
    path1: a.path1?.trim().replace(/\s+/g, '-') || null,
    path2: a.path1?.trim() ? a.path2?.trim().replace(/\s+/g, '-') || null : null,
    link: a.link?.trim() || null,
  };
}

/**
 * The money model, the same for both kinds: daily_budget is what the whole test may spend a day.
 * Search tests have one campaign with that budget, shared by the ads. Picture tests have one
 * campaign per ad, each with an equal share of it.
 */
export const campaignBudget = (t: Pick<GoogleTestInput, 'kind' | 'daily_budget'>, campaigns: number) =>
  t.kind === 'picture' ? Math.floor(t.daily_budget / Math.max(1, campaigns)) : t.daily_budget;

/** The smallest total a day that gives each campaign Google's minimum. */
export const totalForMinimum = (kind: GoogleTestKind | undefined, min: number, ads: number) => (kind === 'picture' ? min * Math.max(1, ads) : min);

export function checkGoogleTest(s: GoogleTestInput, ads: number) {
  if (s.kind === 'picture') {
    // picture ads need no keywords
  } else if (!s.keywords.length) throw new HttpError(400, 'Add at least one keyword: the searches the ads should show on.');
  if (s.keywords.length > L.maxKeywords) throw new HttpError(400, `At most ${L.maxKeywords} keywords.`);
  const long = s.keywords.find((k) => k.length > L.keyword || k.split(' ').length > 10);
  if (long) throw new HttpError(400, `"${long}" is too long for a keyword (${L.keyword} letters, 10 words at most).`);
  const negatives = s.negatives ?? [];
  if (negatives.length > L.maxNegatives) throw new HttpError(400, `At most ${L.maxNegatives} words to keep away from.`);
  const clash = s.keywords.find((k) => negatives.some((n) => ` ${k} `.includes(` ${n} `)));
  if (clash) throw new HttpError(400, `"${clash}" contains a word you're keeping away from, so its ads would never show. Remove one of the two.`);
  if (!s.locations.length) throw new HttpError(400, 'Pick where the ads show: India or some states.');
  if ((s.age_min ?? 18) > (s.age_max ?? 65)) throw new HttpError(400, 'The youngest age is above the oldest.');
  if (excludedAges(s.age_min, s.age_max).length === 6) throw new HttpError(400, 'That age range leaves out every Google age group.');
  if (s.max_cpc < 1 || s.max_cpc > GOOGLE_MAX_CPC) throw new HttpError(400, `The most per click must be between ₹1 and ₹${GOOGLE_MAX_CPC}.`);
  if (s.bidding !== 'sales' && s.max_cpc > s.daily_budget) throw new HttpError(400, 'The most per click is more than the whole daily budget.');
  const n = Math.max(1, ads);
  if (s.daily_budget < GOOGLE_MIN_DAILY_PER_AD * n)
    throw new HttpError(400, `With ${n} ad${n === 1 ? '' : 's'} give the test at least ₹${GOOGLE_MIN_DAILY_PER_AD * n} a day in total (₹${GOOGLE_MIN_DAILY_PER_AD} for each), or Google can't show each enough to compare.`);
  if (s.daily_budget > MAX_DAILY_TOTAL) throw new HttpError(400, `This app keeps one test under ₹${MAX_DAILY_TOTAL} a day.`);
  if (!/^https:\/\//.test(s.link)) throw new HttpError(400, 'The link must start with https://');
}

export function checkGoogleAd(a: GoogleAdInput, kind: GoogleTestKind = 'search') {
  if (!a.label) throw new HttpError(400, 'Give the ad a short name, so you can tell the ads apart.');
  if (kind === 'picture') return checkPictureAd(a);
  if (a.headlines.length < L.minHeadlines || a.headlines.length > L.maxHeadlines) throw new HttpError(400, `Write ${L.minHeadlines} to ${L.maxHeadlines} headlines (different from each other).`);
  if (a.descriptions.length < L.minDescriptions || a.descriptions.length > L.maxDescriptions)
    throw new HttpError(400, `Write ${L.minDescriptions} to ${L.maxDescriptions} descriptions (different from each other).`);
  const h = a.headlines.find((x) => x.length > L.headline);
  if (h) throw new HttpError(400, `"${h}" is ${h.length} letters: headlines can have ${L.headline} at most.`);
  const d = a.descriptions.find((x) => x.length > L.description);
  if (d) throw new HttpError(400, `A description is ${d.length} letters: ${L.description} at most.`);
  for (const p of [a.path1, a.path2]) if (p && p.length > L.path) throw new HttpError(400, `"${p}" is too long for the link words (${L.path} letters each).`);
  if (a.link && !/^https:\/\//.test(a.link)) throw new HttpError(400, "The ad's link must start with https://");
  // Google refuses ads in all capitals or with a lot of !!!.
  const shout = [...a.headlines, ...a.descriptions].find((x) => /!.*!/.test(x) || (x.replace(/[^A-Za-z]/g, '').length >= 4 && x === x.toUpperCase()));
  if (shout) throw new HttpError(400, `"${shout}": Google refuses text in capitals or with more than one "!".`);
}

function checkPictureAd(a: GoogleAdInput) {
  if (!a.image_landscape || !a.image_square) throw new HttpError(400, 'Upload a picture for this ad.');
  if (a.headlines.length < 1 || a.headlines.length > L.maxPictureHeadlines) throw new HttpError(400, `Write 1 to ${L.maxPictureHeadlines} headlines (different from each other).`);
  if (a.descriptions.length < 1 || a.descriptions.length > L.maxPictureDescriptions) throw new HttpError(400, `Write 1 to ${L.maxPictureDescriptions} descriptions (different from each other).`);
  const h = a.headlines.find((x) => x.length > L.pictureHeadline);
  if (h) throw new HttpError(400, `"${h}" is ${h.length} letters: picture ad headlines can have ${L.pictureHeadline} at most.`);
  const d = a.descriptions.find((x) => x.length > L.pictureDescription);
  if (d) throw new HttpError(400, `A description is ${d.length} letters: ${L.pictureDescription} at most.`);
  if (a.link && !/^https:\/\//.test(a.link)) throw new HttpError(400, "The ad's link must start with https://");
  const shout = [...a.headlines, ...a.descriptions].find((x) => /!.*!/.test(x) || (x.replace(/[^A-Za-z]/g, '').length >= 4 && x === x.toUpperCase()));
  if (shout) throw new HttpError(400, `"${shout}": Google refuses text in capitals or with more than one "!".`);
}

/** An image for picture ads, added to the account's asset library. Returns the asset's name. */
export async function uploadGoogleImage(mutate: GoogleMutate, bytes: Buffer, kind: string, now = new Date()) {
  const [r] = await mutate([
    { assetOperation: { create: { name: `CRM ${kind} ${now.toISOString().replace(/\D/g, '').slice(0, 14)} ${Math.random().toString(36).slice(2, 7)}`, type: 'IMAGE', imageAsset: { data: bytes.toString('base64') } } } },
  ]);
  const asset = String(obj(r?.assetResult).resourceName ?? '');
  if (!asset) throw new HttpError(502, 'Google kept no image.');
  return { asset };
}

const draft = (db: Db, id: number) => {
  const t = getGoogleTest(db, id);
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status !== 'draft') throw new HttpError(409, 'This test is already in Google. Make a new test to change it.');
  return t;
};

export function createGoogleTest(db: Db, input: GoogleTestInput) {
  const s = cleanTest(input);
  checkGoogleTest(s, 0);
  const r = db.prepare('INSERT INTO google_tests (name, settings, created_at) VALUES (?, ?, ?)').run(s.name, JSON.stringify(s), iso());
  return getGoogleTest(db, Number(r.lastInsertRowid))!;
}

export function updateGoogleTest(db: Db, id: number, input: GoogleTestInput) {
  const t = draft(db, id);
  const s = cleanTest(input);
  checkGoogleTest(s, t.ads.length);
  db.prepare('UPDATE google_tests SET name = ?, settings = ? WHERE id = ?').run(s.name, JSON.stringify(s), id);
  return getGoogleTest(db, id)!;
}

export function deleteGoogleTest(db: Db, id: number) {
  draft(db, id);
  db.prepare('DELETE FROM google_tests WHERE id = ?').run(id);
}

export function addGoogleAd(db: Db, testId: number, input: GoogleAdInput) {
  const t = draft(db, testId);
  if (t.ads.length >= L.maxAds) throw new HttpError(400, `A test can have ${L.maxAds} ads at most.`);
  const a = cleanAd(input, t.kind);
  checkGoogleAd(a, t.kind);
  db.prepare('INSERT INTO google_test_ads (test_id, ad) VALUES (?, ?)').run(testId, JSON.stringify(a));
  return getGoogleTest(db, testId)!;
}

export function updateGoogleAd(db: Db, testId: number, adId: number, input: GoogleAdInput) {
  const t = draft(db, testId);
  const a = cleanAd(input, t.kind);
  checkGoogleAd(a, t.kind);
  const r = db.prepare('UPDATE google_test_ads SET ad = ? WHERE id = ? AND test_id = ?').run(JSON.stringify(a), adId, testId);
  if (!r.changes) throw new HttpError(404, 'No such ad');
  return getGoogleTest(db, testId)!;
}

export function removeGoogleAd(db: Db, testId: number, adId: number) {
  draft(db, testId);
  db.prepare('DELETE FROM google_test_ads WHERE id = ? AND test_id = ?').run(adId, testId);
  return getGoogleTest(db, testId)!;
}

// ---------- places and starting points ----------

/** India's states as Google names them, read once and kept. */
export async function googleStates(db: Db, search: GoogleSearch): Promise<GooglePlace[]> {
  try {
    const kept = JSON.parse(getSetting(db, 'google_states') || '[]') as GooglePlace[];
    if (kept.length) return [GOOGLE_INDIA, ...kept];
  } catch {
    // read again
  }
  const rows = await search(
    "SELECT geo_target_constant.id, geo_target_constant.name FROM geo_target_constant WHERE geo_target_constant.country_code = 'IN' AND geo_target_constant.target_type IN ('State', 'Union Territory') AND geo_target_constant.status = 'ENABLED'",
  );
  const states = rows
    .map((r) => obj(r.geoTargetConstant))
    .map((g) => ({ id: String(g.id ?? ''), name: String(g.name ?? '') }))
    .filter((g) => g.id && g.name)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (states.length) setSetting(db, 'google_states', JSON.stringify(states));
  return [GOOGLE_INDIA, ...states];
}

/** Keywords from searches that already worked, states where buyers are, phrases for headlines. */
/** Which parts Google refused, in words, from its field paths ("mutate_operations[3]…"). */
export function whichParts(ops: Row[], fields: string[], codes: string[] = []) {
  const words = new Set<string>();
  // The real causes first; "not found" ones only point at something refused before them.
  const order = fields.map((f, i) => ({ f, knockOn: /NOT_FOUND/.test(codes[i] ?? '') })).sort((a, b) => Number(a.knockOn) - Number(b.knockOn));
  const real = order.filter((x) => !x.knockOn);
  for (const { f } of real.length ? real : order) {
    const i = Number(/mutate_operations\[(\d+)\]/.exec(f)?.[1]);
    const op = Number.isInteger(i) ? ops[i] : undefined;
    if (!op) continue;
    const [kind, body] = Object.entries(op)[0] as [string, Row];
    const c = obj(body.create ?? body.update);
    const what =
      kind === 'campaignBudgetOperation' ? 'the budget'
      : kind === 'campaignOperation' ? `the campaign "${String(c.name ?? '')}"`
      : kind === 'adGroupOperation' ? `the ad group "${String(c.name ?? '')}"`
      : kind === 'adGroupAdOperation' ? `the ad "${String(obj(c.ad).name ?? '')}"`
      : kind.endsWith('CriterionOperation')
        ? `${kind.startsWith('campaign') ? 'campaign' : 'ad group'} ${c.location ? 'place' : c.language ? 'language' : c.keyword ? `keyword "${String(obj(c.keyword).text ?? '')}"` : c.ageRange ? 'age group' : c.gender ? 'gender' : c.incomeRange ? 'income group' : 'targeting'}`
        : kind.replace(/Operation$/, '');
    // The setting inside it, when Google named one: "…operation.create.target_spend" → target spend.
    const inner = /\.(?:create|update)\.([a-z_.]+)/.exec(f)?.[1]?.replace(/[_.]/g, ' ');
    words.add(`${what.trim()}${inner ? ` (${inner})` : ''}`);
  }
  return [...words].slice(0, 6).join(', ');
}

/** Google's minimum in the test's own terms: the total a day to set. */
function minimumMessage(t: GoogleTest, min: number) {
  const n = t.ads.length;
  const need = totalForMinimum(t.kind, min, n);
  return t.kind === 'picture'
    ? `Google needs at least ₹${min} a day for each picture ad (each is its own campaign). With ${n} ads, set the total to at least ₹${need} a day (it is ₹${t.daily_budget}, so ₹${campaignBudget(t, n)} each). Nothing was made or spent.`
    : `Google needs at least ₹${min} a day for this campaign. Set the total to at least ₹${need} a day (it is ₹${t.daily_budget}). Nothing was made or spent.`;
}

/** The smallest daily budgets Google has asked for, per kind of test (learned from its refusals). */
export function googleMinDaily(db: Db): Record<GoogleTestKind, number | null> {
  const n = (k: string) => Number(getSetting(db, `google_min_daily_${k}`)) || null;
  return { search: n('search'), picture: n('picture') };
}

export function googleTestSuggestions(db: Db): GoogleTestSuggestions {
  const i = googleInsights(db);
  const good = i.search_terms.filter((t) => t.action === 'add' || t.action === 'keep');
  const keywords = clean([...good.map((t) => t.term), ...i.keywords.filter((k) => k.conversions > 0).map((k) => k.text)]).slice(0, 15);
  let states: GooglePlace[] = [];
  const who = audienceProfile(db).suggestion;
  try {
    const kept = JSON.parse(getSetting(db, 'google_states') || '[]') as GooglePlace[];
    const want = who?.states ?? [];
    states = kept.filter((g) => want.some((w) => w.toLowerCase() === g.name.toLowerCase()));
  } catch {
    states = [];
  }
  return {
    keywords: keywords.length ? keywords : ['beef jerky', 'buy jerky online', 'meat snacks', 'kerala beef fry snack', 'high protein snacks'],
    locations: states.length ? states : [GOOGLE_INDIA],
    // Ages and gender only from real buying signals (Who buys says when they're only clicks).
    audience: who && who.confidence !== 'thin' ? { age_min: who.age_min, age_max: who.age_max, gender: who.gender, reasons: who.reasons } : null,
    phrases: good.slice(0, 10).map((t) => t.term),
    min_daily: googleMinDaily(db),
  };
}

// ---------- creating in Google ----------

/** Google renamed some fields between versions: on "Unknown name", fix the operation and try again. */
/**
 * Settings Google may refuse for an account or campaign type that the test can do without.
 * Path inside the create (snake case, as Google names it) → path in our op (camel case).
 */
const OPTIONAL: Record<string, string[]> = {
  'target_spend.cpc_bid_ceiling_micros': ['targetSpend', 'cpcBidCeilingMicros'],
  demand_gen_campaign_settings: ['demandGenCampaignSettings'],
  final_url_suffix: ['finalUrlSuffix'],
  ad_rotation_mode: ['adRotationMode'],
  explicitly_shared: ['explicitlyShared'],
  delivery_method: ['deliveryMethod'],
  geo_target_type_setting: ['geoTargetTypeSetting'],
};
const OPTIONAL_WORDS: Record<string, string> = {
  'target_spend.cpc_bid_ceiling_micros': 'the click cap',
  demand_gen_campaign_settings: 'the upgraded targeting setting',
  final_url_suffix: 'the tracking suffix on the link',
  ad_rotation_mode: 'even rotation of the ads',
  explicitly_shared: 'the budget sharing setting',
  delivery_method: 'the budget pacing setting',
  geo_target_type_setting: 'the "only people in these places" setting',
};

/**
 * When Google refuses only optional settings, takes them out of every op of that kind and says which.
 * Returns null when something it can't do without was refused too.
 */
export function dropRefused(ops: Row[], fields: string[], codes: string[] = []): string[] | null {
  const real = fields.filter((_, i) => !/NOT_FOUND/.test(codes[i] ?? ''));
  if (!real.length) return null;
  const drops: { kind: string; key: string }[] = [];
  const whole = new Set<string>();
  for (const f of real) {
    const m = /mutate_operations\[(\d+)\]\.(\w+)\.(?:create|update)\.([\w.]+)/.exec(f);
    const op = m ? ops[Number(m[1])] : undefined;
    if (!m || !op) return null;
    // Age and gender groups the ad group can't take: the ads show to everyone instead.
    const crit = /^(age_range|gender|income_range)\b/.exec(m[3]);
    if (m[2] === 'ad_group_criterion_operation' && crit) {
      whole.add(crit[1] === 'gender' ? 'gender' : crit[1] === 'income_range' ? 'incomeRange' : 'ageRange');
      continue;
    }
    const key = Object.keys(OPTIONAL).find((k) => m[3] === k || m[3].startsWith(`${k}.`));
    if (!key) return null;
    drops.push({ kind: Object.keys(op)[0], key });
  }
  const done = new Set<string>();
  for (let i = ops.length - 1; i >= 0; i--) {
    const c = obj(obj(ops[i].adGroupCriterionOperation).create);
    const hit = [...whole].find((k) => k in c);
    if (hit) (ops.splice(i, 1), done.add(hit === 'gender' ? 'the gender setting (shown to all)' : hit === 'incomeRange' ? 'the income groups (shown to all incomes)' : 'the age groups (shown to all ages)'));
  }
  for (const { kind, key } of drops) {
    const path = OPTIONAL[key];
    for (const op of ops) {
      const c = obj(obj(op[kind]).create);
      let at: Row = c;
      for (const p of path.slice(0, -1)) at = obj(at[p]);
      if (path[path.length - 1] in at) (delete at[path[path.length - 1]], done.add(OPTIONAL_WORDS[key]));
    }
  }
  return done.size ? [...done] : null;
}

function unknownField(err: unknown): string | null {
  const m = /Unknown name \\?"(\w+)\\?"/.exec(err instanceof Error ? err.message : String(err));
  return m ? m[1] : null;
}

/** Who sees it, on one ad group: leave out the age groups outside the range and the other gender. */
const audienceOps = (t: GoogleTest, adGroup: string) => [
  ...excludedAges(t.age_min, t.age_max).map((type) => ({ adGroupCriterionOperation: { create: { adGroup, negative: true, ageRange: { type } } } })),
  ...(t.gender === 'men' || t.gender === 'women' ? [{ adGroupCriterionOperation: { create: { adGroup, negative: true, gender: { type: t.gender === 'men' ? 'FEMALE' : 'MALE' } } } }] : []),
  ...(t.skip_incomes ?? []).map((type) => ({ adGroupCriterionOperation: { create: { adGroup, negative: true, incomeRange: { type } } } })),
];

/** Picture test: per ad a budget, a Demand Gen campaign (paused), its places and English, an ad group, the audience and the ad. */
export function pictureOperations(cfg: Pick<GoogleAdsConfig, 'customerId'>, t: GoogleTest, endDate: string): Row[] {
  const c = `customers/${cfg.customerId}`;
  return t.ads.flatMap((a, i) => {
    const budget = `${c}/campaignBudgets/-${i * 10 + 1}`;
    const campaign = `${c}/campaigns/-${i * 10 + 2}`;
    const adGroup = `${c}/adGroups/-${i * 10 + 3}`;
    return [
      { campaignBudgetOperation: { create: { resourceName: budget, name: `${t.name} – CRM test ${t.id} – ${a.label} budget`, amountMicros: micros(campaignBudget(t, t.ads.length)), deliveryMethod: 'STANDARD', explicitlyShared: false } } },
      {
        campaignOperation: {
          create: {
            resourceName: campaign,
            name: `${t.name} – CRM test ${t.id} – ${a.label}`,
            status: 'PAUSED',
            advertisingChannelType: 'DEMAND_GEN',
            // Places and language on the ad groups need this, set when the campaign is made (it can't be changed later).
            demandGenCampaignSettings: { upgradedTargeting: true },
            campaignBudget: budget,
            // Maximize clicks. Demand Gen takes no click cap: Google sets each click's price within the budget.
            targetSpend: {},
            finalUrlSuffix: GOOGLE_URL_SUFFIX,
            endDateTime: `${endDate} 23:59:59`,
            containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
          },
        },
      },
      { adGroupOperation: { create: { resourceName: adGroup, campaign, name: `${a.label}`, status: 'ENABLED' } } },
      // Demand Gen takes places and language on the ad group: on the campaign Google refuses them ("not allowed for the given context").
      ...t.locations.map((p) => ({ adGroupCriterionOperation: { create: { adGroup, location: { geoTargetConstant: `geoTargetConstants/${p.id}` } } } })),
      { adGroupCriterionOperation: { create: { adGroup, language: { languageConstant: 'languageConstants/1000' } } } },
      // No age or gender groups: with upgraded targeting Google refuses them on the ad group ("audience grouped").
      // Google finds the buyers itself from the places, the pictures and who clicks.
      {
        adGroupAdOperation: {
          create: {
            adGroup,
            status: 'ENABLED',
            ad: {
              name: a.label,
              finalUrls: [a.link ?? t.link],
              demandGenMultiAssetAd: {
                marketingImages: [{ asset: a.image_landscape }],
                squareMarketingImages: [{ asset: a.image_square }],
                logoImages: [{ asset: t.logo_asset }],
                headlines: a.headlines.map((text) => ({ text })),
                descriptions: a.descriptions.map((text) => ({ text })),
                businessName: t.business_name || 'Kochin Jerky Company',
              },
            },
          },
        },
      },
    ];
  });
}

export function testOperations(cfg: Pick<GoogleAdsConfig, 'customerId'>, t: GoogleTest, endDate: string): Row[] {
  if (t.kind === 'picture') return pictureOperations(cfg, t, endDate);
  const c = `customers/${cfg.customerId}`;
  const budget = `${c}/campaignBudgets/-1`;
  const campaign = `${c}/campaigns/-2`;
  const adGroup = `${c}/adGroups/-3`;
  const sales = t.bidding === 'sales';
  const ops: Record<string, unknown>[] = [
    { campaignBudgetOperation: { create: { resourceName: budget, name: `${t.name} – CRM test ${t.id} budget`, amountMicros: micros(t.daily_budget), deliveryMethod: 'STANDARD', explicitlyShared: false } } },
    {
      campaignOperation: {
        create: {
          resourceName: campaign,
          name: `${t.name} – CRM test ${t.id}`,
          status: 'PAUSED',
          advertisingChannelType: 'SEARCH',
          campaignBudget: budget,
          // Sales: Google bids up for people likely to order and down for the rest. Clicks: one fixed price.
          ...(sales ? { maximizeConversions: t.target_cpa ? { targetCpaMicros: micros(t.target_cpa) } : {} } : { manualCpc: { enhancedCpcEnabled: false } }),
          // Without this Google also shows the ads to people elsewhere who are only interested in these places.
          geoTargetTypeSetting: { positiveGeoTargetType: 'PRESENCE' },
          networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
          finalUrlSuffix: GOOGLE_URL_SUFFIX,
          endDateTime: `${endDate} 23:59:59`,
          containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
        },
      },
    },
    ...t.locations.map((p) => ({ campaignCriterionOperation: { create: { campaign, location: { geoTargetConstant: `geoTargetConstants/${p.id}` } } } })),
    { campaignCriterionOperation: { create: { campaign, language: { languageConstant: 'languageConstants/1000' } } } }, // English
    ...(t.negatives ?? []).map((text) => ({ campaignCriterionOperation: { create: { campaign, negative: true, keyword: { text, matchType: 'PHRASE' } } } })),
    {
      adGroupOperation: {
        create: {
          resourceName: adGroup, campaign, name: `${t.name} – all ads`, status: 'ENABLED', type: 'SEARCH_STANDARD',
          // Sales bidding sets each click's price and shows the better ad more.
          ...(sales ? {} : { cpcBidMicros: micros(t.max_cpc), adRotationMode: 'ROTATE_FOREVER' }),
        },
      },
    },
    ...t.keywords.map((text) => ({ adGroupCriterionOperation: { create: { adGroup, status: 'ENABLED', keyword: { text, matchType: 'PHRASE' } } } })),
    // Who sees it (like Meta's audience).
    ...audienceOps(t, adGroup),
    ...t.ads.map((a) => ({
      adGroupAdOperation: {
        create: {
          adGroup,
          status: 'ENABLED',
          ad: {
            name: a.label,
            finalUrls: [a.link ?? t.link],
            responsiveSearchAd: {
              headlines: a.headlines.map((text) => ({ text })),
              descriptions: a.descriptions.map((text) => ({ text })),
              ...(a.path1 ? { path1: a.path1 } : {}),
              ...(a.path2 ? { path2: a.path2 } : {}),
            },
          },
        },
      },
    })),
  ];
  return ops;
}

export async function createInGoogle(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, id: number, now = new Date()) {
  const t = draft(db, id);
  checkGoogleTest(t, t.ads.length);
  if (t.ads.length < L.minAds) throw new HttpError(400, `Add at least ${L.minAds} ads to compare.`);
  for (const a of t.ads) checkGoogleAd(a, t.kind);
  if (t.kind === 'picture' && !t.logo_asset) throw new HttpError(400, 'Upload your logo in the settings: Google shows it with every picture ad.');
  // Bidding for orders without purchase tracking spends the whole budget blind.
  if (t.bidding === 'sales' && purchaseTracking(db) !== 'ready')
    throw new HttpError(400, 'Google can only bid for orders once it is told about purchases. Finish "Tell Google when someone buys" on Ads → Google → Start here, or switch this ad to a fixed price per click.');
  const min = googleMinDaily(db)[t.kind ?? 'search'];
  if (min && campaignBudget(t, t.ads.length) < min) {
    const need = totalForMinimum(t.kind, min, t.ads.length);
    throw new HttpError(400, minimumMessage(t, min), { min_daily: min, min_total: need });
  }
  const start = t.start_date > indiaToday(now) ? t.start_date : indiaToday(now);
  const endDate = shift(start, t.days - 1);
  const ops = testOperations(cfg, t, endDate);
  const camps = ops.filter((o) => o.campaignOperation).map((o) => obj(obj(o.campaignOperation).create));
  const groups = ops.filter((o) => o.adGroupOperation).map((o) => obj(obj(o.adGroupOperation).create));
  const camp = camps[0];
  const group = groups[0];

  let results: Row[] | null = null;
  const leftOut: string[] = [];
  for (let attempt = 0; attempt < 6 && !results; attempt++) {
    try {
      results = await mutate(ops);
    } catch (err) {
      const field = unknownField(err);
      if (field === 'endDateTime') {
        for (const x of camps) (delete x.endDateTime, (x.endDate = endDate));
        continue;
      }
      if (field && field in camp) {
        for (const x of camps) delete x[field];
        continue;
      }
      if (field && field in group) {
        for (const x of groups) delete x[field];
        continue;
      }
      const info = err instanceof GoogleAdsError ? err.info : null;
      // Google refused only settings the test can do without: leave them out and try again.
      const dropped = info && !info.minDaily ? dropRefused(ops, info.parts.map((x) => x.field), info.parts.map((x) => x.code)) : null;
      if (dropped) {
        leftOut.push(...dropped);
        continue;
      }
      // Remember Google's minimum, so the form and the next try use it.
      if (info?.minDaily) setSetting(db, `google_min_daily_${t.kind ?? 'search'}`, String(info.minDaily));
      const refused = info ? whichParts(ops, info.parts.map((x) => x.field), info.parts.map((x) => x.code)) : '';
      const msg = info?.minDaily ? minimumMessage(t, info.minDaily) : `${err instanceof Error ? err.message : String(err)}${refused ? ` (refused: ${refused})` : ''}`;
      db.prepare('UPDATE google_tests SET error = ? WHERE id = ?').run(msg.slice(0, 500), id);
      log(db, { test_id: id, by: 'owner', action: 'create', object_id: null, detail: `Create "${t.name}" in Google: ${msg}`, ok: false });
      throw new HttpError(err instanceof GoogleAdsError ? 502 : 500, msg, { test: t.name, kind: t.kind ?? 'search', daily_budget: t.daily_budget, min_daily: info?.minDaily ?? null, min_total: info?.minDaily ? totalForMinimum(t.kind, info.minDaily, t.ads.length) : null, google: info?.parts ?? [] });
    }
  }
  if (!results) throw new HttpError(502, 'Google kept refusing the campaign settings.');

  const campaignIds = results.map((r) => obj(r.campaignResult).resourceName).filter(Boolean).map(lastId);
  const adGroupIds = results.map((r) => obj(r.adGroupResult).resourceName).filter(Boolean).map(lastId);
  const adIds = results.map((r) => obj(r.adGroupAdResult).resourceName).filter(Boolean).map(lastId);
  const campaignId = campaignIds[0];
  const adGroupId = adGroupIds[0];
  const picture = t.kind === 'picture';
  transaction(db, () => {
    db.prepare("UPDATE google_tests SET status = 'created', campaign_id = ?, ad_group_id = ?, error = NULL, settings = ? WHERE id = ?").run(
      campaignId,
      picture ? null : adGroupId,
      JSON.stringify({ ...cleanTest(t), end_date: endDate }),
      id,
    );
    t.ads.forEach((a, i) =>
      db
        .prepare('UPDATE google_test_ads SET ad_id = ?, campaign_id = ?, ad_group_id = ? WHERE id = ?')
        .run(adIds[i] ?? null, picture ? (campaignIds[i] ?? null) : campaignId, picture ? (adGroupIds[i] ?? null) : adGroupId, a.id),
    );
  });
  // A code can only count for one campaign: picture tests have one per ad, so it isn't tied to any.
  if (t.coupon_code && !picture) setCampaignCoupon(db, campaignId, t.coupon_code, 'google');
  log(db, {
    test_id: id,
    by: 'owner',
    action: 'create',
    object_id: campaignId,
    detail: picture
      ? `Created "${t.name}" in Google, paused: ${t.ads.length} picture ads, ₹${t.daily_budget} a day in total (₹${campaignBudget(t, t.ads.length)} each, its own campaign), Google sets each click's price, until ${endDate}${leftOut.length ? `. Google didn't take ${leftOut.join(', ')}, so it was left out` : ''}`
      : `Created "${t.name}" in Google, paused: ${t.ads.length} ads, ${t.keywords.length} keywords, ₹${t.daily_budget} a day, ${t.bidding === 'sales' ? 'bidding for orders' : `up to ₹${t.max_cpc} a click`}, until ${endDate}${leftOut.length ? `. Google didn't take ${leftOut.join(', ')}, so it was left out` : ''}`,
    ok: true,
  });
  return getGoogleTest(db, id)!;
}

// ---------- starting, stopping, pausing ----------

async function setStatus(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, testId: number, what: { campaigns: string[] } | { adGroup: string; ad: string }, status: 'ENABLED' | 'PAUSED', by: AdAction['by'], action: string, detail: string) {
  const c = `customers/${cfg.customerId}`;
  const ops =
    'campaigns' in what
      ? what.campaigns.map((id) => ({ campaignOperation: { update: { resourceName: `${c}/campaigns/${id}`, status }, updateMask: 'status' } }))
      : [{ adGroupAdOperation: { update: { resourceName: `${c}/adGroupAds/${what.adGroup}~${what.ad}`, status }, updateMask: 'status' } }];
  const objectId = 'campaigns' in what ? what.campaigns.join(',') : what.ad;
  try {
    await mutate(ops);
    log(db, { test_id: testId, by, action, object_id: objectId, detail, ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(db, { test_id: testId, by, action, object_id: objectId, detail: `${detail}: ${msg}`, ok: false });
    throw new HttpError(502, `Google refused: ${msg}`, err instanceof GoogleAdsError ? { google: err.info.parts } : undefined);
  }
}

export async function startGoogleTest(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, id: number, now = new Date()) {
  const t = getGoogleTest(db, id);
  if (!t?.campaign_id || (t.status !== 'created' && t.status !== 'stopped')) throw new HttpError(409, 'Create the test in Google first.');
  if (t.end_date && t.end_date < indiaToday(now)) throw new HttpError(409, "This test's end date has passed. Make a new test.");
  const live = t.ads.filter((a) => !a.paused_reason).length;
  if (!live) throw new HttpError(409, 'Every ad is paused. Resume at least one first.');
  // Picture ads paused one by one stay paused when the test starts again.
  const camps = t.kind === 'picture' ? t.ads.filter((a) => !a.paused_reason && a.campaign_id).map((a) => a.campaign_id!) : [t.campaign_id];
  const spend = t.kind === 'picture' ? `${live} picture ads at ₹${campaignBudget(t, t.ads.length)} a day each` : `${live} ads sharing ₹${t.daily_budget} a day`;
  await setStatus(db, cfg, mutate, id, { campaigns: camps }, 'ENABLED', 'owner', 'start', `Started "${t.name}": ${spend}`);
  db.prepare("UPDATE google_tests SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?").run(iso(), id);
  return getGoogleTest(db, id)!;
}

/**
 * Changes the daily budget and click limit of a test that is already in Google (running or not):
 * its campaign budgets, and the ad group bid (search) or each campaign's click cap (pictures).
 */
export async function changeGoogleBudget(
  db: Db,
  cfg: Pick<GoogleAdsConfig, 'customerId'>,
  search: GoogleSearch,
  mutate: GoogleMutate,
  id: number,
  change: { daily_budget: number; max_cpc: number },
) {
  const t = getGoogleTest(db, id);
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status === 'draft') throw new HttpError(409, 'This test is still a draft: change it in its settings.');
  if (t.status === 'finished') throw new HttpError(409, 'This test has finished.');
  const next = { ...t, ...change };
  checkGoogleTest(next, t.ads.length);
  const camps = campaignsOf(t);
  if (!camps.length) throw new HttpError(409, 'Google has no campaign for this test yet.');
  const min = googleMinDaily(db)[t.kind ?? 'search'];
  if (min && campaignBudget(next, camps.length) < min) throw new HttpError(400, minimumMessage(next, min), { min_daily: min, min_total: totalForMinimum(t.kind, min, camps.length) });
  const c = `customers/${cfg.customerId}`;
  const rows = await search(`SELECT campaign.id, campaign.campaign_budget FROM campaign WHERE campaign.id IN (${camps.join(', ')})`);
  const budgets = [...new Set(rows.map((r) => String(obj(r.campaign).campaignBudget ?? '')).filter(Boolean))];
  if (!budgets.length) throw new HttpError(502, "Google didn't say which budget the test uses. Sync Google and try again.");
  const ops: Row[] = [];
  if (change.daily_budget !== t.daily_budget)
    for (const b of budgets) ops.push({ campaignBudgetOperation: { update: { resourceName: b, amountMicros: micros(campaignBudget(next, camps.length)) }, updateMask: 'amount_micros' } });
  // Picture ads have no click cap in Google (Demand Gen sets the price), so only search ads send one.
  if (change.max_cpc !== t.max_cpc && t.kind !== 'picture' && t.bidding !== 'sales' && t.ad_group_id)
    ops.push({ adGroupOperation: { update: { resourceName: `${c}/adGroups/${t.ad_group_id}`, cpcBidMicros: micros(change.max_cpc) }, updateMask: 'cpc_bid_micros' } });
  if (!ops.length) {
    if (change.max_cpc === t.max_cpc) return t;
    const settings = JSON.parse((db.prepare('SELECT settings FROM google_tests WHERE id = ?').get(id) as { settings: string }).settings) as Row;
    db.prepare('UPDATE google_tests SET settings = ? WHERE id = ?').run(JSON.stringify({ ...settings, ...change }), id);
    return getGoogleTest(db, id)!;
  }
  const detail = `Total ₹${t.daily_budget} → ₹${change.daily_budget} a day${t.kind === 'picture' ? ` (₹${campaignBudget(next, camps.length)} for each ad)` : t.bidding === 'sales' ? '' : `, most a click ₹${t.max_cpc} → ₹${change.max_cpc}`}`;
  try {
    await mutate(ops);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const info = err instanceof GoogleAdsError ? err.info : null;
    if (info?.minDaily) setSetting(db, `google_min_daily_${t.kind ?? 'search'}`, String(info.minDaily));
    log(db, { test_id: id, by: 'owner', action: 'budget', object_id: camps.join(','), detail: `${detail}: ${msg}`, ok: false });
    throw new HttpError(502, `Google refused: ${msg}`, info ? { min_daily: info.minDaily, google: info.parts } : undefined);
  }
  const settings = JSON.parse((db.prepare('SELECT settings FROM google_tests WHERE id = ?').get(id) as { settings: string }).settings) as Row;
  db.prepare('UPDATE google_tests SET settings = ? WHERE id = ?').run(JSON.stringify({ ...settings, ...change }), id);
  log(db, { test_id: id, by: 'owner', action: 'budget', object_id: camps.join(','), detail, ok: true });
  return getGoogleTest(db, id)!;
}

export async function stopGoogleTest(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, id: number) {
  const t = getGoogleTest(db, id);
  if (!t?.campaign_id || t.status !== 'running') throw new HttpError(409, 'This test is not running.');
  await setStatus(db, cfg, mutate, id, { campaigns: campaignsOf(t) }, 'PAUSED', 'owner', 'stop', `Stopped "${t.name}"`);
  db.prepare("UPDATE google_tests SET status = 'stopped' WHERE id = ?").run(id);
  return getGoogleTest(db, id)!;
}

export async function pauseGoogleAd(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, testId: number, adRowId: number, pause: boolean) {
  const t = getGoogleTest(db, testId);
  const a = t?.ads.find((x) => x.id === adRowId);
  if (!t || !a?.ad_id || !a.ad_group_id) throw new HttpError(404, 'No such ad in Google');
  if (pause && t.ads.filter((x) => x.ad_id && !x.paused_reason && x.id !== a.id).length === 0) throw new HttpError(409, 'This is the last ad running. Stop the test instead.');
  // A picture ad has its own campaign: pausing it stops its budget too. Resuming only restarts a running test.
  const what = t.kind === 'picture' ? { campaigns: [a.campaign_id!] } : { adGroup: a.ad_group_id, ad: a.ad_id };
  if (t.kind === 'picture' && !pause && t.status !== 'running') {
    db.prepare('UPDATE google_test_ads SET paused_reason = NULL WHERE id = ?').run(adRowId);
    return getGoogleTest(db, testId)!;
  }
  await setStatus(db, cfg, mutate, testId, what, pause ? 'PAUSED' : 'ENABLED', 'owner', pause ? 'pause' : 'resume', `${pause ? 'Paused' : 'Resumed'} "${a.label}"`);
  db.prepare('UPDATE google_test_ads SET paused_reason = ? WHERE id = ?').run(pause ? 'Paused by you' : null, adRowId);
  return getGoogleTest(db, testId)!;
}

export function setGoogleAutopilot(db: Db, id: number, on: boolean) {
  if (!getGoogleTest(db, id)) throw new HttpError(404, 'No such test');
  db.prepare('UPDATE google_tests SET autopilot = ? WHERE id = ?').run(on ? 1 : 0, id);
  log(db, { test_id: id, by: 'owner', action: on ? 'autopilot_on' : 'autopilot_off', object_id: null, detail: on ? 'Test mode on: the app may pause losing ads' : 'Test mode off', ok: true });
  return getGoogleTest(db, id)!;
}

// ---------- results and test mode ----------

/** Each test ad's results since its test started, and Google's review of it. */
export async function syncGoogleTests(db: Db, search: GoogleSearch, now = new Date()) {
  const today = indiaToday(now);
  let n = 0;
  for (const t of listGoogleTests(db).filter((x) => x.campaign_id && /^\d+$/.test(x.campaign_id))) {
    const ids = campaignsOf(t).filter((x) => /^\d+$/.test(x));
    if (!ids.length) continue;
    const where = `campaign.id IN (${ids.join(', ')})`;
    if (t.status === 'finished' && t.end_date && shift(t.end_date, 14) < today) continue; // late conversions settle within two weeks
    const since = t.started_at ? indiaToday(new Date(t.started_at)) : t.start_date;
    const until = t.end_date && t.end_date < today ? t.end_date : today;
    const rows =
      since > until
        ? []
        : await search(
            `SELECT ad_group_ad.ad.id, ad_group_ad.policy_summary.approval_status, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions FROM ad_group_ad WHERE ${where} AND segments.date BETWEEN '${since}' AND '${until}'`,
          );
    const review = await search(`SELECT ad_group_ad.ad.id, ad_group_ad.policy_summary.approval_status FROM ad_group_ad WHERE ${where}`);
    const by = new Map<string, { spend: number; impressions: number; clicks: number; conversions: number }>();
    for (const r of rows) {
      const id = String(obj(obj(r.adGroupAd).ad).id ?? '');
      const m = obj(r.metrics);
      const x = by.get(id) ?? { spend: 0, impressions: 0, clicks: 0, conversions: 0 };
      x.spend += (Number(m.costMicros) || 0) / 1_000_000;
      x.impressions += Number(m.impressions) || 0;
      x.clicks += Number(m.clicks) || 0;
      x.conversions += Number(m.conversions) || 0;
      by.set(id, x);
    }
    const approval = new Map(review.map((r) => [String(obj(obj(r.adGroupAd).ad).id ?? ''), String(obj(obj(r.adGroupAd).policySummary).approvalStatus ?? '') || null]));
    transaction(db, () => {
      for (const a of t.ads) {
        if (!a.ad_id) continue;
        const x = by.get(a.ad_id) ?? { spend: 0, impressions: 0, clicks: 0, conversions: 0 };
        db.prepare('UPDATE google_test_ads SET spend = ?, impressions = ?, clicks = ?, conversions = ?, approval = ? WHERE id = ?').run(
          x.spend,
          x.impressions,
          x.clicks,
          x.conversions,
          approval.get(a.ad_id) ?? a.approval,
          a.id,
        );
        n++;
      }
    });
  }
  return n;
}

export const GOOGLE_AUTOPILOT_GRACE_DAYS = 3;

/**
 * After each sync: pauses tests past their end date (always: that only stops spending), and in tests
 * with test mode on, pauses ads judged Drop after the first 3 days, never the last one running.
 */
export async function runGoogleAutopilot(db: Db, cfg: Pick<GoogleAdsConfig, 'customerId'>, mutate: GoogleMutate, now = new Date()) {
  const today = indiaToday(now);
  const paused: string[] = [];
  for (const t of listGoogleTests(db).filter((x) => x.status === 'running')) {
    if (t.end_date && t.end_date < today) {
      try {
        await setStatus(db, cfg, mutate, t.id, { campaigns: campaignsOf(t) }, 'PAUSED', 'autopilot', 'finish', `"${t.name}" reached its end date: paused`);
        db.prepare("UPDATE google_tests SET status = 'finished' WHERE id = ?").run(t.id);
      } catch {
        // Logged; try again after the next sync.
      }
      continue;
    }
    if (!t.autopilot || !t.started_at) continue;
    if (shift(indiaToday(new Date(t.started_at)), GOOGLE_AUTOPILOT_GRACE_DAYS) > today) continue;
    let running = t.ads.filter((a) => a.ad_id && !a.paused_reason);
    for (const a of running) {
      if (a.verdict?.verdict !== 'drop' || running.length <= 1) continue;
      try {
        const what = t.kind === 'picture' ? { campaigns: [a.campaign_id!] } : { adGroup: a.ad_group_id!, ad: a.ad_id! };
        await setStatus(db, cfg, mutate, t.id, what, 'PAUSED', 'autopilot', 'pause', `Paused "${a.label}": ${a.verdict.reason}`);
        db.prepare('UPDATE google_test_ads SET paused_reason = ? WHERE id = ?').run(`Paused by test mode: ${a.verdict.reason}`, a.id);
        paused.push(a.label);
        running = running.filter((x) => x.id !== a.id);
      } catch {
        // Logged; try again after the next sync.
      }
    }
  }
  return paused;
}

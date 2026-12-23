// Creative tests in Meta, built from the CRM (see shared/ad-tests.ts).
//
// "Create in Meta" makes a Sales campaign (paused), one ad set per creative with the same audience
// and budget, and one ad in each, with our URL tags so store orders trace back. Nothing spends
// until the owner presses Start. Test mode (autopilot), when switched on for a test, may pause a
// creative's ad set that loses money after its first 3 days; it never raises a budget, never starts
// anything and always leaves one creative running. Every change is logged in ad_actions.
import type { Db } from './db.ts';
import { transaction } from './db.ts';
import type { MetaAdsConfig, MetaGet, MetaPost } from './meta-ads.ts';
import { judge, orderEconomics, setCampaignCoupon } from './marketing.ts';
import { HttpError } from './http.ts';
import { META_URL_TAGS } from '../shared/marketing.ts';
import {
  MAX_DAILY_TOTAL,
  MIN_DAILY_PER_CREATIVE,
  type AdAction,
  type AdTest,
  type AdTestInput,
  type AdTestStatus,
  type AdVariant,
  type AdVariantInput,
  type AdVariantWords,
  type MetaAssets,
} from '../shared/ad-tests.ts';

const iso = () => new Date().toISOString();
const SOLD = "o.payment_status IN ('paid', 'cod', 'credit') AND o.stage != 'cancelled'";
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const indiaToday = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);

// ---------- reading ----------

interface TestRow {
  id: number;
  name: string;
  settings: string;
  status: AdTestStatus;
  campaign_id: string | null;
  autopilot: number;
  error: string | null;
  created_at: string;
  started_at: string | null;
}
interface VariantRow {
  id: number;
  creative: string;
  adset_id: string | null;
  creative_id: string | null;
  ad_id: string | null;
  paused_reason: string | null;
}

export function getTest(db: Db, id: number, today = indiaToday()): AdTest | null {
  const t = db.prepare('SELECT * FROM ad_tests WHERE id = ?').get(id) as TestRow | undefined;
  if (!t) return null;
  const settings = JSON.parse(t.settings) as AdTestInput;
  const e = orderEconomics(db, today);
  const since = t.started_at ? indiaToday(new Date(t.started_at)) : settings.start_date;
  const spendQ = db.prepare(
    "SELECT COALESCE(SUM(spend), 0) spend, COALESCE(SUM(link_clicks), 0) clicks, COALESCE(SUM(add_to_cart), 0) atc FROM ad_daily WHERE platform = 'meta' AND ad_id = ? AND date >= ?",
  );
  const ordersQ = db.prepare(
    `SELECT COUNT(*) n, COALESCE(SUM(o.total), 0) revenue FROM orders o
     WHERE o.attr_channel = 'meta_ads' AND ${SOLD} AND (o.attr_content = ? OR (o.attr_content IS NULL AND o.attr_term = ?)) AND date(o.placed_at, '+330 minutes') >= ?`,
  );
  const variants = (db.prepare('SELECT * FROM ad_test_variants WHERE test_id = ? ORDER BY id').all(id) as unknown as VariantRow[]).map((v): AdVariant => {
    const c = JSON.parse(v.creative) as AdVariantInput;
    const s = v.ad_id ? (spendQ.get(v.ad_id, since) as { spend: number; clicks: number; atc: number }) : { spend: 0, clicks: 0, atc: 0 };
    const o = v.ad_id ? (ordersQ.get(v.ad_id, v.adset_id ?? '', since) as { n: number; revenue: number }) : { n: 0, revenue: 0 };
    const row = { spend: s.spend, store_orders: o.n, add_to_cart: s.atc, tracked: true, coupon_code: null };
    return {
      ...c,
      id: v.id,
      adset_id: v.adset_id,
      ad_id: v.ad_id,
      creative_id: v.creative_id,
      paused_reason: v.paused_reason,
      spend: s.spend,
      link_clicks: s.clicks,
      add_to_cart: s.atc,
      store_orders: o.n,
      store_revenue: o.revenue,
      verdict: v.ad_id ? judge(row, e) : null,
    };
  });
  return {
    ...settings,
    id: t.id,
    name: t.name,
    status: t.status,
    campaign_id: t.campaign_id,
    end_date: (settings as AdTestInput & { end_date?: string }).end_date ?? null,
    autopilot: !!t.autopilot,
    created_at: t.created_at,
    started_at: t.started_at,
    error: t.error,
    variants,
  };
}

export function listTests(db: Db): AdTest[] {
  return (db.prepare('SELECT id FROM ad_tests ORDER BY id DESC').all() as { id: number }[]).map((r) => getTest(db, r.id)!);
}

export function listActions(db: Db, testId?: number): AdAction[] {
  const rows = (
    testId == null ? db.prepare('SELECT * FROM ad_actions ORDER BY id DESC LIMIT 100').all() : db.prepare("SELECT * FROM ad_actions WHERE platform = 'meta' AND test_id = ? ORDER BY id DESC").all(testId)
  ) as unknown as (Omit<AdAction, 'ok'> & { ok: number })[];
  return rows.map((r) => ({ ...r, ok: !!r.ok }));
}

function log(db: Db, a: Omit<AdAction, 'id' | 'at'>) {
  db.prepare('INSERT INTO ad_actions (test_id, at, by, action, object_id, detail, ok) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a.test_id, iso(), a.by, a.action, a.object_id, a.detail.slice(0, 500), a.ok ? 1 : 0);
}

// ---------- drafts ----------

export function checkTest(s: AdTestInput, variants: number) {
  if (s.daily_budget < MIN_DAILY_PER_CREATIVE) throw new HttpError(400, `Give each creative at least ₹${MIN_DAILY_PER_CREATIVE} a day, or Meta can't learn from it.`);
  if (s.daily_budget * Math.max(1, variants) > MAX_DAILY_TOTAL)
    throw new HttpError(400, `That's ₹${s.daily_budget * variants} a day in total; the app stops tests at ₹${MAX_DAILY_TOTAL} a day.`);
  if (s.age_min > s.age_max) throw new HttpError(400, 'The youngest age is above the oldest.');
  if (!s.locations.length) throw new HttpError(400, 'Pick at least one place to show the ads.');
}

export function createTest(db: Db, s: AdTestInput) {
  checkTest(s, 1);
  const r = db.prepare("INSERT INTO ad_tests (name, settings, status, created_at) VALUES (?, ?, 'draft', ?)").run(s.name, JSON.stringify(s), iso());
  return Number(r.lastInsertRowid);
}

const draftOnly = (t: AdTest | null) => {
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status !== 'draft') throw new HttpError(409, 'This test is already in Meta; change it in Ads Manager, or make a new test.');
  return t;
};

export function updateTest(db: Db, id: number, s: AdTestInput) {
  const t = draftOnly(getTest(db, id));
  checkTest(s, t.variants.length);
  db.prepare('UPDATE ad_tests SET name = ?, settings = ? WHERE id = ?').run(s.name, JSON.stringify(s), id);
}

export function deleteTest(db: Db, id: number) {
  draftOnly(getTest(db, id));
  db.prepare('DELETE FROM ad_tests WHERE id = ?').run(id);
}

export function addVariant(db: Db, testId: number, v: AdVariantInput) {
  const t = draftOnly(getTest(db, testId));
  if (t.variants.length >= 5) throw new HttpError(400, 'Test at most 5 creatives at once: each needs enough budget to learn.');
  checkTest(t, t.variants.length + 1);
  if (v.source === 'image' && !v.image_hash) throw new HttpError(400, 'Upload the image first.');
  if (v.source === 'page_post' && !v.post_id) throw new HttpError(400, 'Paste the Facebook post link or id.');
  if (v.source === 'content' && !v.image_hash) throw new HttpError(400, 'Pick a post from the content studio first.');
  db.prepare('INSERT INTO ad_test_variants (test_id, creative) VALUES (?, ?)').run(testId, JSON.stringify(v));
}

export function updateVariant(db: Db, testId: number, variantId: number, w: AdVariantWords) {
  draftOnly(getTest(db, testId));
  const v = db.prepare('SELECT creative FROM ad_test_variants WHERE id = ? AND test_id = ?').get(variantId, testId) as { creative: string } | undefined;
  if (!v) throw new HttpError(404, 'No such creative');
  db.prepare('UPDATE ad_test_variants SET creative = ? WHERE id = ?').run(JSON.stringify({ ...(JSON.parse(v.creative) as AdVariantInput), ...w }), variantId);
}

export function removeVariant(db: Db, testId: number, variantId: number) {
  draftOnly(getTest(db, testId));
  db.prepare('DELETE FROM ad_test_variants WHERE id = ? AND test_id = ?').run(variantId, testId);
}

// ---------- Meta: what to advertise as, where ----------

export async function metaAssets(cfg: MetaAdsConfig, get: MetaGet): Promise<MetaAssets> {
  const [pages, pixels] = await Promise.all([
    get(`${cfg.accountId}/promote_pages?fields=id,name,instagram_business_account{id,username}&limit=50`) as Promise<{
      data?: { id: string; name: string; instagram_business_account?: { id: string; username?: string } }[];
    }>,
    get(`${cfg.accountId}/adspixels?fields=id,name&limit=50`) as Promise<{ data?: { id: string; name: string }[] }>,
  ]);
  return {
    pages: (pages.data ?? []).map((p) => ({ id: p.id, name: p.name, instagram_id: p.instagram_business_account?.id ?? null, instagram_name: p.instagram_business_account?.username ?? null })),
    pixels: (pixels.data ?? []).map((p) => ({ id: p.id, name: p.name })),
  };
}

export async function searchLocations(get: MetaGet, q: string) {
  const r = (await get(`search?type=adgeolocation&location_types=${encodeURIComponent('["region","city"]')}&country_code=IN&limit=10&q=${encodeURIComponent(q)}`)) as {
    data?: { key: string; name: string; type: string; region?: string }[];
  };
  return (r.data ?? [])
    .filter((l) => l.type === 'region' || l.type === 'city')
    .map((l) => ({ key: l.key, type: l.type as 'region' | 'city', name: l.type === 'city' && l.region ? `${l.name}, ${l.region}` : l.name }));
}

/** Uploads an image to the ad account's library; returns Meta's hash for it. */
export async function uploadImage(cfg: MetaAdsConfig, post: MetaPost, bytes: Buffer) {
  const r = (await post(`${cfg.accountId}/adimages`, { bytes: bytes.toString('base64') })) as { images?: Record<string, { hash: string; url?: string }> };
  const img = Object.values(r.images ?? {})[0];
  if (!img?.hash) throw new Error("Meta didn't return the uploaded image.");
  return { hash: img.hash, url: img.url ?? null };
}

// ---------- creating in Meta ----------

/** Meta wants times with the India offset; a start of today means "in a few minutes". */
function times(s: AdTestInput, now: Date) {
  const today = indiaToday(now);
  const start = s.start_date <= today ? new Date(now.getTime() + 10 * 60_000).toISOString() : `${s.start_date}T00:00:00+0530`;
  const endDate = shift(s.start_date < today ? today : s.start_date, s.days - 1);
  return { start, end: `${endDate}T23:59:00+0530`, endDate };
}

export function targeting(s: AdTestInput) {
  const regions = s.locations.filter((l) => l.type === 'region').map((l) => ({ key: l.key }));
  const cities = s.locations.filter((l) => l.type === 'city').map((l) => ({ key: l.key, radius: l.radius_km ?? 25, distance_unit: 'kilometer' }));
  const countries = s.locations.filter((l) => l.type === 'country').map((l) => l.key);
  return {
    geo_locations: { ...(regions.length ? { regions } : {}), ...(cities.length ? { cities } : {}), ...(countries.length ? { countries } : {}), location_types: ['home', 'recent'] },
    age_min: s.age_min,
    age_max: s.age_max,
    ...(s.gender === 'men' ? { genders: [1] } : s.gender === 'women' ? { genders: [2] } : {}),
    // Keep Meta to the ages and places chosen, so the creatives are compared on the same people.
    targeting_automation: { advantage_audience: 0 },
  };
}

/**
 * Creates the campaign, ad sets, creatives and ads, all paused. Safe to run again after an error:
 * whatever already exists in Meta is kept and only the rest is made.
 */
export async function createInMeta(db: Db, cfg: MetaAdsConfig, post: MetaPost, id: number, now = new Date()) {
  const t = getTest(db, id);
  if (!t) throw new HttpError(404, 'No such test');
  if (t.status !== 'draft') throw new HttpError(409, 'Already created in Meta');
  if (t.variants.length < 2) throw new HttpError(400, 'Add at least two creatives to compare.');
  if (!t.pixel_id) throw new HttpError(400, 'This test has no pixel, so Meta could not count orders. Press Change under Settings, pick the pixel and save.');
  checkTest(t, t.variants.length);
  const { start, end, endDate } = times(t, now);
  const step = async <T>(action: string, detail: string, fn: () => Promise<T>) => {
    try {
      const r = await fn();
      log(db, { test_id: id, by: 'owner', action, object_id: (r as { id?: string })?.id ?? null, detail: `Created ${detail}`, ok: true });
      return r;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(db, { test_id: id, by: 'owner', action, object_id: null, detail: `creating ${detail}: ${msg}`, ok: false });
      db.prepare('UPDATE ad_tests SET error = ? WHERE id = ?').run(msg.slice(0, 500), id);
      throw new HttpError(502, `Meta refused ${detail}: ${msg}`);
    }
  };

  let campaignId = t.campaign_id;
  if (!campaignId) {
    const c = await step('create_campaign', `the campaign "${t.name}"`, () =>
      post(`${cfg.accountId}/campaigns`, {
        name: t.name,
        objective: 'OUTCOME_SALES',
        status: 'PAUSED',
        special_ad_categories: [],
        buying_type: 'AUCTION',
        is_adset_budget_sharing_enabled: false,
      }) as Promise<{ id: string }>,
    );
    campaignId = c.id;
    db.prepare('UPDATE ad_tests SET campaign_id = ? WHERE id = ?').run(campaignId, id);
  }

  for (const v of t.variants) {
    let { adset_id: adsetId, creative_id: creativeId } = v;
    if (!adsetId) {
      const r = await step('create_adset', `the ad set for "${v.label}"`, () =>
        post(`${cfg.accountId}/adsets`, {
          name: `${t.name} – ${v.label}`,
          campaign_id: campaignId,
          daily_budget: Math.round(t.daily_budget * 100),
          billing_event: 'IMPRESSIONS',
          optimization_goal: 'OFFSITE_CONVERSIONS',
          bid_strategy: 'LOWEST_COST_WITHOUT_CAP',
          promoted_object: { pixel_id: t.pixel_id, custom_event_type: t.optimize_for },
          targeting: targeting(t),
          start_time: start,
          end_time: end,
          status: 'ACTIVE',
        }) as Promise<{ id: string }>,
      );
      adsetId = r.id;
      db.prepare('UPDATE ad_test_variants SET adset_id = ? WHERE id = ?').run(adsetId, v.id);
    }
    if (!creativeId) {
      const link = v.link || t.link;
      const spec =
        v.source === 'page_post'
          ? { object_story_id: v.post_id }
          : {
              object_story_spec: {
                page_id: t.page_id,
                ...(t.instagram_id ? { instagram_user_id: t.instagram_id } : {}),
                link_data: {
                  link,
                  message: v.primary_text,
                  name: v.headline,
                  ...(v.description ? { description: v.description } : {}),
                  image_hash: v.image_hash,
                  call_to_action: { type: 'SHOP_NOW', value: { link } },
                },
              },
            };
      const r = await step('create_creative', `the creative "${v.label}"`, () =>
        post(`${cfg.accountId}/adcreatives`, { name: `${t.name} – ${v.label}`, ...spec, url_tags: META_URL_TAGS }) as Promise<{ id: string }>,
      );
      creativeId = r.id;
      db.prepare('UPDATE ad_test_variants SET creative_id = ? WHERE id = ?').run(creativeId, v.id);
    }
    if (!v.ad_id) {
      const r = await step('create_ad', `the ad "${v.label}"`, () =>
        post(`${cfg.accountId}/ads`, { name: `${t.name} – ${v.label}`, adset_id: adsetId, creative: { creative_id: creativeId }, status: 'ACTIVE' }) as Promise<{ id: string }>,
      );
      db.prepare('UPDATE ad_test_variants SET ad_id = ? WHERE id = ?').run(r.id, v.id);
    }
  }
  transaction(db, () => {
    const settings = { ...(JSON.parse((db.prepare('SELECT settings FROM ad_tests WHERE id = ?').get(id) as { settings: string }).settings) as AdTestInput), end_date: endDate };
    db.prepare("UPDATE ad_tests SET status = 'created', error = NULL, settings = ? WHERE id = ?").run(JSON.stringify(settings), id);
    if (t.coupon_code) setCampaignCoupon(db, campaignId!, t.coupon_code);
  });
  return getTest(db, id)!;
}

// ---------- starting, stopping, pausing ----------

async function setStatus(db: Db, post: MetaPost, testId: number, objectId: string, status: 'ACTIVE' | 'PAUSED', by: AdAction['by'], action: string, detail: string) {
  try {
    await post(objectId, { status });
    log(db, { test_id: testId, by, action, object_id: objectId, detail, ok: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(db, { test_id: testId, by, action, object_id: objectId, detail: `${detail}: ${msg}`, ok: false });
    throw new HttpError(502, `Meta refused: ${msg}`);
  }
}

export async function startTest(db: Db, post: MetaPost, id: number, now = new Date()) {
  const t = getTest(db, id);
  if (!t?.campaign_id || (t.status !== 'created' && t.status !== 'stopped')) throw new HttpError(409, 'Create the test in Meta first.');
  if (t.end_date && t.end_date < indiaToday(now)) throw new HttpError(409, "This test's end date has passed, so Meta wouldn't show it. Make a new test.");
  const live = t.variants.filter((v) => !v.paused_reason).length;
  if (!live) throw new HttpError(409, 'Every creative is paused. Resume at least one first.');
  await setStatus(db, post, id, t.campaign_id, 'ACTIVE', 'owner', 'start', `Started "${t.name}": ${live} creative${live === 1 ? '' : 's'} at ₹${t.daily_budget} a day each`);
  db.prepare("UPDATE ad_tests SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?").run(iso(), id);
  return getTest(db, id)!;
}

export async function stopTest(db: Db, post: MetaPost, id: number) {
  const t = getTest(db, id);
  if (!t?.campaign_id || t.status !== 'running') throw new HttpError(409, 'This test is not running.');
  await setStatus(db, post, id, t.campaign_id, 'PAUSED', 'owner', 'stop', `Stopped "${t.name}"`);
  db.prepare("UPDATE ad_tests SET status = 'stopped' WHERE id = ?").run(id);
  return getTest(db, id)!;
}

export async function pauseVariant(db: Db, post: MetaPost, testId: number, variantId: number, pause: boolean) {
  const t = getTest(db, testId);
  const v = t?.variants.find((x) => x.id === variantId);
  if (!t || !v?.adset_id) throw new HttpError(404, 'No such creative in Meta');
  await setStatus(db, post, testId, v.adset_id, pause ? 'PAUSED' : 'ACTIVE', 'owner', pause ? 'pause' : 'resume', `${pause ? 'Paused' : 'Resumed'} "${v.label}"`);
  db.prepare('UPDATE ad_test_variants SET paused_reason = ? WHERE id = ?').run(pause ? 'Paused by you' : null, variantId);
  return getTest(db, testId)!;
}

export function setAutopilot(db: Db, id: number, on: boolean) {
  if (!getTest(db, id)) throw new HttpError(404, 'No such test');
  db.prepare('UPDATE ad_tests SET autopilot = ? WHERE id = ?').run(on ? 1 : 0, id);
  log(db, { test_id: id, by: 'owner', action: on ? 'autopilot_on' : 'autopilot_off', object_id: null, detail: on ? 'Test mode on: the app may pause losing creatives' : 'Test mode off', ok: true });
  return getTest(db, id)!;
}

/** Days a creative runs before test mode may judge it: Meta's delivery settles in the first days. */
export const AUTOPILOT_GRACE_DAYS = 3;

/**
 * After each ads sync: finishes tests past their end date, and in tests with test mode on, pauses
 * creatives judged "Drop" (never the last one running). Returns what it paused.
 */
export async function runAutopilot(db: Db, post: MetaPost, now = new Date()) {
  const today = indiaToday(now);
  const paused: string[] = [];
  for (const t of listTests(db).filter((x) => x.status === 'running')) {
    if (t.end_date && t.end_date < today) {
      db.prepare("UPDATE ad_tests SET status = 'finished' WHERE id = ?").run(t.id);
      log(db, { test_id: t.id, by: 'autopilot', action: 'finish', object_id: t.campaign_id, detail: `"${t.name}" reached its end date`, ok: true });
      continue;
    }
    if (!t.autopilot || !t.started_at) continue;
    if (shift(indiaToday(new Date(t.started_at)), AUTOPILOT_GRACE_DAYS) > today) continue;
    let running = t.variants.filter((v) => v.adset_id && !v.paused_reason);
    for (const v of running) {
      if (v.verdict?.verdict !== 'drop' || running.length <= 1) continue;
      try {
        await setStatus(db, post, t.id, v.adset_id!, 'PAUSED', 'autopilot', 'pause', `Paused "${v.label}": ${v.verdict.reason}`);
        db.prepare('UPDATE ad_test_variants SET paused_reason = ? WHERE id = ?').run(`Paused by test mode: ${v.verdict.reason}`, v.id);
        paused.push(v.label);
        running = running.filter((x) => x.id !== v.id);
      } catch {
        // Logged; try again after the next sync.
      }
    }
  }
  return paused;
}

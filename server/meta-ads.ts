// Meta (Facebook / Instagram) ads: reads campaigns, ad sets, ads and their results per day from the
// Marketing API into ad_objects / ad_daily. Read-only for now (needs the ads_read permission).
//
// Settings (environment):
//   META_ADS_TOKEN         a System User access token from Meta Business Manager with ads_read
//   META_AD_ACCOUNT_ID     the ad account number (with or without "act_")
//   META_GRAPH_VERSION     optional, e.g. v23.0
//   META_ADS_HISTORY_DAYS  optional, how far back the first sync reads (default 730)
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import type { MetaAdsStatus } from '../shared/marketing.ts';

export interface MetaAdsConfig {
  token: string;
  accountId: string; // act_123
  base: string;
  historyDays: number;
}

export function metaAdsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { cfg: MetaAdsConfig | null; missing: string[] } {
  const token = env.META_ADS_TOKEN?.trim();
  const account = env.META_AD_ACCOUNT_ID?.trim().replace(/^act_/, '');
  const missing = [!token && 'META_ADS_TOKEN', !account && 'META_AD_ACCOUNT_ID'].filter(Boolean) as string[];
  if (missing.length) return { cfg: null, missing };
  if (!/^\d+$/.test(account!)) return { cfg: null, missing: ['META_AD_ACCOUNT_ID (numbers only)'] };
  return {
    missing: [],
    cfg: {
      token: token!,
      accountId: `act_${account}`,
      base: `https://graph.facebook.com/${env.META_GRAPH_VERSION?.trim() || 'v23.0'}`,
      historyDays: Math.min(1095, Math.max(30, Number(env.META_ADS_HISTORY_DAYS) || 730)),
    },
  };
}

// ---------- transport ----------

export class MetaAdsError extends Error {
  code: number | null;
  constructor(message: string, code: number | null) {
    super(message);
    this.code = code;
  }
}

/** GETs one Graph API URL (path + query, or a full paging URL) and returns its JSON. */
export type MetaGet = (pathOrUrl: string) => Promise<unknown>;

export function httpMetaGet(cfg: MetaAdsConfig): MetaGet {
  return async (pathOrUrl) => {
    const url = pathOrUrl.startsWith('https://') ? pathOrUrl : `${cfg.base}/${pathOrUrl}`;
    // Paging URLs from Meta carry the token; never send it to any other host.
    if (!url.startsWith('https://graph.facebook.com/')) throw new MetaAdsError('Unexpected paging address from Meta', null);
    const res = await fetch(url, { headers: { authorization: `Bearer ${cfg.token}` }, signal: AbortSignal.timeout(60_000) });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: number; error_user_msg?: string } } | null;
    if (!res.ok || body?.error) {
      const e = body?.error;
      throw new MetaAdsError(friendlyError(e?.code ?? null, e?.error_user_msg || e?.message || `Meta answered ${res.status}`), e?.code ?? null);
    }
    return body;
  };
}

/** POSTs JSON to one Graph API path and returns its JSON. */
export type MetaPost = (path: string, body: Record<string, unknown>) => Promise<unknown>;

export function httpMetaPost(cfg: MetaAdsConfig): MetaPost {
  return async (path, payload) => {
    const res = await fetch(`${cfg.base}/${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(120_000),
    });
    const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: number; error_subcode?: number; error_user_msg?: string } } | null;
    if (!res.ok || body?.error) {
      const e = body?.error;
      const msg = e?.error_user_msg || e?.message || `Meta answered ${res.status}`;
      // Customer lists need the ad account to accept Meta's Custom Audience terms once.
      if (e?.error_subcode === 1870090 || /terms/i.test(msg))
        throw new MetaAdsError(
          `Accept Meta's Custom Audience terms for this ad account first: https://business.facebook.com/ads/manage/customaudiences/tos/?act=${cfg.accountId.replace('act_', '')} (${msg})`,
          e?.code ?? null,
        );
      throw new MetaAdsError(friendlyError(e?.code ?? null, msg), e?.code ?? null);
    }
    return body;
  };
}

function friendlyError(code: number | null, message: string) {
  if (code === 190) return `Meta rejected the access token (expired or revoked). Create a new System User token. (${message})`;
  if (code === 200 || code === 10 || code === 294) return `The token can't read this ad account. Give the System User access to the ad account with the ads_read permission. (${message})`;
  if (code === 4 || code === 17 || code === 613 || code === 80004) return `Meta's rate limit was reached; the next sync will continue. (${message})`;
  return message;
}

/** Reads every page of a Graph API list. */
export const metaPages = <T>(get: MetaGet, first: string) => all<T>(get, first);

async function all<T>(get: MetaGet, first: string): Promise<T[]> {
  const out: T[] = [];
  let next: string | null = first;
  for (let pages = 0; next && pages < 200; pages++) {
    const body = (await get(next)) as { data?: T[]; paging?: { next?: string } };
    out.push(...(body.data ?? []));
    next = body.paging?.next ?? null;
  }
  return out;
}

// ---------- sync ----------

interface Action {
  action_type: string;
  value: string;
}
interface InsightRow {
  ad_id: string;
  ad_name?: string;
  adset_id?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  date_start: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  inline_link_clicks?: string;
  actions?: Action[];
  action_values?: Action[];
}

/** One figure from Meta's action list, taking the first type present so nothing is counted twice. */
export function pickAction(list: Action[] | undefined, types: string[]) {
  for (const t of types) {
    const a = list?.find((x) => x.action_type === t);
    if (a) return Number(a.value) || 0;
  }
  return 0;
}
const PURCHASE = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase', 'onsite_web_purchase'];
const ADD_TO_CART = ['omni_add_to_cart', 'add_to_cart', 'offsite_conversion.fb_pixel_add_to_cart'];
const CHECKOUT = ['omni_initiated_checkout', 'initiate_checkout', 'offsite_conversion.fb_pixel_initiate_checkout'];

// Depth of attention: reached the website, watched 3 seconds of a video, liked/commented/shared.
const LANDING = ['landing_page_view', 'omni_landing_page_view'];
const VIDEO = ['video_view'];
const ENGAGE = ['post_engagement'];

/** Purchases and add-to-carts from an insights row's actions. */
export const metaActions = (actions: unknown) => {
  const list = Array.isArray(actions) ? (actions as Action[]) : undefined;
  return { purchases: pickAction(list, PURCHASE), add_to_cart: pickAction(list, ADD_TO_CART) };
};

// Currencies Meta counts in whole units; the rest (INR included) come in paise / cents.
const NO_MINOR_UNITS = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
const budget = (v: unknown, currency: string) => (v == null || v === '' ? null : (Number(v) || 0) / (NO_MINOR_UNITS.has(currency) ? 1 : 100));

/** Today's date (YYYY-MM-DD) in the ad account's time zone. */
export function dateIn(tz: string | null, d: Date) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

let running = false;
export const metaSyncRunning = () => running;

/**
 * Reads the account, its campaigns, ad sets and ads, then results per ad per day: the whole history
 * on the first run, after that the last 7 days (Meta keeps updating recent days as late purchases
 * are attributed). Returns how many day rows were stored.
 */
export async function syncMetaAds(db: Db, cfg: MetaAdsConfig, get: MetaGet = httpMetaGet(cfg), now = new Date()) {
  if (running) return 0;
  running = true;
  try {
    const acct = (await get(`${cfg.accountId}?fields=name,currency,timezone_name,account_status`)) as { name?: string; currency?: string; timezone_name?: string };
    const currency = acct.currency || 'INR';
    const tz = acct.timezone_name || 'Asia/Kolkata';
    setSetting(db, 'meta_ads_account', JSON.stringify({ id: cfg.accountId, name: acct.name ?? null, currency, tz }));
    const at = now.toISOString();

    const [campaigns, adsets, ads] = await Promise.all([
      all<Record<string, unknown>>(get, `${cfg.accountId}/campaigns?fields=id,name,effective_status,objective,daily_budget,lifetime_budget,created_time&limit=200`),
      all<Record<string, unknown>>(get, `${cfg.accountId}/adsets?fields=id,name,campaign_id,effective_status,optimization_goal,daily_budget,lifetime_budget,created_time&limit=200`),
      all<Record<string, unknown>>(
        get,
        `${cfg.accountId}/ads?fields=id,name,adset_id,campaign_id,effective_status,created_time,creative.thumbnail_width(320).thumbnail_height(320){thumbnail_url,image_url,title,body,object_story_spec,url_tags}&limit=100`,
      ),
    ]);

    const upsert = db.prepare(
      `INSERT INTO ad_objects (platform, id, level, parent_id, campaign_id, name, status, objective, daily_budget, lifetime_budget, headline, body, thumbnail_url, link_url, created_time, updated_at, url_tags)
       VALUES ('meta', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, id) DO UPDATE SET level = excluded.level, parent_id = excluded.parent_id, campaign_id = excluded.campaign_id, name = excluded.name,
         status = excluded.status, objective = excluded.objective, daily_budget = excluded.daily_budget, lifetime_budget = excluded.lifetime_budget,
         headline = excluded.headline, body = excluded.body, thumbnail_url = excluded.thumbnail_url, link_url = excluded.link_url,
         created_time = excluded.created_time, updated_at = excluded.updated_at, url_tags = excluded.url_tags`,
    );
    const s = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    transaction(db, () => {
      for (const c of campaigns)
        upsert.run(String(c.id), 'campaign', null, String(c.id), s(c.name) ?? String(c.id), s(c.effective_status), s(c.objective), budget(c.daily_budget, currency), budget(c.lifetime_budget, currency), null, null, null, null, s(c.created_time), at, null);
      for (const a of adsets)
        upsert.run(String(a.id), 'adset', s(a.campaign_id), s(a.campaign_id), s(a.name) ?? String(a.id), s(a.effective_status), s(a.optimization_goal), budget(a.daily_budget, currency), budget(a.lifetime_budget, currency), null, null, null, null, s(a.created_time), at, null);
      for (const ad of ads) {
        const cr = (ad.creative ?? {}) as Record<string, unknown>;
        const spec = (cr.object_story_spec ?? {}) as { link_data?: Record<string, unknown>; video_data?: Record<string, unknown> };
        const link = spec.link_data ?? {};
        const video = spec.video_data ?? {};
        const cta = (video.call_to_action ?? link.call_to_action ?? {}) as { value?: { link?: string } };
        upsert.run(
          String(ad.id), 'ad', s(ad.adset_id), s(ad.campaign_id), s(ad.name) ?? String(ad.id), s(ad.effective_status), null, null, null,
          s(cr.title) ?? s(link.name) ?? s(video.title), s(cr.body) ?? s(link.message) ?? s(video.message),
          s(cr.thumbnail_url) ?? s(cr.image_url), s(link.link) ?? s(cta.value?.link), s(ad.created_time), at, s(cr.url_tags),
        );
      }
    });

    // Results per ad per day, 30 days per request.
    const today = dateIn(tz, now);
    // v2: read the whole history once more, to fill the columns added for the Insights screen.
    const historyDone = getSetting(db, 'meta_ads_history_done') === `${cfg.accountId}|2`;
    let since = historyDone ? addDays(today, -7) : addDays(today, -cfg.historyDays);
    const nameOnly = db.prepare(
      `INSERT INTO ad_objects (platform, id, level, parent_id, campaign_id, name, updated_at) VALUES ('meta', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, id) DO NOTHING`,
    );
    const del = db.prepare("DELETE FROM ad_daily WHERE platform = 'meta' AND date BETWEEN ? AND ?");
    const ins = db.prepare(
      `INSERT OR REPLACE INTO ad_daily (platform, ad_id, date, spend, impressions, reach, link_clicks, purchases, purchase_value, add_to_cart, checkouts, landing_views, video_views, engagements)
       VALUES ('meta', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let stored = 0;
    while (since <= today) {
      const until = addDays(since, 29) < today ? addDays(since, 29) : today;
      const range = encodeURIComponent(JSON.stringify({ since, until }));
      const rows = await all<InsightRow>(
        get,
        `${cfg.accountId}/insights?level=ad&time_increment=1&time_range=${range}&limit=500` +
          '&fields=ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,date_start,spend,impressions,reach,inline_link_clicks,actions,action_values',
      );
      transaction(db, () => {
        del.run(since, until);
        for (const r of rows) {
          // Deleted or archived ads aren't in the ads list, but their history still counts: keep their names.
          if (r.campaign_id) nameOnly.run(r.campaign_id, 'campaign', null, r.campaign_id, r.campaign_name || r.campaign_id, at);
          if (r.adset_id) nameOnly.run(r.adset_id, 'adset', r.campaign_id ?? null, r.campaign_id ?? null, r.adset_name || r.adset_id, at);
          nameOnly.run(r.ad_id, 'ad', r.adset_id ?? null, r.campaign_id ?? null, r.ad_name || r.ad_id, at);
          ins.run(
            r.ad_id, r.date_start, Number(r.spend) || 0, Number(r.impressions) || 0, Number(r.reach) || 0, Number(r.inline_link_clicks) || 0,
            pickAction(r.actions, PURCHASE), pickAction(r.action_values, PURCHASE), pickAction(r.actions, ADD_TO_CART), pickAction(r.actions, CHECKOUT),
            pickAction(r.actions, LANDING), pickAction(r.actions, VIDEO), pickAction(r.actions, ENGAGE),
          );
          stored++;
        }
      });
      since = addDays(until, 1);
    }
    setSetting(db, 'meta_ads_history_done', `${cfg.accountId}|2`);
    setSetting(db, 'meta_ads_last_sync', at);
    setSetting(db, 'meta_ads_last_error', '');
    console.log(`Meta ads synced: ${ads.length} ads, ${stored} ad-days from ${historyDone ? 'the last 7 days' : 'the full history'}.`);
    return stored;
  } catch (err) {
    setSetting(db, 'meta_ads_last_error', err instanceof Error ? err.message.slice(0, 500) : String(err));
    throw err;
  } finally {
    running = false;
  }
}

export function metaAdsStatus(db: Db, cfg: MetaAdsConfig | null, missing: string[]): MetaAdsStatus {
  let acct: { id?: string; name?: string | null; currency?: string } = {};
  try {
    acct = JSON.parse(getSetting(db, 'meta_ads_account') || '{}');
  } catch {
    acct = {};
  }
  return {
    connected: !!cfg,
    missing,
    account_id: cfg?.accountId ?? acct.id ?? null,
    account_name: acct.name ?? null,
    currency: acct.currency ?? null,
    last_sync_at: getSetting(db, 'meta_ads_last_sync') || null,
    last_sync_error: getSetting(db, 'meta_ads_last_error') || null,
    running,
  };
}

/** Syncs every few hours (default 3). */
export function scheduleMetaAdsSync(db: Db, cfg: MetaAdsConfig, hours: number, after?: () => Promise<unknown>) {
  jobScheduled(db, 'Meta ads sync', hours * 60);
  const run = () =>
    syncMetaAds(db, cfg)
      .then(() => after?.())
      .then(() => jobOk(db, 'Meta ads sync'))
      .catch((err) => (jobFailed(db, 'Meta ads sync', err), console.error('Meta ads sync failed:', err instanceof Error ? err.message : err)));
  setTimeout(run, 60_000).unref?.();
  setInterval(run, hours * 3_600_000).unref?.();
}

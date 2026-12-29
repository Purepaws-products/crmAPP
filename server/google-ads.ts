// Google Ads: reads campaigns and their results per day from the Google Ads API into ad_objects /
// ad_daily (platform 'google'), so they show beside Meta on the Ads page. Read-only.
//
// Results are kept per campaign: Performance Max and Shopping campaigns have no ads to break them
// down by, and store orders are matched by the campaign id in utm_campaign (GOOGLE_URL_SUFFIX).
//
// Settings (environment):
//   GOOGLE_ADS_DEVELOPER_TOKEN    from the manager account: Admin → API Center
//   GOOGLE_ADS_CLIENT_ID          OAuth client (Desktop app) in the Google Cloud project
//   GOOGLE_ADS_CLIENT_SECRET
//   GOOGLE_ADS_REFRESH_TOKEN      from scripts/google-ads-auth.mjs (one sign-in on this computer)
//   GOOGLE_ADS_CUSTOMER_ID        the ad account that spends (123-456-7890)
//   GOOGLE_ADS_LOGIN_CUSTOMER_ID  optional: the manager account it sits under
//   GOOGLE_ADS_API_VERSION        optional, e.g. v26
//   GOOGLE_ADS_HISTORY_DAYS       optional, how far back the first sync reads (default 730)
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import type { MetaAdsStatus } from '../shared/marketing.ts';
import { syncGoogleInsights } from './google-insights.ts';
import { runGoogleAutopilot, syncGoogleTests } from './google-tests.ts';

export interface GoogleAdsConfig {
  developerToken: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  customerId: string; // digits only
  loginCustomerId: string | null;
  base: string;
  historyDays: number;
}

const digits = (v: string | undefined) => v?.replace(/[\s-]/g, '').trim() || '';

export function googleAdsConfigFromEnv(env: NodeJS.ProcessEnv = process.env): { cfg: GoogleAdsConfig | null; missing: string[] } {
  const need = {
    GOOGLE_ADS_DEVELOPER_TOKEN: env.GOOGLE_ADS_DEVELOPER_TOKEN?.trim(),
    GOOGLE_ADS_CLIENT_ID: env.GOOGLE_ADS_CLIENT_ID?.trim(),
    GOOGLE_ADS_CLIENT_SECRET: env.GOOGLE_ADS_CLIENT_SECRET?.trim(),
    GOOGLE_ADS_REFRESH_TOKEN: env.GOOGLE_ADS_REFRESH_TOKEN?.trim(),
    GOOGLE_ADS_CUSTOMER_ID: digits(env.GOOGLE_ADS_CUSTOMER_ID),
  };
  const missing = Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) return { cfg: null, missing };
  const login = digits(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID);
  if (!/^\d{10}$/.test(need.GOOGLE_ADS_CUSTOMER_ID)) return { cfg: null, missing: ['GOOGLE_ADS_CUSTOMER_ID (10 digits)'] };
  if (login && !/^\d{10}$/.test(login)) return { cfg: null, missing: ['GOOGLE_ADS_LOGIN_CUSTOMER_ID (10 digits)'] };
  return {
    missing: [],
    cfg: {
      developerToken: need.GOOGLE_ADS_DEVELOPER_TOKEN!,
      clientId: need.GOOGLE_ADS_CLIENT_ID!,
      clientSecret: need.GOOGLE_ADS_CLIENT_SECRET!,
      refreshToken: need.GOOGLE_ADS_REFRESH_TOKEN!,
      customerId: need.GOOGLE_ADS_CUSTOMER_ID,
      loginCustomerId: login || null,
      base: `https://googleads.googleapis.com/${env.GOOGLE_ADS_API_VERSION?.trim() || 'v26'}`,
      historyDays: Math.min(1095, Math.max(30, Number(env.GOOGLE_ADS_HISTORY_DAYS) || 730)),
    },
  };
}

// ---------- transport ----------

/** One of Google's reasons, with the field it was about (kept for the error log). */
export interface GoogleErrorPart {
  code: string;
  message: string;
  field: string;
}

export interface GoogleErrorInfo {
  parts: GoogleErrorPart[];
  /** Google's smallest daily budget for this kind of campaign, in rupees, when it refused a budget as too small. */
  minDaily: number | null;
}

export class GoogleAdsError extends Error {
  info: GoogleErrorInfo;
  constructor(message: string, info: GoogleErrorInfo = { parts: [], minDaily: null }) {
    super(message);
    this.info = info;
  }
}

type RawPart = { message?: string; errorCode?: Record<string, string>; location?: { fieldPathElements?: { fieldName?: string; index?: number }[] }; details?: { budgetPerDayMinimumErrorDetails?: { minimumBudgetAmountMicros?: string | number } } };
const rawParts = (body: unknown) => ((body as { error?: { details?: { errors?: RawPart[] }[] } } | null)?.error?.details?.flatMap((d) => d.errors ?? []) ?? []) as RawPart[];

/** Google's reasons, one by one, and the budget minimum when it named one. */
export function googleErrorInfo(body: unknown): GoogleErrorInfo {
  const raw = rawParts(body);
  const parts = raw.map((x) => ({
    code: x.errorCode ? `${Object.keys(x.errorCode)[0]}.${Object.values(x.errorCode)[0]}` : '',
    message: x.message ?? '',
    field: (x.location?.fieldPathElements ?? []).map((f) => `${f.fieldName}${f.index !== undefined ? `[${f.index}]` : ''}`).join('.'),
  }));
  const mins = raw.map((x) => Number(x.details?.budgetPerDayMinimumErrorDetails?.minimumBudgetAmountMicros)).filter((n) => n > 0);
  return { parts, minDaily: mins.length ? Math.ceil(Math.max(...mins) / 1_000_000) : null };
}

/** Throws Google's refusal, in words, with its details. */
const refusal = (status: number, body: unknown) => new GoogleAdsError(googleProblem(status, body), googleErrorInfo(body));

/** Runs one GAQL query and returns every row (all pages). */
export type GoogleSearch = (query: string) => Promise<Record<string, unknown>[]>;

/** Google's error, in words the owner can act on. */
export function googleProblem(status: number, body: unknown): string {
  const e = (body as { error?: { message?: string; status?: string; details?: { errors?: { message?: string; errorCode?: Record<string, string> }[] }[] } } | null)?.error;
  const inner = e?.details?.flatMap((d) => d.errors ?? [])[0];
  const code = inner?.errorCode ? Object.values(inner.errorCode)[0] : '';
  const msg = inner?.message || e?.message || `Google answered ${status}`;
  if (code === 'DEVELOPER_TOKEN_NOT_APPROVED') return 'The developer token only works with test accounts so far. Wait for Basic Access, or check it in the API Center.';
  if (code === 'DEVELOPER_TOKEN_PROHIBITED' || code === 'DEVELOPER_TOKEN_INVALID' || code === 'DEVELOPER_TOKEN_PARAMETER_MISSING')
    return "Google refused the developer token. Copy it again from the manager account's API Center into GOOGLE_ADS_DEVELOPER_TOKEN.";
  if (code === 'USER_PERMISSION_DENIED')
    return 'The Google account that signed in has no access to this ad account. Sign in with a user of the account, or set GOOGLE_ADS_LOGIN_CUSTOMER_ID to the manager account it sits under.';
  if (code === 'CUSTOMER_NOT_ACCEPTED_CUSTOMER_DATA_TERMS' || code === 'CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE' || code === 'NOT_ACCEPTED_CUSTOMER_DATA_TERMS')
    return 'Google needs you to accept its Customer Match terms first: in Google Ads open Tools → Shared library → Audience manager → Your data segments → + → Customer list, and accept the terms. Some new accounts must spend and keep a clean policy record for a while before Google allows customer lists.';
  if (code === 'CUSTOMER_NOT_ENABLED') return 'This Google Ads account is not active (cancelled or never set up).';
  if (code === 'CUSTOMER_NOT_FOUND' || status === 404) return 'Google has no ad account with that number. Check GOOGLE_ADS_CUSTOMER_ID.';
  if (status === 401) return 'Google refused the sign-in. Run the sign-in script again and update GOOGLE_ADS_REFRESH_TOKEN.';
  if (status === 403 && /has not been used|disabled/i.test(msg)) return 'The Google Ads API is switched off in the Google Cloud project. Turn it on under APIs & Services → Library.';
  if (status === 429) return 'Google is limiting requests right now. The next sync will try again.';
  const info = googleErrorInfo(body);
  if (info.minDaily)
    return `Google needs at least ₹${info.minDaily} a day for each campaign of this kind. Raise the daily budget to ₹${info.minDaily} or more and create it again.`;
  // Ad changes can fail on several fields at once, often on an ad policy: name each (up to three).
  type Detail = { message?: string; details?: { policyViolationDetails?: { externalPolicyName?: string }; policyFindingDetails?: { policyTopicEntries?: { topic?: string }[] } } };
  let all = (e?.details?.flatMap((d) => d.errors ?? []) ?? []) as (Detail & { errorCode?: Record<string, string> })[];
  // One refused part makes the parts that point at it "not found": name the cause, not the knock-on.
  const notFound = (x: { errorCode?: Record<string, string> }) => /NOT_FOUND/.test(Object.values(x.errorCode ?? {}).join());
  if (all.some((x) => !notFound(x))) all = all.filter((x) => !notFound(x));
  if (all.length > 1 || all.some((x) => x.details)) {
    const parts = all.slice(0, 3).map((x) => {
      const policy = x.details?.policyViolationDetails?.externalPolicyName ?? x.details?.policyFindingDetails?.policyTopicEntries?.map((t) => t.topic).filter(Boolean).join(', ');
      return `${x.message ?? 'refused'}${policy ? ` (policy: ${policy})` : ''}`;
    });
    return `Google Ads: ${parts.join(' · ')}`;
  }
  return `Google Ads: ${msg}`;
}

/** Request headers with a fresh access token (refreshed when it is about to run out). */
function googleAuth(cfg: GoogleAdsConfig, fetchImpl: typeof fetch) {
  let token: { value: string; until: number } | null = null;
  const accessToken = async () => {
    if (token && token.until > Date.now() + 60_000) return token.value;
    const res = await fetchImpl('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: cfg.refreshToken, grant_type: 'refresh_token' }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !j.access_token) {
      throw new GoogleAdsError(
        j.error === 'invalid_grant'
          ? 'The Google sign-in has expired or was taken back. Run the sign-in script again and update GOOGLE_ADS_REFRESH_TOKEN.'
          : j.error === 'invalid_client'
            ? 'Google refused the OAuth client. Check GOOGLE_ADS_CLIENT_ID and GOOGLE_ADS_CLIENT_SECRET.'
            : `Google sign-in failed (${j.error ?? res.status}).`,
      );
    }
    token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return token.value;
  };
  return async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: `Bearer ${await accessToken()}`, 'developer-token': cfg.developerToken };
    if (cfg.loginCustomerId) headers['login-customer-id'] = cfg.loginCustomerId;
    return headers;
  };
}

/** Changes in the ad account: one atomic googleAds:mutate. Returns each operation's result. */
export type GoogleMutate = (operations: Record<string, unknown>[]) => Promise<Record<string, unknown>[]>;

export function httpGoogleMutate(cfg: GoogleAdsConfig, fetchImpl: typeof fetch = fetch): GoogleMutate {
  const headers = googleAuth(cfg, fetchImpl);
  return async (operations) => {
    const res = await fetchImpl(`${cfg.base}/customers/${cfg.customerId}/googleAds:mutate`, {
      method: 'POST',
      headers: await headers(),
      body: JSON.stringify({ mutateOperations: operations }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => null)) as { mutateOperationResponses?: Record<string, unknown>[] } | null;
    if (!res.ok) throw refusal(res.status, body);
    return body?.mutateOperationResponses ?? [];
  };
}

/** Any other call: path after the API version, e.g. customers/123/offlineUserDataJobs:create. */
export type GooglePost = (path: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

export function httpGooglePost(cfg: GoogleAdsConfig, fetchImpl: typeof fetch = fetch): GooglePost {
  const headers = googleAuth(cfg, fetchImpl);
  return async (path, body) => {
    const res = await fetchImpl(`${cfg.base}/${path}`, { method: 'POST', headers: await headers(), body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
    const out = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok) throw refusal(res.status, out);
    return out ?? {};
  };
}

export function httpGoogleSearch(cfg: GoogleAdsConfig, fetchImpl: typeof fetch = fetch): GoogleSearch {
  const auth = googleAuth(cfg, fetchImpl);
  return async (query) => {
    const rows: Record<string, unknown>[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 50; page++) {
      const headers = await auth();
      const res = await fetchImpl(`${cfg.base}/customers/${cfg.customerId}/googleAds:search`, {
        method: 'POST',
        headers,
        body: JSON.stringify(pageToken ? { query, pageToken } : { query }),
        signal: AbortSignal.timeout(60_000),
      });
      const body = (await res.json().catch(() => null)) as { results?: Record<string, unknown>[]; nextPageToken?: string } | null;
      if (!res.ok) throw refusal(res.status, body);
      rows.push(...(body?.results ?? []));
      pageToken = body?.nextPageToken;
      if (!pageToken) break;
    }
    return rows;
  };
}

// ---------- sync ----------

const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
function dateIn(tz: string, d: Date) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  } catch {
    return new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  }
}
const micros = (v: unknown) => (Number(v) || 0) / 1_000_000;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : v == null ? null : String(v));
/** Google's states in the words the Ads page already uses for Meta. */
const STATUS: Record<string, string> = { ENABLED: 'ACTIVE', PAUSED: 'PAUSED', REMOVED: 'DELETED' };

let running = false;
export const googleSyncRunning = () => running;

/**
 * Reads the account and its campaigns, then results per campaign per day: the whole history on the
 * first run, after that the last 14 days (Google keeps adding late conversions). Returns the day rows stored.
 */
export async function syncGoogleAds(db: Db, cfg: GoogleAdsConfig, search: GoogleSearch = httpGoogleSearch(cfg), now = new Date()) {
  if (running) return 0;
  running = true;
  try {
    const [acct] = await search('SELECT customer.descriptive_name, customer.currency_code, customer.time_zone, customer.final_url_suffix, customer.tracking_url_template FROM customer');
    const c = (acct?.customer ?? {}) as Record<string, unknown>;
    const currency = str(c.currencyCode) ?? 'INR';
    const tz = str(c.timeZone) ?? 'Asia/Kolkata';
    const accountTags = [str(c.finalUrlSuffix), str(c.trackingUrlTemplate)].filter(Boolean).join(' ');
    setSetting(db, 'google_ads_account', JSON.stringify({ id: cfg.customerId, name: str(c.descriptiveName), currency, tz }));
    const at = now.toISOString();

    const campaigns = await search(
      'SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.final_url_suffix, campaign.tracking_url_template, campaign_budget.amount_micros FROM campaign',
    );
    const upsert = db.prepare(
      `INSERT INTO ad_objects (platform, id, level, parent_id, campaign_id, name, status, objective, daily_budget, updated_at, url_tags)
       VALUES ('google', ?, 'campaign', NULL, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(platform, id) DO UPDATE SET name = excluded.name, status = excluded.status, objective = excluded.objective,
         daily_budget = excluded.daily_budget, updated_at = excluded.updated_at, url_tags = excluded.url_tags`,
    );
    transaction(db, () => {
      for (const r of campaigns) {
        const k = (r.campaign ?? {}) as Record<string, unknown>;
        const id = str(k.id);
        if (!id) continue;
        const status = str(k.status) ?? '';
        const budget = (r.campaignBudget as Record<string, unknown> | undefined)?.amountMicros;
        const tags = [str(k.finalUrlSuffix), str(k.trackingUrlTemplate)].filter(Boolean).join(' ') || accountTags || null;
        upsert.run(id, id, str(k.name) ?? id, STATUS[status] ?? status, str(k.advertisingChannelType), budget == null ? null : micros(budget), at, tags);
      }
    });

    const today = dateIn(tz, now);
    const historyDone = getSetting(db, 'google_ads_history_done') === cfg.customerId;
    let since = historyDone ? addDays(today, -14) : addDays(today, -cfg.historyDays);
    const del = db.prepare("DELETE FROM ad_daily WHERE platform = 'google' AND date BETWEEN ? AND ?");
    const ins = db.prepare(
      `INSERT OR REPLACE INTO ad_daily (platform, ad_id, date, spend, impressions, reach, link_clicks, purchases, purchase_value, add_to_cart, checkouts)
       VALUES ('google', ?, ?, ?, ?, 0, ?, ?, ?, 0, 0)`,
    );
    let stored = 0;
    while (since <= today) {
      const until = addDays(since, 179) < today ? addDays(since, 179) : today;
      const rows = await search(
        'SELECT campaign.id, segments.date, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions, metrics.conversions_value ' +
          `FROM campaign WHERE segments.date BETWEEN '${since}' AND '${until}'`,
      );
      transaction(db, () => {
        del.run(since, until);
        for (const r of rows) {
          const id = str((r.campaign as Record<string, unknown> | undefined)?.id);
          const date = str((r.segments as Record<string, unknown> | undefined)?.date);
          if (!id || !date) continue;
          const m = (r.metrics ?? {}) as Record<string, unknown>;
          ins.run(id, date, micros(m.costMicros), Number(m.impressions) || 0, Number(m.clicks) || 0, Number(m.conversions) || 0, Number(m.conversionsValue) || 0);
          stored++;
        }
      });
      since = addDays(until, 1);
    }
    setSetting(db, 'google_ads_history_done', cfg.customerId);
    setSetting(db, 'google_ads_last_sync', at);
    setSetting(db, 'google_ads_last_error', '');
    console.log(`Google ads synced: ${campaigns.length} campaigns, ${stored} campaign-days from ${historyDone ? 'the last 14 days' : 'the full history'}.`);
    return stored;
  } catch (err) {
    setSetting(db, 'google_ads_last_error', err instanceof Error ? err.message.slice(0, 500) : String(err));
    throw err;
  } finally {
    running = false;
  }
}

export function googleAdsStatus(db: Db, cfg: GoogleAdsConfig | null, missing: string[]): MetaAdsStatus {
  let acct: { id?: string; name?: string | null; currency?: string } = {};
  try {
    acct = JSON.parse(getSetting(db, 'google_ads_account') || '{}');
  } catch {
    acct = {};
  }
  return {
    connected: !!cfg,
    missing,
    account_id: cfg?.customerId ?? acct.id ?? null,
    account_name: acct.name ?? null,
    currency: acct.currency ?? null,
    last_sync_at: getSetting(db, 'google_ads_last_sync') || null,
    last_sync_error: getSetting(db, 'google_ads_last_error') || null,
    running,
  };
}

/** Syncs every few hours (default 6). */
export function scheduleGoogleAdsSync(db: Db, cfg: GoogleAdsConfig, hours: number) {
  jobScheduled(db, 'Google ads sync', hours * 60);
  const search = httpGoogleSearch(cfg);
  const run = () =>
    syncGoogleAds(db, cfg, search)
      .then(() => syncGoogleInsights(db, search))
      .then(() => syncGoogleTests(db, search))
      .then(() => runGoogleAutopilot(db, cfg, httpGoogleMutate(cfg)))
      .then(() => jobOk(db, 'Google ads sync'))
      .catch((err) => (jobFailed(db, 'Google ads sync', err), console.error('Google ads sync failed:', err instanceof Error ? err.message : err)));
  setTimeout(run, 90_000).unref?.();
  setInterval(run, hours * 3_600_000).unref?.();
}

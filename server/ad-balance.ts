// Money left in the ad accounts. Meta says it for prepaid accounts (and spending limits); Google's API
// doesn't give apps a prepaid balance, so the owner types it and the app takes off the Google spend
// synced since. A Google account budget (spending limit), when there is one, is read instead.

import { getSetting, setSetting, type Db } from './db.ts';
import type { MetaAdsConfig, MetaGet } from './meta-ads.ts';
import type { GoogleSearch } from './google-ads.ts';
import type { AdBalance } from '../shared/ad-balance.ts';

const CACHE_MINUTES = 30;
const indiaDay = (d = new Date()) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);

/** Spend a day over the last 7 full days. */
export function perDay(db: Db, platform: 'meta' | 'google', now = new Date()) {
  const to = indiaDay(new Date(now.getTime() - 86_400_000));
  const from = indiaDay(new Date(now.getTime() - 7 * 86_400_000));
  const r = db.prepare('SELECT COALESCE(SUM(spend), 0) AS s FROM ad_daily WHERE platform = ? AND date BETWEEN ? AND ?').get(platform, from, to) as { s: number };
  return Math.round((r.s / 7) * 100) / 100;
}

const daysLeft = (left: number | null, rate: number) => (left == null || rate <= 0 ? null : Math.max(0, Math.round((left / rate) * 10) / 10));

/** "Available balance (₹1,234.56 INR)" → 1234.56 */
export function parseAvailable(display: string | null | undefined): number | null {
  const s = display ?? '';
  if (!/balance|funds/i.test(s)) return null;
  const m = /(-?[\d,]+(?:\.\d+)?)/.exec(s.replace(/₹\s*/g, ''));
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

interface MetaAccount {
  currency?: string;
  is_prepay_account?: boolean;
  funding_source_details?: { display_string?: string; type?: number };
  balance?: string;
  amount_spent?: string;
  spend_cap?: string;
}

/** Reads Meta's account money: prepaid balance, spending limit left, or the bill owed. Amounts come in paise. */
export async function metaBalance(db: Db, cfg: MetaAdsConfig | null, get: MetaGet | null, now = new Date(), force = false): Promise<AdBalance> {
  const rate = perDay(db, 'meta', now);
  const base: AdBalance = {
    platform: 'meta', connected: !!cfg, left: null, source: 'none', display: null, owed: null, per_day: rate, days_left: null, entered: null, checked_at: null, error: null,
    add_funds_url: cfg ? `https://business.facebook.com/billing_hub/accounts/details?asset_id=${cfg.accountId.replace(/^act_/, '')}` : 'https://business.facebook.com/billing_hub/',
  };
  if (!cfg || !get) return base;
  const cached = getSetting(db, 'meta_balance');
  if (cached && !force) {
    const c = JSON.parse(cached) as AdBalance;
    if (c.checked_at && now.getTime() - Date.parse(c.checked_at) < CACHE_MINUTES * 60_000) return { ...c, per_day: rate, days_left: daysLeft(c.left, rate) };
  }
  try {
    const a = (await get(`${cfg.accountId}?fields=currency,is_prepay_account,funding_source_details,balance,amount_spent,spend_cap`)) as MetaAccount;
    const paise = (v: string | undefined) => (v == null || v === '' ? null : Number(v) / 100);
    const display = a.funding_source_details?.display_string ?? null;
    const cap = paise(a.spend_cap);
    const spent = paise(a.amount_spent) ?? 0;
    const available = parseAvailable(display);
    let out: AdBalance;
    if (a.is_prepay_account && available != null) out = { ...base, left: available, source: 'meta_prepaid' };
    else if (cap && cap > 0) out = { ...base, left: Math.max(0, cap - spent), source: 'meta_cap' };
    else if (!a.is_prepay_account) out = { ...base, source: 'meta_postpaid', owed: paise(a.balance) };
    else out = { ...base };
    out = { ...out, display, checked_at: now.toISOString(), days_left: daysLeft(out.left, rate) };
    setSetting(db, 'meta_balance', JSON.stringify(out));
    return out;
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err), checked_at: now.toISOString() };
  }
}

/** What the owner typed as the Google balance, and when. */
export function setGoogleBalance(db: Db, amount: number, now = new Date()) {
  setSetting(db, 'google_balance', JSON.stringify({ amount, at: now.toISOString() }));
}

/** Google spend synced since a time: whole days after the day it was typed (that day's spend was likely already off). */
function googleSpentSince(db: Db, at: string) {
  const r = db.prepare("SELECT COALESCE(SUM(spend), 0) AS s FROM ad_daily WHERE platform = 'google' AND date > ?").get(indiaDay(new Date(at))) as { s: number };
  return Math.round(r.s * 100) / 100;
}

/** Google: the account budget left when Google has one, else the typed balance minus the spend since. */
export async function googleBalance(db: Db, connected: boolean, search: GoogleSearch | null, now = new Date(), force = false): Promise<AdBalance> {
  const rate = perDay(db, 'google', now);
  const base: AdBalance = {
    platform: 'google', connected, left: null, source: 'none', display: null, owed: null, per_day: rate, days_left: null, entered: null, checked_at: null, error: null,
    add_funds_url: 'https://ads.google.com/aw/billing/summary',
  };
  let budget: AdBalance | null = null;
  if (search) {
    const cached = getSetting(db, 'google_account_budget');
    const c = cached ? (JSON.parse(cached) as { left: number | null; at: string }) : null;
    if (c && !force && now.getTime() - Date.parse(c.at) < CACHE_MINUTES * 60_000) {
      if (c.left != null) budget = { ...base, left: c.left, source: 'google_budget', checked_at: c.at };
    } else {
      try {
        const rows = await search(
          "SELECT account_budget.approved_spending_limit_micros, account_budget.approved_spending_limit_type, account_budget.amount_served_micros FROM account_budget WHERE account_budget.status = 'APPROVED'",
        );
        const b = rows.map((r) => r.accountBudget as { approvedSpendingLimitMicros?: string; approvedSpendingLimitType?: string; amountServedMicros?: string } | undefined).find((x) => x?.approvedSpendingLimitMicros);
        const left = b ? Math.max(0, (Number(b.approvedSpendingLimitMicros) - Number(b.amountServedMicros ?? 0)) / 1e6) : null;
        setSetting(db, 'google_account_budget', JSON.stringify({ left, at: now.toISOString() }));
        if (left != null) budget = { ...base, left: Math.round(left), source: 'google_budget', checked_at: now.toISOString() };
      } catch {
        // No account budget (most prepaid accounts): fall back to the typed balance.
        setSetting(db, 'google_account_budget', JSON.stringify({ left: null, at: now.toISOString() }));
      }
    }
  }
  if (budget) return { ...budget, days_left: daysLeft(budget.left, rate) };
  const typed = getSetting(db, 'google_balance');
  if (!typed) return base;
  const t = JSON.parse(typed) as { amount: number; at: string };
  const spent = googleSpentSince(db, t.at);
  const left = Math.round((t.amount - spent) * 100) / 100;
  return { ...base, left, source: 'google_entered', entered: { amount: t.amount, at: t.at, spent_since: spent }, checked_at: t.at, days_left: daysLeft(left, rate) };
}

/** Both accounts' balances, from the server's own Meta and Google settings (for the morning summary). */
export async function currentBalances(db: Db, opts: { env?: NodeJS.ProcessEnv; metaGet?: MetaGet; googleSearch?: GoogleSearch } = {}, now = new Date()) {
  const { metaAdsConfigFromEnv, httpMetaGet } = await import('./meta-ads.ts');
  const { googleAdsConfigFromEnv, httpGoogleSearch } = await import('./google-ads.ts');
  const m = metaAdsConfigFromEnv(opts.env).cfg;
  const g = googleAdsConfigFromEnv(opts.env).cfg;
  return [
    await metaBalance(db, m, m ? (opts.metaGet ?? httpMetaGet(m)) : null, now),
    await googleBalance(db, !!g, g ? (opts.googleSearch ?? httpGoogleSearch(g)) : null, now),
  ];
}

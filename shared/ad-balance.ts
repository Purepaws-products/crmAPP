// Money left in the Meta and Google ad accounts, to know when to add funds.

export interface AdBalance {
  platform: 'meta' | 'google';
  connected: boolean;
  /** Money left to spend, in rupees, or null when it isn't known. */
  left: number | null;
  /**
   * Where the number comes from:
   * meta_prepaid: Meta's available balance (prepaid account);
   * meta_cap: the account spending limit minus what's spent;
   * meta_postpaid: Meta bills afterwards (card), so there is no balance to run out, only a bill;
   * google_budget: Google's account budget minus what's served;
   * google_entered: the amount typed in here, minus Google spend synced since;
   * none: not known yet.
   */
  source: 'meta_prepaid' | 'meta_cap' | 'meta_postpaid' | 'google_budget' | 'google_entered' | 'none';
  /** Meta's own words for the payment method, e.g. "Available balance (₹1,234.00 INR)". */
  display: string | null;
  /** Owed on a postpaid Meta account. */
  owed: number | null;
  /** Spend a day over the last 7 days. */
  per_day: number;
  /** Days the money lasts at that rate, or null. */
  days_left: number | null;
  /** For google_entered: what was typed and when. */
  entered: { amount: number; at: string; spent_since: number } | null;
  checked_at: string | null;
  error: string | null;
  /** Where to add funds. */
  add_funds_url: string;
}

/** Low: less than 3 days left (or under ₹300); getting low: under 7 days. */
export function balanceLevel(b: Pick<AdBalance, 'left' | 'days_left' | 'source'>): 'empty' | 'low' | 'soon' | 'ok' | 'unknown' {
  if (b.source === 'meta_postpaid') return 'ok';
  if (b.left == null) return 'unknown';
  if (b.left <= 0) return 'empty';
  if ((b.days_left != null && b.days_left < 3) || b.left < 300) return 'low';
  if (b.days_left != null && b.days_left < 7) return 'soon';
  return 'ok';
}

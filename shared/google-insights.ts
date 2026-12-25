// Google Ads details for the Ads page: what people searched, keywords, who clicks and buys (device,
// age, gender, state, hour), searches lost to budget or rank, and a setup check. Last 90 days.

export type GoogleSplit = 'device' | 'age' | 'gender' | 'income' | 'region' | 'hour' | 'weekday';
export const GOOGLE_SPLIT_LABELS: Record<GoogleSplit, string> = { device: 'Device', age: 'Age', gender: 'Gender', income: 'Income', region: 'State', hour: 'Hour of day', weekday: 'Day of week' };

export interface GoogleMetrics {
  spend: number;
  impressions: number;
  clicks: number;
  /** As Google counts them. */
  conversions: number;
  conv_value: number;
}

/** keep: earns at or under break-even; block: spent an order's worth with nothing bought; add: converts but isn't a keyword yet. */
export type SearchTermAction = 'add' | 'block' | 'keep' | 'watch' | 'blocked';
export const SEARCH_TERM_ACTION_LABELS: Record<SearchTermAction, string> = {
  add: 'Add as keyword',
  block: 'Block it',
  keep: 'Keep',
  watch: 'Too early',
  blocked: 'Already blocked',
};

export interface GoogleSearchTerm extends GoogleMetrics {
  term: string;
  /** Google's status: ADDED (already a keyword), EXCLUDED (negative), NONE. */
  status: string;
  action: SearchTermAction;
  reason: string;
}

export interface GoogleKeyword extends GoogleMetrics {
  id: string;
  text: string;
  match: string;
  /** 1–10, null when Google hasn't rated it. */
  quality: number | null;
  status: string;
  ad_group: string | null;
  note: string | null;
}

export interface GoogleAdGroup extends GoogleMetrics {
  id: string;
  name: string;
  status: string;
  campaign: string | null;
}

export interface GoogleSegment extends GoogleMetrics {
  key: string;
  label: string;
  /** Results per rupee against the average (1 = average), pulled towards 1 when data is thin. */
  index: number;
  verdict: 'strong' | 'average' | 'weak' | 'thin';
  /** States only: real store orders from there (all channels), for comparison. */
  store_orders?: number;
}

export interface GoogleCampaignReach {
  id: string;
  name: string;
  channel: string | null;
  bidding: string | null;
  spend: number;
  conversions: number;
  /** Shares 0–1 of the searches the ads could have shown on; null for campaigns without search. */
  shown: number | null;
  lost_budget: number | null;
  lost_rank: number | null;
  advice: string | null;
}

export interface GoogleConversionAction {
  id: string;
  name: string;
  status: string;
  category: string;
  type: string;
  primary: boolean;
  /** All conversions it recorded in the last 30 days. */
  recent: number;
}

export interface GoogleCheck {
  ok: boolean;
  label: string;
  /** What to do when it isn't ok. */
  fix: string | null;
}

export interface GoogleInsights {
  synced_at: string | null;
  error: string | null;
  /** Reports Google refused (kept so one problem doesn't hide the rest). */
  partial_errors: string[];
  from: string | null;
  to: string | null;
  /** Results are compared on conversions when there are enough, else clicks. */
  goal: 'conversions' | 'clicks';
  totals: GoogleMetrics;
  checks: GoogleCheck[];
  search_terms: GoogleSearchTerm[];
  /** Search terms to paste as negative keywords. */
  negatives: string[];
  /** Money spent on searches marked Block it. */
  wasted: number;
  keywords: GoogleKeyword[];
  ad_groups: GoogleAdGroup[];
  splits: Record<GoogleSplit, GoogleSegment[]>;
  campaigns: GoogleCampaignReach[];
  conversion_actions: GoogleConversionAction[];
  /** Short plain-words to-dos, the most valuable first. */
  tips: string[];
}

// The Ads → Analysis screen: both ad platforms together, worked out in code (no AI needed).
import type { AdPlatform, AdVerdict } from './marketing.ts';

export type KpiFormat = 'money' | 'pct' | 'num' | 'x';

export interface AnalyticsKpi {
  key: string;
  label: string;
  value: number | null;
  prev: number | null;
  /** value / prev - 1, or null when there is nothing to compare. */
  change: number | null;
  /** Which way is good. */
  better: 'up' | 'down' | 'none';
  format: KpiFormat;
  /** One point a day across the period. */
  spark: (number | null)[];
  hint: string;
}

export interface AnalyticsDay {
  date: string;
  meta_spend: number;
  google_spend: number;
  ad_orders: number;
  ad_revenue: number;
  /** Every sold order that day, from any source. */
  all_orders: number;
  all_revenue: number;
  clicks: number;
  impressions: number;
  /** 7-day averages, so the trend reads through daily noise. */
  spend_avg: number | null;
  orders_avg: number | null;
}

export const DIAGNOSES = ['scale', 'keep', 'tired', 'fix_creative', 'fix_page', 'stop', 'too_early', 'untracked'] as const;
export type Diagnosis = (typeof DIAGNOSES)[number];
export const DIAGNOSIS_LABELS: Record<Diagnosis, string> = {
  scale: 'Working: give it more',
  keep: 'Keep running',
  tired: 'Getting tired',
  fix_creative: 'Change the picture',
  fix_page: 'Clicks, no sales',
  stop: 'Stop it',
  too_early: 'Too early to tell',
  untracked: "Can't see its sales",
};
/** good | watch | bad: drives the badge colour (with the label, never colour alone). */
export const DIAGNOSIS_TONE: Record<Diagnosis, 'good' | 'watch' | 'bad' | 'neutral'> = {
  scale: 'good',
  keep: 'good',
  tired: 'watch',
  fix_creative: 'watch',
  fix_page: 'watch',
  stop: 'bad',
  too_early: 'neutral',
  untracked: 'neutral',
};

export interface AdScore {
  platform: AdPlatform;
  id: string;
  level: 'campaign' | 'ad';
  name: string;
  campaign: string | null;
  status: string | null;
  thumbnail_url: string | null;
  spend: number;
  impressions: number;
  clicks: number;
  add_to_cart: number;
  platform_purchases: number;
  store_orders: number;
  store_revenue: number;
  ctr: number | null;
  /** 90% range for the click rate: a small ad's rate is a guess, a big one's is firm. */
  ctr_low: number | null;
  ctr_high: number | null;
  cpc: number | null;
  cpm: number | null;
  cpa: number | null;
  roas: number | null;
  /** Times each person saw it (Meta only). */
  frequency: number | null;
  /** Click rate in the second half of its days against the first half (-0.4 = down 40%). */
  ctr_drift: number | null;
  verdict: AdVerdict | null;
  diagnosis: Diagnosis;
  why: string;
  /** Spend per day, for a small sparkline. */
  spark: number[];
}

export interface PlatformSummary {
  platform: AdPlatform;
  connected: boolean;
  spend: number;
  impressions: number;
  clicks: number;
  add_to_cart: number;
  checkouts: number;
  platform_purchases: number;
  platform_value: number;
  store_orders: number;
  store_revenue: number;
}

export interface FunnelStep {
  key: string;
  label: string;
  meta: number;
  google: number;
}

export interface ShareRow {
  key: string;
  label: string;
  orders: number;
  revenue: number;
  prev_orders: number;
  prev_revenue: number;
  change: number | null;
}

export interface WeekdayRow {
  day: string;
  orders_share: number;
  spend_share: number;
  orders: number;
  spend: number;
}

export interface SegmentRow {
  label: string;
  spend: number;
  clicks: number;
  purchases: number;
  cost_per_purchase: number | null;
}

export interface Anomaly {
  date: string;
  what: string;
  tone: 'good' | 'bad';
}

export interface Finding {
  tone: 'good' | 'bad' | 'info';
  /** Higher shows first. */
  weight: number;
  title: string;
  detail: string;
}

export interface SpendLink {
  /** Days between spending and the orders it lines up with best (0 = same day). */
  lag: number;
  /** Pearson r between daily spend and daily orders, -1..1. */
  r: number;
  strength: 'none' | 'weak' | 'moderate' | 'strong';
  days: number;
}

export interface AdAnalytics {
  from: string;
  to: string;
  prev_from: string;
  prev_to: string;
  target_cpa: number;
  break_even_cpa: number | null;
  kpis: AnalyticsKpi[];
  days: AnalyticsDay[];
  platforms: PlatformSummary[];
  funnel: FunnelStep[];
  campaigns: AdScore[];
  ads: AdScore[];
  /** Share of sold website orders the ads could be tied to (tracked links or codes). */
  tracked_share: number | null;
  spend_link: SpendLink | null;
  /** Website orders per week, from a straight line through the period (null when too short). */
  orders_trend_per_week: number | null;
  anomalies: Anomaly[];
  buyers: {
    weekdays: WeekdayRow[];
    /** [weekday 0 = Monday][hour 0-23] sold orders, India time. */
    heat: number[][];
    products: ShareRow[];
    places: ShareRow[];
    returning_share: number | null;
    prev_returning_share: number | null;
    aov: number | null;
    prev_aov: number | null;
    audience: SegmentRow[];
  };
  findings: Finding[];
}

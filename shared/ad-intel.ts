// Ads → Insights: performance by day/week/month/quarter/year, who responds on each platform,
// where buyers of each income level are, and test suggestions worked out from all of it.
import type { AdGender } from './audience.ts';
import type { PlanPincode, PlanState, PlanTier } from './google-plan.ts';
import type { AdPlatform } from './marketing.ts';

export const GRAINS = ['day', 'week', 'month', 'quarter', 'year'] as const;
export type Grain = (typeof GRAINS)[number];
export const GRAIN_LABELS: Record<Grain, string> = { day: 'Daily', week: 'Weekly', month: 'Monthly', quarter: 'Quarterly', year: 'Yearly' };

export interface PerfNumbers {
  spend: number;
  impressions: number;
  clicks: number;
  landing_views: number;
  video_views: number;
  engagements: number;
  add_to_cart: number;
  checkouts: number;
  /** As the platform counts them. */
  purchases: number;
  /** Store orders tied to the ads by link tags or discount code. */
  orders: number;
  revenue: number;
}

export interface PerfPeriod {
  /** First day of the period (YYYY-MM-DD). */
  start: string;
  end: string;
  label: string;
  /** Still running: its totals will grow. */
  partial: boolean;
  meta: PerfNumbers;
  google: PerfNumbers;
  /** Every sold order, from any source. */
  all_orders: number;
  all_revenue: number;
}

export interface Performance {
  grain: Grain;
  periods: PerfPeriod[];
  /** One entry a day for the last year, for the calendar. */
  calendar: { date: string; spend: number; orders: number; ad_orders: number }[];
  first_ad_day: string | null;
}

// ---------- audience ----------

export interface SplitRow {
  label: string;
  spend: number;
  impressions: number;
  clicks: number;
  add_to_cart: number;
  purchases: number;
}
/** Meta by month, age and gender. */
export interface PeopleRow extends SplitRow {
  month: string;
  age: string;
  gender: string;
}

export const AUDIENCE_RANGES = [3, 6, 12, 0] as const;

export interface AudienceIntel {
  months: number;
  meta: { people: PeopleRow[]; placement: SplitRow[]; device: SplitRow[]; region: SplitRow[]; hour: SplitRow[]; synced_at: string | null; error: string | null };
  /** Google's last 90 days; Google counts conversions, not add-to-carts. */
  google: { age: SplitRow[]; gender: SplitRow[]; income: SplitRow[]; device: SplitRow[]; region: SplitRow[]; hour: SplitRow[]; weekday: SplitRow[]; synced_at: string | null };
  /** Sold store orders by hour of the day, India time. */
  store_hours: number[];
  patterns: string[];
}

// ---------- map ----------

export interface IncomeMap {
  since: string;
  states: PlanState[];
  pincodes: PlanPincode[];
  tiers: PlanTier[];
  orders: number;
  /** Orders that carry a usable pincode. */
  with_pincode: number;
}

// ---------- test suggestions ----------

export type IdeaConfidence = 'strong' | 'some' | 'thin';
export const IDEA_CONFIDENCE_LABELS: Record<IdeaConfidence, string> = { strong: 'Good evidence', some: 'Some evidence', thin: 'A hunch to check' };

export interface TestIdea {
  id: string;
  title: string;
  /** The numbers behind it. */
  why: string;
  /** What to run. */
  plan: string;
  /** How to judge it. */
  success: string;
  platform: AdPlatform;
  confidence: IdeaConfidence;
  audience: { age_min: number; age_max: number; gender: AdGender; states: string[] };
  /** Creative angles to put against each other. */
  angles: string[];
  /** Rupees per creative per day, and for how many days. */
  daily_budget: number;
  days: number;
  total: number;
  /** A screen to act on instead of the usual new-test form. */
  link: string | null;
}

export interface IdeaList {
  ideas: TestIdea[];
  /** Rupees a click has cost lately (what the budgets are worked out from). */
  cpc: number;
  cpc_measured: boolean;
  claude: { at: string; ideas: TestIdea[] } | null;
  claude_ready: boolean;
}

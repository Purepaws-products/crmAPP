// Who buys: Meta's results split by age, gender, state and placement over the whole ad history,
// next to where the store's real orders went. Feeds new creative tests, Claude's analysis and posts.

export const AD_GENDERS = ['all', 'men', 'women'] as const;
export type AdGender = (typeof AD_GENDERS)[number];
export const AD_GENDER_LABELS: Record<AdGender, string> = { all: 'Everyone', men: 'Men', women: 'Women' };

/** What "a result" means here: the strongest action there is enough of to compare groups on. */
export type AudienceGoal = 'purchases' | 'add_to_cart' | 'clicks';
export const AUDIENCE_GOAL_LABELS: Record<AudienceGoal, string> = { purchases: 'purchases', add_to_cart: 'add-to-carts', clicks: 'clicks' };

export type SegmentVerdict = 'strong' | 'average' | 'weak' | 'thin';
export const SEGMENT_VERDICT_LABELS: Record<SegmentVerdict, string> = { strong: 'Stronger', average: 'Average', weak: 'Weaker', thin: 'Too little data' };

export interface AudienceSegment {
  key: string;
  label: string;
  spend: number;
  clicks: number;
  add_to_cart: number;
  purchases: number;
  /** Count of the profile's goal. */
  results: number;
  cost_per_result: number | null;
  /** Results per rupee against the average of all groups (1 = average), pulled towards 1 when data is thin. */
  index: number;
  verdict: SegmentVerdict;
}

/** A state: real store orders, next to what Meta spent there (Meta doesn't split purchases by state). */
export interface AudienceState {
  name: string;
  orders: number;
  customers: number;
  repeat_customers: number;
  revenue: number;
  ad_spend: number;
  ad_clicks: number;
}

export interface AudienceSuggestion {
  age_min: number;
  age_max: number;
  gender: AdGender;
  /** State names; empty means all India. */
  states: string[];
  /** strong: judged on purchases; some: on add-to-carts; thin: on clicks or store orders only. */
  confidence: 'strong' | 'some' | 'thin';
  reasons: string[];
}

export interface AudienceProfile {
  /** Months of ad history read, e.g. 2024-01 to 2026-12. */
  from: string | null;
  to: string | null;
  synced_at: string | null;
  error: string | null;
  goal: AudienceGoal | null;
  goal_total: number;
  /** What Meta recorded over the whole history, to spot missing tracking. */
  meta_totals: { clicks: number; add_to_cart: number; purchases: number };
  spend: number;
  ages: AudienceSegment[];
  genders: AudienceSegment[];
  groups: AudienceSegment[];
  placements: AudienceSegment[];
  states: AudienceState[];
  cities: { name: string; orders: number }[];
  buyers: { orders: number; customers: number; repeat_customers: number; since: string | null };
  suggestion: AudienceSuggestion | null;
}

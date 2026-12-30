// The Google Ads planner: why Google isn't selling, who buys and where, and the settings the app
// picks for the next ad from real orders. Built in server/google-plan.ts, shown on Ads → Google.
import type { AdGender } from './audience.ts';
import type { GoogleIncome, GooglePlace } from './google-tests.ts';

// ---------- areas by income ----------

export const AREA_TIERS = ['high', 'mid', 'low'] as const;
export type AreaTier = (typeof AREA_TIERS)[number];
export type AreaTierOrUnset = AreaTier | 'unset';
export const AREA_TIER_LABELS: Record<AreaTierOrUnset, string> = { high: 'High income', mid: 'Mid income', low: 'Low income', unset: 'Not sorted yet' };

/**
 * A starting guess for well-known pincodes. India publishes no income figure per pincode, so these
 * are area estimates, shown as such, and the owner's own choice always wins. No pincode is guessed
 * to be low income: only the owner sets that.
 */
export const AREA_ESTIMATES: Record<string, { area: string; tier: AreaTier }> = {
  // Bengaluru
  560001: { area: 'MG Road, Bengaluru', tier: 'high' }, 560008: { area: 'Ulsoor, Bengaluru', tier: 'high' }, 560025: { area: 'Richmond Town, Bengaluru', tier: 'high' },
  560034: { area: 'Koramangala, Bengaluru', tier: 'high' }, 560038: { area: 'Indiranagar, Bengaluru', tier: 'high' }, 560095: { area: 'Koramangala, Bengaluru', tier: 'high' },
  560102: { area: 'HSR Layout, Bengaluru', tier: 'high' }, 560103: { area: 'Bellandur, Bengaluru', tier: 'high' }, 560066: { area: 'Whitefield, Bengaluru', tier: 'high' },
  560037: { area: 'Marathahalli, Bengaluru', tier: 'mid' }, 560068: { area: 'Bommanahalli, Bengaluru', tier: 'mid' }, 560076: { area: 'Bannerghatta Road, Bengaluru', tier: 'mid' }, 560100: { area: 'Electronic City, Bengaluru', tier: 'mid' },
  // Mumbai
  400005: { area: 'Colaba, Mumbai', tier: 'high' }, 400006: { area: 'Malabar Hill, Mumbai', tier: 'high' }, 400013: { area: 'Lower Parel, Mumbai', tier: 'high' }, 400018: { area: 'Worli, Mumbai', tier: 'high' },
  400026: { area: 'Peddar Road, Mumbai', tier: 'high' }, 400049: { area: 'Juhu, Mumbai', tier: 'high' }, 400050: { area: 'Bandra West, Mumbai', tier: 'high' }, 400052: { area: 'Khar, Mumbai', tier: 'high' }, 400076: { area: 'Powai, Mumbai', tier: 'high' },
  // Delhi NCR
  110003: { area: 'Lodhi Road, Delhi', tier: 'high' }, 110016: { area: 'Hauz Khas, Delhi', tier: 'high' }, 110017: { area: 'Malviya Nagar and Saket, Delhi', tier: 'high' }, 110021: { area: 'Chanakyapuri, Delhi', tier: 'high' },
  110048: { area: 'Greater Kailash, Delhi', tier: 'high' }, 110057: { area: 'Vasant Vihar, Delhi', tier: 'high' }, 122002: { area: 'DLF, Gurugram', tier: 'high' },
  // Chennai
  600004: { area: 'Mylapore, Chennai', tier: 'high' }, 600006: { area: 'Thousand Lights, Chennai', tier: 'high' }, 600018: { area: 'Teynampet, Chennai', tier: 'high' }, 600020: { area: 'Adyar, Chennai', tier: 'high' },
  600034: { area: 'Nungambakkam, Chennai', tier: 'high' }, 600041: { area: 'Thiruvanmiyur, Chennai', tier: 'high' }, 600042: { area: 'Velachery, Chennai', tier: 'mid' },
  // Hyderabad
  500033: { area: 'Jubilee Hills, Hyderabad', tier: 'high' }, 500034: { area: 'Banjara Hills, Hyderabad', tier: 'high' }, 500032: { area: 'Gachibowli, Hyderabad', tier: 'high' }, 500081: { area: 'Madhapur, Hyderabad', tier: 'high' },
  500072: { area: 'Kukatpally, Hyderabad', tier: 'mid' },
  // Kochi
  682011: { area: 'MG Road, Kochi', tier: 'high' }, 682016: { area: 'Ernakulam South, Kochi', tier: 'high' }, 682020: { area: 'Kadavanthra, Kochi', tier: 'high' }, 682036: { area: 'Panampilly Nagar, Kochi', tier: 'high' },
  682030: { area: 'Kakkanad, Kochi', tier: 'mid' }, 682024: { area: 'Edappally, Kochi', tier: 'mid' }, 682025: { area: 'Palarivattom, Kochi', tier: 'mid' }, 682019: { area: 'Vyttila, Kochi', tier: 'mid' },
  // Pune
  411001: { area: 'Camp, Pune', tier: 'high' }, 411045: { area: 'Baner, Pune', tier: 'high' }, 411014: { area: 'Viman Nagar, Pune', tier: 'high' },
};

// ---------- who buys ----------

export interface PlanProduct {
  name: string;
  orders: number;
  units: number;
  revenue: number;
  /** Share of all product sales, 0–1. */
  share: number;
}

export interface PlanPincode {
  pincode: string;
  area: string | null;
  state: string | null;
  orders: number;
  customers: number;
  revenue: number;
  /** Average order. */
  aov: number;
  tier: AreaTierOrUnset;
  /** Where the tier came from. */
  tier_by: 'you' | 'estimate' | null;
  /** Roughly where it is; null when the pincode isn't on India Post's list. */
  lat: number | null;
  lng: number | null;
}

/** One state on the map, by the name on the map. */
export interface PlanState {
  name: string;
  orders: number;
  customers: number;
  repeat_customers: number;
  revenue: number;
  aov: number;
  top_product: string | null;
  /** What Meta spent there, over its whole history. */
  meta_spend: number;
  /** Orders the store traced to a Meta ad. */
  meta_orders: number;
}

export interface PlanTier {
  tier: AreaTierOrUnset;
  orders: number;
  customers: number;
  revenue: number;
  aov: number;
  repeat_customers: number;
}

export interface PlanShare {
  label: string;
  value: number;
  share: number;
}

export interface GoogleBuyers {
  since: string;
  orders: number;
  customers: number;
  revenue: number;
  products: PlanProduct[];
  states: PlanShare[];
  /** States with orders or ad money, for the map. */
  map: PlanState[];
  cities: PlanShare[];
  pincodes: PlanPincode[];
  tiers: PlanTier[];
  /** Orders by hour of the day in India, 0–23. */
  hours: number[];
  /** Ages and genders of buyers from Meta's ad results: orders carry neither. Empty until there are enough. */
  ages: PlanShare[];
  genders: PlanShare[];
  people_from: 'purchases' | 'add_to_cart' | null;
  people_total: number;
}

// ---------- why Google isn't selling ----------

export type PurchaseTracking = 'unknown' | 'missing' | 'secondary' | 'silent' | 'ready';

export interface PlanFinding {
  id: string;
  /** stop: orders can't come until it is fixed; fix: costs money; info: worth knowing; ok: fine. */
  level: 'stop' | 'fix' | 'info' | 'ok';
  title: string;
  detail: string;
  /** What to do, step by step. */
  steps: string[];
  action: 'build' | 'block' | 'confirm_purchase' | 'guide' | 'pincodes' | null;
}

export interface PlanPlatform {
  spend: number;
  clicks: number;
  orders: number;
  revenue: number;
  /** Days with any spend. */
  days: number;
}

export interface PlanMath {
  /** What an average order leaves to pay for ads. */
  break_even: number | null;
  aov: number | null;
  /** Orders per click, and where that comes from. */
  rate: number;
  rate_from: 'google' | 'meta' | 'guess';
  /** The most a click can cost without losing money. */
  affordable_cpc: number | null;
  google_cpc: number | null;
}

// ---------- the settings the app picks ----------

export type PlanWhere = 'india' | 'states' | 'pincodes';

export interface PlanChoice<T> {
  value: T;
  why: string;
  /** data: from your orders or ads; rule: Google's advice or a safe default until there is data. */
  from: 'data' | 'rule';
}

export interface GooglePlanSettings {
  goal: PlanChoice<'sales' | 'clicks'>;
  target_cpa: PlanChoice<number | null>;
  max_cpc: PlanChoice<number>;
  daily_budget: PlanChoice<number>;
  days: PlanChoice<number>;
  where: PlanChoice<PlanWhere>;
  states: string[];
  pincodes: string[];
  ages: PlanChoice<{ min: number; max: number }>;
  gender: PlanChoice<AdGender>;
  skip_incomes: PlanChoice<GoogleIncome[]>;
  keywords: PlanChoice<string[]>;
  negatives: PlanChoice<string[]>;
  lead_product: PlanChoice<string | null>;
  link: string;
  min_daily: number;
}

export interface PlanStep {
  id: string;
  label: string;
  done: boolean;
  /** Which screen or place finishes it. */
  go: 'guide' | 'buyers' | 'build' | 'results' | null;
}

export interface GooglePlan {
  synced_at: string | null;
  tracking: PurchaseTracking;
  purchase_confirmed: boolean;
  /** 0–100, how ready the account is to sell. */
  ready: number;
  steps: PlanStep[];
  findings: PlanFinding[];
  versus: { google: PlanPlatform; meta: PlanPlatform; days: number };
  math: PlanMath;
  buyers: GoogleBuyers;
  settings: GooglePlanSettings;
  /** Searches ready to block in one press. */
  block: { terms: string[]; wasted: number };
}

/** What the owner changed before pressing Build. Missing: the app's choice. */
export interface GooglePlanDraftInput {
  goal?: 'sales' | 'clicks';
  where?: PlanWhere;
  daily_budget?: number;
  days?: number;
}

export type ResolvedPlaces = { places: GooglePlace[]; missing: string[] };

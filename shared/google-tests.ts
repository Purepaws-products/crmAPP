// Google creative tests, two kinds, each judged on store orders matched by its ad id. Built in the
// CRM, created in Google paused, started by the owner. Test mode may pause losing ads, never more.
//  - search: one Search campaign, one ad group, the same keywords, one responsive search ad per
//    variant, rotating evenly on manual cost-per-click bids (text only).
//  - picture: Demand Gen picture ads (YouTube, Discover, Gmail feeds), one campaign with its own
//    budget per variant (like Meta's ad sets), the same audience; each has its own picture.

import type { AdTestStatus } from './ad-tests.ts';
import type { AdVerdict } from './marketing.ts';
import type { AdGender } from './audience.ts';

export const GOOGLE_TEST_STATUS_LABELS: Record<AdTestStatus, string> = {
  draft: 'Draft',
  created: 'Ready in Google (paused)',
  running: 'Running',
  stopped: 'Stopped',
  finished: 'Finished',
};

/** A place the ads show in: Google's geo target constant id. */
export interface GooglePlace {
  id: string;
  name: string;
}
export const GOOGLE_INDIA: GooglePlace = { id: '2356', name: 'India' };

export type GoogleTestKind = 'search' | 'picture';
export const GOOGLE_TEST_KIND_LABELS: Record<GoogleTestKind, string> = { search: 'Search ads (text)', picture: 'Picture ads (YouTube, Discover, Gmail)' };

/** Google's income groups (estimated by Google, India included), as the API names them. */
export const GOOGLE_INCOMES = {
  INCOME_RANGE_90_UP: 'Top 10%',
  INCOME_RANGE_80_90: '11–20%',
  INCOME_RANGE_70_80: '21–30%',
  INCOME_RANGE_60_70: '31–40%',
  INCOME_RANGE_50_60: '41–50%',
  INCOME_RANGE_0_50: 'Lower 50%',
} as const;
export type GoogleIncome = keyof typeof GOOGLE_INCOMES;

/** clicks: a fixed price per click; sales: Google bids for the people most likely to order (needs purchase tracking). */
export type GoogleBidding = 'clicks' | 'sales';

export interface GoogleTestInput {
  name: string;
  /** Search tests: missing means clicks. */
  bidding?: GoogleBidding;
  /** Sales bidding: the most to pay for an order on average, once there are enough orders. */
  target_cpa?: number | null;
  /** Words that keep the ads away (dog, recipe...), as negative keywords. */
  negatives?: string[];
  /** Income groups left out. "Unknown" is always kept. */
  skip_incomes?: GoogleIncome[];
  /** Missing on tests made before picture tests: search. */
  kind?: GoogleTestKind;
  /** Rupees a day: search, for the whole test (the ads share it); picture, for each ad (its own campaign). */
  daily_budget: number;
  /** Most it pays for one click, in rupees (picture tests: a cap on Google's automatic bids). */
  max_cpc: number;
  /** Picture tests: the logo shown with every ad (a Google image asset), and the name beside it. */
  logo_asset?: string | null;
  logo_url?: string | null;
  business_name?: string;
  days: number;
  start_date: string; // YYYY-MM-DD (India)
  locations: GooglePlace[];
  /** Who sees the ads: Google's age groups outside this range, and the other gender, are left out. Missing: everyone. */
  age_min?: number;
  age_max?: number;
  gender?: AdGender;
  /** Phrase-match keywords every ad shares. */
  keywords: string[];
  /** The shop page the ads send people to. */
  link: string;
  /** Discount code for this test (lower case), counted for its campaign. */
  coupon_code: string | null;
}

/** One responsive search ad: Google mixes the headlines and descriptions it is given. */
export interface GoogleAdInput {
  label: string;
  /** Picture tests: Google image assets cut from one upload, wide (1.91:1) and square, and a preview. */
  image_landscape?: string | null;
  image_square?: string | null;
  image_url?: string | null;
  /** Where the picture came from, when it was the content studio. */
  content_post_id?: number | null;
  headlines: string[];
  descriptions: string[];
  /** The two optional words shown after the domain: kochinjerkycompany.com/path1/path2. */
  path1: string | null;
  path2: string | null;
  /** Overrides the test's link for this ad. */
  link: string | null;
}

export interface GoogleTestAd extends GoogleAdInput {
  id: number;
  ad_id: string | null;
  /** The campaign and ad group the ad is in (picture tests: its own). */
  campaign_id: string | null;
  ad_group_id: string | null;
  /** Google's review: APPROVED, APPROVED_LIMITED, DISAPPROVED, or null before review. */
  approval: string | null;
  paused_reason: string | null;
  // Results since the test started.
  spend: number;
  impressions: number;
  clicks: number;
  conversions: number;
  store_orders: number;
  store_revenue: number;
  verdict: AdVerdict | null;
}

export interface GoogleTest extends GoogleTestInput {
  id: number;
  status: AdTestStatus;
  campaign_id: string | null;
  ad_group_id: string | null;
  /** Last day it runs (India), set when created in Google. */
  end_date: string | null;
  autopilot: boolean;
  created_at: string;
  started_at: string | null;
  /** Last error from Google while creating or changing it. */
  error: string | null;
  ads: GoogleTestAd[];
}

/** Google's age groups, as the API names them. */
export const GOOGLE_AGES = [
  { type: 'AGE_RANGE_18_24', lo: 18, hi: 24 },
  { type: 'AGE_RANGE_25_34', lo: 25, hi: 34 },
  { type: 'AGE_RANGE_35_44', lo: 35, hi: 44 },
  { type: 'AGE_RANGE_45_54', lo: 45, hi: 54 },
  { type: 'AGE_RANGE_55_64', lo: 55, hi: 64 },
  { type: 'AGE_RANGE_65_UP', lo: 65, hi: 120 },
] as const;

/** The age groups a range leaves out: a group is kept when any of it is inside the range. */
export const excludedAges = (min = 18, max = 65) => GOOGLE_AGES.filter((g) => g.hi < min || g.lo > max).map((g) => g.type);

/** Starting points for a new test, from the Google details and the store's buyers. */
export interface GoogleTestSuggestions {
  keywords: string[];
  locations: GooglePlace[];
  /** Who buys, when known well enough to narrow (else null: everyone). */
  audience: { age_min: number; age_max: number; gender: AdGender; reasons: string[] } | null;
  /** Search terms that brought conversions, as headline ideas. */
  phrases: string[];
  /** The smallest daily budget Google has accepted per kind of test (learned when it refused less). */
  min_daily?: Record<GoogleTestKind, number | null>;
}

export const GOOGLE_LIMITS = {
  headline: 30,
  description: 90,
  path: 15,
  minHeadlines: 3,
  maxHeadlines: 15,
  minDescriptions: 2,
  maxDescriptions: 4,
  maxKeywords: 50,
  maxNegatives: 100,
  keyword: 80,
  minAds: 2,
  maxAds: 5,
  // Picture (Demand Gen) ads.
  pictureHeadline: 40,
  pictureDescription: 90,
  maxPictureHeadlines: 5,
  maxPictureDescriptions: 5,
  businessName: 25,
} as const;

/** The two cuts Google needs from each picture, and the logo, in pixels. */
export const GOOGLE_IMAGE_SIZES = { landscape: [1200, 628], square: [1200, 1200], logo: [1200, 1200] } as const;
export type GoogleImageKind = keyof typeof GOOGLE_IMAGE_SIZES;

/** Rupees a day per ad at least, or Google can't show each enough to compare. */
export const GOOGLE_MIN_DAILY_PER_AD = 100;
export const GOOGLE_MAX_CPC = 200;

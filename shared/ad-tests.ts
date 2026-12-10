// Creative tests: the same audience and budget, several creatives, each in its own ad set so Meta
// can't starve one, judged on store orders. Built in the CRM, created in Meta paused, started by
// the owner. An optional test mode (autopilot) may pause losing ad sets on its own, never more.

import type { AdGender } from './audience.ts';

export const TEST_STATUSES = ['draft', 'created', 'running', 'stopped', 'finished'] as const;
export type AdTestStatus = (typeof TEST_STATUSES)[number];
export const TEST_STATUS_LABELS: Record<AdTestStatus, string> = {
  draft: 'Draft',
  created: 'Ready in Meta (paused)',
  running: 'Running',
  stopped: 'Stopped',
  finished: 'Finished',
};

/** What Meta optimises delivery for: purchases need enough of them; add-to-cart learns faster. */
export const OPTIMIZE_FOR = ['PURCHASE', 'ADD_TO_CART'] as const;
export type OptimizeFor = (typeof OPTIMIZE_FOR)[number];

export interface GeoPick {
  /** Meta's location key. */
  key: string;
  type: 'region' | 'city' | 'country';
  name: string;
  /** Cities: radius in km around it. */
  radius_km?: number;
}

export interface AdTestInput {
  name: string;
  /** Rupees per creative per day. */
  daily_budget: number;
  days: number;
  start_date: string; // YYYY-MM-DD (India)
  age_min: number;
  age_max: number;
  /** Missing on tests made before this setting: everyone. */
  gender?: AdGender;
  locations: GeoPick[];
  optimize_for: OptimizeFor;
  page_id: string;
  instagram_id: string | null;
  pixel_id: string;
  /** The shop page the ads send people to. */
  link: string;
  /** Discount code for this test (lower case), counted for its campaign. */
  coupon_code: string | null;
}

/** Where a creative comes from: an uploaded image now; the content module later. */
export type CreativeSource = 'image' | 'page_post' | 'content';

export interface AdVariantInput {
  label: string;
  source: CreativeSource;
  /** image: Meta's image hash and a preview URL. */
  image_hash: string | null;
  image_url: string | null;
  /** page_post: the Facebook post id (pageid_postid). */
  post_id: string | null;
  /** The ad's text (image ads). */
  primary_text: string;
  headline: string;
  description: string | null;
  /** Overrides the test's link for this creative. */
  link: string | null;
  /** content: the studio post it came from. */
  content_post_id?: number | null;
}

/** The words of a creative, which can be changed until it is in Meta. */
export type AdVariantWords = Pick<AdVariantInput, 'label' | 'primary_text' | 'headline' | 'description'>;

export interface AdVariant extends AdVariantInput {
  id: number;
  adset_id: string | null;
  ad_id: string | null;
  creative_id: string | null;
  /** Paused by the owner or by test mode, and why. */
  paused_reason: string | null;
  // Results since the test started (filled in on read).
  spend: number;
  link_clicks: number;
  add_to_cart: number;
  store_orders: number;
  store_revenue: number;
  verdict: import('./marketing.ts').AdVerdict | null;
}

export interface AdTest extends AdTestInput {
  id: number;
  status: AdTestStatus;
  campaign_id: string | null;
  /** Last day it runs (India), set when created in Meta. */
  end_date: string | null;
  autopilot: boolean;
  created_at: string;
  started_at: string | null;
  /** Last error from Meta while creating or changing it. */
  error: string | null;
  variants: AdVariant[];
}

export interface AdAction {
  id: number;
  test_id: number | null;
  at: string;
  /** Who: the owner in the app, or test mode. */
  by: 'owner' | 'autopilot';
  action: string;
  object_id: string | null;
  detail: string;
  ok: boolean;
}

export interface MetaAssets {
  pages: { id: string; name: string; instagram_id: string | null; instagram_name: string | null }[];
  pixels: { id: string; name: string }[];
}

export const MIN_DAILY_PER_CREATIVE = 100;
/** The app never lets a test spend more than this a day in total. */
export const MAX_DAILY_TOTAL = 5000;

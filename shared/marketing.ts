// Marketing: ad platforms (Meta now, Google later) and where store orders came from.

export const AD_PLATFORMS = ['meta', 'google'] as const;
export type AdPlatform = (typeof AD_PLATFORMS)[number];

export const AD_LEVELS = ['campaign', 'adset', 'ad'] as const;
export type AdLevel = (typeof AD_LEVELS)[number];

/** Where a website order came from, worked out from WooCommerce's order attribution. */
export const ORDER_CHANNELS = ['meta_ads', 'meta_organic', 'google_ads', 'google_organic', 'email', 'whatsapp', 'referral', 'direct', 'other', 'unknown'] as const;
export type OrderAttrChannel = (typeof ORDER_CHANNELS)[number];

export const ORDER_CHANNEL_LABELS: Record<OrderAttrChannel, string> = {
  meta_ads: 'Meta ads',
  meta_organic: 'Facebook / Instagram (not ads)',
  google_ads: 'Google ads',
  google_organic: 'Google search',
  email: 'Email',
  whatsapp: 'WhatsApp',
  referral: 'Other websites',
  direct: 'Typed in / direct',
  other: 'Other',
  unknown: 'Not recorded',
};

/** Spend and results over a period, for any row (account, campaign, ad set, ad, day). */
export interface AdMetrics {
  spend: number;
  impressions: number;
  reach: number;
  link_clicks: number;
  /** Purchases and their value as Meta reports them (Meta's own attribution). */
  platform_purchases: number;
  platform_value: number;
  add_to_cart: number;
  checkouts: number;
  /** Paid (or COD) store orders whose attribution points at this row. */
  store_orders: number;
  store_revenue: number;
}

export interface AdRow extends AdMetrics {
  id: string;
  level: AdLevel;
  name: string;
  status: string | null;
  daily_budget: number | null;
  objective: string | null;
  thumbnail_url: string | null;
  headline: string | null;
  body: string | null;
  children: AdRow[];
  /** The ad's link carries our URL tags, so its store orders can be counted (any child, for a campaign). */
  tracked: boolean;
  /** Campaigns only: the discount code given to it, and the orders that used it. */
  coupon_code: string | null;
  coupon_orders: number;
  /** Last day it spent anything (any period). */
  last_spend: string | null;
  verdict: AdVerdict | null;
}

/** Keep, test or drop: judged on store orders against the cost-per-order goal. */
export const VERDICTS = ['winner', 'keep', 'testing', 'drop', 'untracked'] as const;
export type Verdict = (typeof VERDICTS)[number];
export const VERDICT_LABELS: Record<Verdict, string> = {
  winner: 'Winner',
  keep: 'Keep',
  testing: 'Too early',
  drop: 'Drop',
  untracked: 'Not tracked',
};

export interface AdVerdict {
  verdict: Verdict;
  /** One line in plain words: why. */
  reason: string;
  cost_per_order: number | null;
}

/** The owner's numbers for judging ads. */
export interface MarketingSettings {
  /** The most to pay in ads for one order (the goal). */
  target_cpa: number;
  /** Making the product, as a share of its price (120 of 300 = 40). */
  product_cost_pct: number;
  /** Packing per order in rupees (label, covers, oxygen absorber, nitrogen). */
  packing_cost: number;
  /** Payment gateway fee on orders paid online, % of the order (Razorpay: 2% + 18% GST = 2.36). */
  payment_fee_pct: number;
  /** What the courier costs when the customer paid no shipping (free-shipping orders), in rupees. */
  free_ship_cost: number;
}

export const DEFAULT_MARKETING_SETTINGS: MarketingSettings = { target_cpa: 40, product_cost_pct: 40, packing_cost: 26.5, payment_fee_pct: 2.36, free_ship_cost: 0 };

/** What an order is worth, from the last 90 days of sales. */
export interface OrderEconomics extends MarketingSettings {
  orders_90d: number;
  /** Average order value, as the customer paid it. */
  aov: number | null;
  /** Average order without the shipping the customer paid (that goes to the courier). */
  product_aov: number | null;
  /** Share of orders paid online (the rest cash on delivery), and with free shipping. */
  prepaid_share: number;
  free_ship_share: number;
  /** Packing, payment fees and free-shipping courier cost, on an average order. */
  costs_per_order: number;
  /** What's left of an average order after product and order costs: the most an ad can cost and still break even. */
  break_even_cpa: number | null;
}

export interface AdAlert {
  ad_id: string;
  name: string;
  campaign: string;
  kind: 'no_orders' | 'cost_jump';
  message: string;
}

export interface StoreCoupon {
  code: string;
  amount: number;
  discount_type: string | null;
  free_shipping: boolean;
  usage_count: number;
  usage_limit: number | null;
  expires: string | null;
  description: string | null;
  status: string | null;
  active: boolean;
  /** e.g. "20% off + free shipping" */
  label: string;
}

/** Customer lists sent to Meta as Custom Audiences. */
export const AUDIENCE_KEYS = [
  'all_buyers',
  'repeat_buyers',
  'lapsed_buyers',
  'seg_champions',
  'seg_loyal',
  'seg_new',
  'seg_at_risk',
  'seg_one_time',
  'seg_lost',
] as const;
export type AudienceKey = (typeof AUDIENCE_KEYS)[number];
export const AUDIENCE_LABELS: Record<AudienceKey, string> = {
  all_buyers: 'All buyers',
  repeat_buyers: 'Repeat buyers (2+ orders)',
  lapsed_buyers: 'Lapsed buyers (no order in 90 days)',
  seg_champions: 'Segment: champions',
  seg_loyal: 'Segment: loyal',
  seg_new: 'Segment: new this month',
  seg_at_risk: 'Segment: slipping away',
  seg_one_time: 'Segment: tried once',
  seg_lost: 'Segment: gone quiet',
};

export interface AudienceStatus {
  key: AudienceKey;
  label: string;
  /** People on the list in the CRM now. */
  people: number;
  audience_id: string | null;
  /** How many were sent last time, and when. */
  sent: number | null;
  sent_at: string | null;
  /** All buyers only: the lookalike made from it. */
  lookalike_id: string | null;
}

/** Who gets the Monday ads report and alerts. */
export interface AdReportSettings {
  enabled: boolean;
  emails: string[];
  /** WhatsApp numbers, +91XXXXXXXXXX. */
  phones: string[];
  /** Also send overspend alerts as they appear. */
  alerts: boolean;
  /** The Monday of the last week reported. */
  last_sent_week: string | null;
}

/** The report settings plus whether each channel can send. */
export interface AdReportStatus extends AdReportSettings {
  email_ready: boolean;
  whatsapp_ready: boolean;
  /** Meta's review of the report template: APPROVED, PENDING, REJECTED, or null when not submitted. */
  whatsapp_template: string | null;
}

/** Claude's written read of the ads, saved until it is asked again. */
export interface MarketingAnalysis {
  at: string;
  from: string;
  to: string;
  text: string;
}

export interface MarketingDay {
  date: string;
  spend: number;
  platform_value: number;
  store_revenue: number;
  store_orders: number;
}

export interface ChannelShare {
  channel: OrderAttrChannel;
  orders: number;
  revenue: number;
}

export interface MetaAdsStatus {
  connected: boolean;
  /** Settings missing on the server, when not connected. */
  missing: string[];
  account_name: string | null;
  account_id: string | null;
  currency: string | null;
  last_sync_at: string | null;
  last_sync_error: string | null;
  running: boolean;
}

/** One past ad burst (a campaign's run) against store sales before it: did it move orders? */
export interface AdBurst {
  campaign_id: string;
  name: string;
  start: string;
  end: string;
  spend: number;
  link_clicks: number;
  /** Store orders and sales from the campaign's first day to 3 days after its last. */
  during_days: number;
  during_orders: number;
  during_revenue: number;
  /** The 14 days before it started. */
  before_days: number;
  before_orders: number;
  before_revenue: number;
  /** Another campaign was spending in the 14 days before, so the comparison is muddied. */
  overlaps: boolean;
}

export interface SalesWithAndWithoutAds {
  since: string;
  ad_days: number;
  ad_day_orders: number;
  ad_day_revenue: number;
  quiet_days: number;
  quiet_day_orders: number;
  quiet_day_revenue: number;
}

export interface MarketingOverview {
  from: string;
  to: string;
  platform: AdPlatform;
  /** The connection of the platform shown (Meta or Google). */
  meta: MetaAdsStatus;
  totals: AdMetrics;
  days: MarketingDay[];
  campaigns: AdRow[];
  channels: ChannelShare[];
  /** Website orders in the period, and how many have attribution recorded. */
  website_orders: number;
  attributed_orders: number;
  /** Meta ads orders whose UTM tags don't match any synced campaign or ad. */
  unmatched_meta_orders: number;
  unmatched_meta_revenue: number;
  /** All-time, from the store's full order history (independent of the period picked). */
  bursts: AdBurst[];
  with_without: SalesWithAndWithoutAds | null;
  economics: OrderEconomics;
  alerts: AdAlert[];
  coupons: StoreCoupon[];
  analysis: MarketingAnalysis | null;
  /** The server has a Claude API key for written analysis. */
  analysis_ready: boolean;
}

/**
 * Google Ads: the account's Final URL suffix, so each store order names its campaign. Google fills in
 * the ids; WooCommerce keeps them with the order.
 */
export const GOOGLE_URL_SUFFIX = 'utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_term={adgroupid}&utm_content={creative}';

/** URL parameters to paste into every Meta ad, so each store order can be traced back to its ad. */
export const META_URL_TAGS = 'utm_source=meta&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}';

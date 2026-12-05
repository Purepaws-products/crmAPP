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
}

/** URL parameters to paste into every Meta ad, so each store order can be traced back to its ad. */
export const META_URL_TAGS = 'utm_source=meta&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}';

// Prospecting: businesses to sell to, emails to them, their replies, and what buyers do.

export const PROSPECT_CATEGORIES = ['supermarket', 'convenience', 'imported', 'gym', 'custom'] as const;
export type ProspectCategory = (typeof PROSPECT_CATEGORIES)[number];
export const PROSPECT_CATEGORY_LABELS: Record<ProspectCategory, string> = {
  supermarket: 'Supermarkets & chains',
  convenience: 'Convenience stores',
  imported: 'Imported & gourmet food',
  gym: 'Gyms & fitness',
  custom: 'Other (type it)',
};

export interface Prospect {
  id: number;
  source: 'google' | 'osm';
  ext_id: string;
  search_id: number | null;
  name: string;
  category: ProspectCategory;
  address: string | null;
  city: string | null;
  country: string | null;
  phone: string | null;
  website: string | null;
  email: string | null;
  email_source: 'listing' | 'website' | null;
  email_checked_at: string | null;
  rating: number | null;
  reviews: number | null;
  lat: number | null;
  lng: number | null;
  score: number;
  status: 'new' | 'lead' | 'skipped';
  lead_id: number | null;
  created_at: string;
}

export interface ProspectSearchInput {
  category: ProspectCategory;
  /** Overrides the category's words, e.g. "protein snacks shop". */
  query?: string | null;
  /** City or area, e.g. "Bengaluru" or "Dubai, UAE". */
  place: string;
  source?: 'both' | 'google' | 'osm';
  max?: number;
}

export interface OutreachStep {
  /** Days after the first email (0 = the first email). */
  day: number;
  subject: string;
  body: string;
}

export interface OutreachCampaign {
  id: number;
  name: string;
  steps: OutreachStep[];
  status: 'active' | 'paused';
  enrolled: number;
  active: number;
  replied: number;
}

export const REPLY_KINDS = ['interested', 'prices', 'samples', 'meeting', 'not_now', 'not_interested', 'unsubscribe', 'out_of_office', 'bounce', 'other'] as const;
export type ReplyKind = (typeof REPLY_KINDS)[number];
export const REPLY_KIND_LABELS: Record<ReplyKind, string> = {
  interested: 'Interested',
  prices: 'Wants prices',
  samples: 'Wants samples',
  meeting: 'Wants a meeting',
  not_now: 'Not now',
  not_interested: 'Not interested',
  unsubscribe: 'Asked to stop',
  out_of_office: 'Out of office',
  bounce: 'Bounced',
  other: 'Other',
};

export interface OutreachReply {
  id: number;
  lead_id: number;
  company: string;
  email: string | null;
  stage: string;
  subject: string | null;
  body: string;
  at: string;
  kind: ReplyKind | null;
  summary: string | null;
  draft: string | null;
  draft_status: 'none' | 'pending' | 'sent' | 'dismissed';
  slots: string[];
}

export interface OutreachSettings {
  sender_name: string;
  signature: string;
  /** Facts the reply drafts may use: trade terms, minimum order, delivery, samples. */
  facts: string;
  daily_limit: number;
  /** India time, 24 h. */
  start_hour: number;
  end_hour: number;
  meeting_minutes: number;
}

export interface OutreachStatus {
  gmail: { configured: boolean; connected: boolean; email: string | null; missing: string[]; redirect_uri: string | null; error: string | null };
  places: boolean;
  /** Last Google Places answer: null until a search or the start-up check has run. */
  places_error: string | null;
  places_checked_at: string | null;
  claude: boolean;
  settings: OutreachSettings;
  sent_today: number;
  queued: number;
  replies_waiting: number;
}

export interface BuyerInsights {
  customers: number;
  orders: number;
  repeat_rate: number;
  median_gap_days: number | null;
  reorder_within: { d30: number; d60: number; d90: number };
  segments: { key: string; label: string; customers: number; revenue: number; hint: string }[];
  weekdays: { day: string; orders: number }[];
  hours: { hour: number; orders: number }[];
  basket: { avg_packs: number; aov: number; multi_pack_share: number };
  pairs: { a: string; b: string; orders: number }[];
  entry: { product: string; customers: number; repeat_rate: number }[];
  places: { place: string; customers: number; repeat_rate: number }[];
  free_ship: { threshold: number; just_above: number; just_below: number } | null;
  findings: string[];
}

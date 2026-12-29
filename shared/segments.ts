// Customer segments, messages to them, and the comparison group. See server/segments.ts.
export const SEGMENT_KEYS = ['champions', 'loyal', 'new', 'at_risk', 'one_time', 'lost'] as const;
export type SegmentKey = (typeof SEGMENT_KEYS)[number];

export const SEGMENT_INFO: Record<SegmentKey, { label: string; rule: string; idea: string }> = {
  champions: { label: 'Champions', rule: '3+ orders, one in the last 60 days', idea: 'Ask for reviews and referrals; early access to new flavours.' },
  loyal: { label: 'Loyal', rule: '2+ orders, one in the last 90 days', idea: 'A reminder just before their usual gap keeps the habit.' },
  new: { label: 'New this month', rule: 'First order in the last 30 days', idea: 'The second order is the hardest: a thank-you and a next flavour to try.' },
  at_risk: { label: 'Slipping away', rule: '2+ orders, quiet for 3 to 6 months', idea: 'A personal "we miss you" with a small reason to come back.' },
  one_time: { label: 'Tried once', rule: 'One order, 1 to 6 months ago', idea: 'Usually taste or price: a sampler or a different flavour.' },
  lost: { label: 'Gone quiet', rule: 'Nothing for over 6 months', idea: 'Cheapest to reach with ads to a customer list, not discounts.' },
};

export function segmentOf(orders: number, daysSinceLast: number): SegmentKey {
  if (orders >= 3 && daysSinceLast <= 60) return 'champions';
  if (orders >= 2 && daysSinceLast <= 90) return 'loyal';
  if (orders === 1 && daysSinceLast <= 30) return 'new';
  if (orders >= 2 && daysSinceLast <= 180) return 'at_risk';
  return daysSinceLast <= 180 ? 'one_time' : 'lost';
}

export type SegmentChannel = 'whatsapp' | 'email' | 'ads';

export interface SegmentSummary {
  key: SegmentKey;
  customers: number;
  revenue: number;
  whatsapp: number;
  email: number;
}

export interface GroupResult {
  people: number;
  ordered: number;
  ordered_pct: number;
  /** Contribution before ads per person in the group, ordered or not. */
  value_per_person: number;
}

export interface SegmentCampaign {
  id: number;
  name: string;
  segment: SegmentKey;
  channel: SegmentChannel;
  holdout_pct: number;
  created_at: string;
  sent: number;
  waiting: number;
  failed: number;
  /** Days measured so far, at most 30. */
  days: number;
  messaged: GroupResult;
  held_out: GroupResult;
  verdict: 'no_holdout' | 'too_small' | 'no_difference' | 'better' | 'worse';
}

export interface SegmentReport {
  segments: SegmentSummary[];
  campaigns: SegmentCampaign[];
}

export interface SegmentCampaignInput {
  name: string;
  segment: SegmentKey;
  channel: SegmentChannel;
  holdout_pct: number;
  /** WhatsApp: an approved marketing template, its language and variables. */
  template?: string;
  language?: string;
  params?: { type: 'first_name' | 'text'; value: string }[];
  /** Email. */
  subject?: string;
  body?: string;
  button_label?: string | null;
}

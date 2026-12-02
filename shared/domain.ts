// Domain constants and types shared by the API server and the web client.

export const STAGES = ['new', 'contacted', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const;
export type Stage = (typeof STAGES)[number];

export const OPEN_STAGES: readonly Stage[] = ['new', 'contacted', 'qualified', 'proposal', 'negotiation'];
export const CLOSED_STAGES: readonly Stage[] = ['won', 'lost'];

export const STAGE_LABELS: Record<Stage, string> = {
  new: 'New',
  contacted: 'Contacted',
  qualified: 'Qualified',
  proposal: 'Proposal',
  negotiation: 'Negotiation',
  won: 'Won',
  lost: 'Lost',
};

/** Likelihood of closing, used to compute the weighted pipeline value. */
export const STAGE_PROBABILITY: Record<Stage, number> = {
  new: 0.1,
  contacted: 0.2,
  qualified: 0.4,
  proposal: 0.6,
  negotiation: 0.8,
  won: 1,
  lost: 0,
};

export const SOURCES = ['website', 'online_store', 'referral', 'linkedin', 'cold_outreach', 'event', 'advertising'] as const;
export type Source = (typeof SOURCES)[number];

export const SOURCE_LABELS: Record<Source, string> = {
  website: 'Website',
  online_store: 'Online store',
  referral: 'Referral',
  linkedin: 'LinkedIn',
  cold_outreach: 'Cold outreach',
  event: 'Event',
  advertising: 'Advertising',
};

export const ACTIVITY_TYPES = ['note', 'call', 'email', 'meeting', 'stage_change', 'created', 'order'] as const;
export type ActivityType = (typeof ACTIVITY_TYPES)[number];

/** Activity types a user can log by hand (the rest are written by the system). */
export const MANUAL_ACTIVITY_TYPES = ['note', 'call', 'email', 'meeting'] as const;

export interface Lead {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  company: string;
  title: string | null;
  source: Source;
  stage: Stage;
  value: number;
  owner: string;
  notes: string | null;
  expected_close_date: string | null;
  created_at: string;
  updated_at: string;
  stage_changed_at: string;
  closed_at: string | null;
  /** Set for leads imported from another system, e.g. 'woocommerce'. */
  external_source: string | null;
  external_id: string | null;
  /** Paid online-store orders and when the latest was placed. */
  orders_count: number;
  last_order_at: string | null;
}

export interface Activity {
  id: number;
  lead_id: number;
  type: ActivityType;
  description: string;
  created_at: string;
}

export interface LeadWithActivities extends Lead {
  activities: Activity[];
}

export interface Meta {
  stages: Stage[];
  sources: Source[];
  owners: string[];
  /** ISO 4217 code used to display money, e.g. INR. */
  currency: string;
}

export interface StoreSyncStatus {
  configured: boolean;
  /** Sync is blocked until a team password protects the app. */
  blockedReason: string | null;
  running: boolean;
  last: {
    at: string;
    ok: boolean;
    message: string;
    customers: number;
    orders: number;
    created: number;
    updated: number;
  } | null;
}

export interface AnalyticsTotals {
  leads: number;
  openLeads: number;
  openPipelineValue: number;
  weightedPipelineValue: number;
  wonCount: number;
  lostCount: number;
  wonRevenue: number;
  winRate: number | null;
  avgDealSize: number | null;
  avgDaysToClose: number | null;
  /** Leads created in the last 30 days, and in the 30 days before that. */
  newLast30Days: number;
  newPrior30Days: number;
}

export interface Analytics {
  totals: AnalyticsTotals;
  byStage: { stage: Stage; count: number; value: number }[];
  bySource: { source: Source; leads: number; won: number; wonValue: number; winRate: number | null }[];
  monthly: { month: string; newLeads: number; wonCount: number; wonValue: number }[];
  owners: {
    owner: string;
    leads: number;
    open: number;
    openValue: number;
    won: number;
    wonValue: number;
    winRate: number | null;
  }[];
  recentActivity: (Activity & { lead_name: string; company: string })[];
}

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

export const ACTIVITY_TYPES = ['note', 'call', 'email', 'meeting', 'stage_change', 'created', 'order', 'automation'] as const;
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
  /** Set when the person unsubscribed from workflow emails. */
  email_opt_out_at: string | null;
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

// ---------- workflows (automated email sequences) ----------

export const WORKFLOW_AUDIENCES = ['customers', 'leads', 'everyone'] as const;
export type WorkflowAudience = (typeof WORKFLOW_AUDIENCES)[number];

export const WORKFLOW_AUDIENCE_LABELS: Record<WorkflowAudience, string> = {
  customers: 'Customers who have ordered',
  leads: "Leads who haven't ordered yet",
  everyone: 'Everyone with an email address',
};

export type WorkflowStatus = 'active' | 'paused';

/**
 * active: still receiving emails. completed: got every email. ordered: placed an order, so the
 * sequence stopped (a reactivation). unsubscribed, removed (by the team) and failed end it early.
 */
export const ENROLLMENT_STATUSES = ['active', 'completed', 'ordered', 'unsubscribed', 'removed', 'failed'] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];

export interface WorkflowStep {
  position: number;
  /** Days to wait after the previous email (after joining, for the first email). */
  delay_days: number;
  subject: string;
  body: string;
  button_label: string | null;
}

export interface WorkflowStats {
  /** People who match the rules right now and will join on the next run (while active). */
  waiting: number;
  active: number;
  completed: number;
  ordered: number;
  unsubscribed: number;
  sent: number;
  failed: number;
}

export interface Workflow {
  id: number;
  name: string;
  description: string | null;
  audience: WorkflowAudience;
  /** Days since the last order (or since being added, for people who never ordered). */
  inactive_days: number;
  status: WorkflowStatus;
  created_at: string;
  updated_at: string;
  steps: WorkflowStep[];
  stats: WorkflowStats;
}

export interface WorkflowEnrollment {
  id: number;
  lead_id: number;
  lead_name: string;
  email: string;
  status: EnrollmentStatus;
  /** Index of the next email to send (equals the number already sent). */
  next_step: number;
  next_send_at: string | null;
  enrolled_at: string;
  ended_at: string | null;
}

export interface EmailSend {
  id: number;
  lead_id: number | null;
  lead_name: string | null;
  to_email: string;
  subject: string;
  step_position: number | null;
  status: 'sent' | 'failed' | 'test';
  error: string | null;
  sent_at: string;
}

export interface WorkflowDetail extends Workflow {
  enrollments: WorkflowEnrollment[];
  sends: EmailSend[];
}

export interface WorkflowInput {
  name: string;
  description: string | null;
  audience: WorkflowAudience;
  inactive_days: number;
  steps: Omit<WorkflowStep, 'position'>[];
}

export interface EmailStatus {
  configured: boolean;
  /** Settings still to add on the server when not configured. */
  missing: string[];
  blockedReason: string | null;
  from: string | null;
  dailyLimit: number;
  sentLast24h: number;
  sendHours: string;
  running: boolean;
  last: { at: string; ok: boolean; message: string; enrolled: number; sent: number; failed: number; stopped: number } | null;
}

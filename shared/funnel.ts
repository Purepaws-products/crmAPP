// The website funnel and the follow-up of unpaid and unfinished orders.
export interface FunnelStep {
  key: 'view' | 'cart' | 'checkout' | 'purchase' | 'paid';
  label: string;
  visits: number;
  /** % of the step before. Null for the first. */
  from_previous: number | null;
}

export interface FunnelReport {
  days: number;
  /** When the first event arrived; null when the store plugin has sent nothing. */
  since: string | null;
  steps: FunnelStep[];
  products: { product: string; viewed: number; carted: number; cart_rate: number }[];
  daily: { day: string; view: number; cart: number; checkout: number; purchase: number }[];
  /** Where the store plugin must post: paste into its settings. Null without a public address. */
  hook_url: string | null;
}

export interface RecoveryReport {
  /** Last 30 days. */
  rows: { kind: 'failed_payment' | 'cart'; reminded: number; ordered: number; value: number }[];
  waiting: { failed_payment: number; cart: number };
  settings: { email_on: boolean; cart_hours: number };
}

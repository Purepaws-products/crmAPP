// Insights → Overview. See server/overview.ts.
export interface OverviewMonth {
  month: string;
  /** Buyers whose first order was this month, and those who had bought before. */
  new_buyers: number;
  returning: number;
  sales: number;
  /** Contribution before ads. */
  margin: number;
}

export interface Overview {
  /** Last 30 days against the 30 before. */
  now: OverviewPeriod;
  before: OverviewPeriod;
  months: OverviewMonth[];
  /** How many customers have ordered 1, 2, 3, 4 or 5+ times. */
  frequency: { orders: string; customers: number }[];
  /** Things worth doing, most useful first. */
  actions: { text: string; why: string; tab: string }[];
}

export interface OverviewPeriod {
  sales: number;
  orders: number;
  margin: number;
  new_buyers: number;
}

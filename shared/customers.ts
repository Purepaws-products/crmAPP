// What customers are worth and what they cost to win. See server/customers.ts.
export interface Cohort {
  /** Month of the first order, YYYY-MM. */
  month: string;
  customers: number;
  /** For each month after the first: % of the cohort who ordered in it. Index 0 is the first month (100). */
  active_pct: number[];
  /** Contribution before ads per customer, added up to that month. */
  value: number[];
}

export interface AcquisitionMonth {
  month: string;
  ad_spend: number;
  new_customers: number;
  /** New customers whose first order is matched to an ad. */
  from_ads: number;
  /** Spend ÷ customers matched to ads. Null when none. */
  cost_per_ad_customer: number | null;
  /** Spend ÷ every new customer. */
  blended_cost: number | null;
}

export interface CustomerReport {
  customers: number;
  repeat_customers: number;
  repeat_rate: number;
  /** Of those who first ordered 90+ days ago: % who ordered again within 90 days. */
  repeat_90d_rate: number | null;
  median_days_to_second: number | null;
  /** Averages per customer, all time so far. Observed, not predicted. */
  revenue_per_customer: number;
  value_per_customer: number;
  /** Contribution before ads in the first 90 days, for customers at least that old. */
  value_90d: number | null;
  value_90d_customers: number;
  cohorts: Cohort[];
  acquisition: AcquisitionMonth[];
  /** % of new customers in the months shown whose source the store didn't record. */
  unknown_source_pct: number;
  /** % of orders whose product cost is estimated. */
  estimated_pct: number;
}

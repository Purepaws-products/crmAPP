// Money screen: what we have, what we can spend, how to use this month's money and the rules for profit and growth.
// Everything is worked out from the Accounts books; nothing here is stored apart from the rule targets. Money is paise.

export interface MoneyRules {
  materials_pct: number; // raw materials and packaging, % of sales
  delivery_pct: number; // courier and payment gateway fees
  ads_pct: number;
  running_pct: number; // everything else except tax and depreciation
  profit_pct: number; // smallest share of sales to keep
  growth_pct: number; // wanted sales growth, month on month
  cushion_months: number; // running costs to hold back as a reserve
}

export const DEFAULT_RULES: MoneyRules = { materials_pct: 40, delivery_pct: 10, ads_pct: 15, running_pct: 15, profit_pct: 15, growth_pct: 10, cushion_months: 2 };

export interface RuleResult {
  key: string;
  title: string;
  status: 'ok' | 'broken' | 'unknown';
  detail: string;
  /** What to do about it, when broken. */
  action: string | null;
}

export type BucketKey = 'materials' | 'delivery' | 'ads' | 'running' | 'tax';
export interface Bucket { key: BucketKey; label: string; pct: number; planned: number; spent: number }

export interface MoneyOverview {
  as_of: string;
  accounts: { name: string; balance: number }[];
  cash: number;
  /** Paid by customers, still with the gateway or courier. */
  on_the_way: number;
  month: { money_in: number; money_out: number };
  to_collect: { total: number; overdue: number };
  to_pay: { total: number; due_30: number };
  safe: {
    amount: number; // may be negative: short by this much
    per_week: number;
    bills: number;
    tax: number;
    regular: number;
    cushion: number;
    regular_items: { name: string; amount: number; date: string }[];
  };
  forecast: { date: string; usual: number | null; no_sales: number }[];
  plan: {
    expected_sales: number;
    basis: string;
    buckets: Bucket[];
    keep: number;
    to_reserve: number;
    to_growth: number;
  };
  rules: MoneyRules;
  results: RuleResult[];
  warnings: string[];
  /** Why the figures above may be wrong. Shown first. */
  gaps: string[];
}

export interface RuleSuggestion {
  rules: MoneyRules;
  months: number; // full months of sales it was worked out from
  reasons: string[];
}

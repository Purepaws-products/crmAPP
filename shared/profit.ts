// Profit on each order. See server/profit.ts.

export interface ProfitRow {
  id: number;
  number: string;
  /** India date it was placed. */
  day: string;
  channel: string;
  customer: string;
  /** The ads that brought it in, when the order is matched to them. */
  from_ads: 'meta' | 'google' | null;
  revenue: number;
  product: number;
  /** A product had no cost yet: the "product cost %" was used. */
  product_estimated: boolean;
  packing: number;
  courier: number;
  fees: number;
  ads: number;
  profit: number;
  margin_pct: number;
}

export interface ProfitReport {
  from: string;
  to: string;
  rows: ProfitRow[];
  totals: {
    orders: number;
    revenue: number;
    product: number;
    packing: number;
    courier: number;
    fees: number;
    ads: number;
    profit: number;
    /** Ad spend on days with no order matched to the ads. */
    unmatched_ads: number;
    profit_after_all_ads: number;
    losing: number;
  };
  estimated_cost_orders: number;
  settings: { product_cost_pct: number; packing_cost: number; payment_fee_pct: number; free_ship_cost: number };
}

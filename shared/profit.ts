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
  /** sale, or a parcel that came back (rto) or was refunded after shipping: cost with no, or less, money. */
  outcome: 'sale' | 'rto' | 'refund';
  refunded: number;
  revenue: number;
  product: number;
  /** actual: the lots shipped. average: today's average cost. estimated: the "product cost %". */
  product_basis: 'actual' | 'average' | 'estimated';
  /** Revenue less product cost. */
  gross: number;
  packing: number;
  courier: number;
  /** From a courier bill, receipt or typed on the order, not a guess. */
  courier_actual: boolean;
  fees: number;
  ads: number;
  profit: number;
  margin_pct: number;
}

export interface ChargeImport {
  saved: boolean;
  /** The two columns read, when the file had a header row. */
  columns: string | null;
  skipped: number;
  rows: { awb: string; amount: number; order: string | null }[];
  count: number;
  matched: number;
  total: number;
}

export interface ProfitReport {
  from: string;
  to: string;
  rows: ProfitRow[];
  totals: {
    orders: number;
    returned: number;
    lost_on_returns: number;
    refunded: number;
    revenue: number;
    product: number;
    gross: number;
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
  courier_estimated_orders: number;
  settings: { product_cost_pct: number; packing_cost: number; payment_fee_pct: number; free_ship_cost: number };
}

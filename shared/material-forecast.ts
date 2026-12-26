// Raw materials running out, and draft purchase orders. See server/material-forecast.ts.

export interface MaterialSettings {
  /** Days from ordering to the stock arriving. */
  lead_days: number;
  /** Days of use each order should cover. */
  cover_days: number;
}

export interface MaterialLine {
  item_id: number;
  sku: string;
  name: string;
  unit: string;
  on_hand: number;
  per_day: number;
  days_left: number | null;
  runs_out: string | null;
  status: 'out' | 'order_now' | 'soon' | 'ok';
  /** In the supplier's unit. */
  buy_qty: number;
  buy_unit: string;
  supplier_id: number | null;
  supplier: string | null;
  last_price: number | null;
}

export interface DraftPo {
  supplier_id: number | null;
  supplier: string | null;
  phone: string | null;
  lines: { item_id: number; name: string; qty: number; unit: string; price: number | null }[];
  /** At the last prices paid. */
  estimate: number;
  /** Ready to send to the supplier. */
  text: string;
}

export interface MaterialForecast {
  settings: MaterialSettings;
  lines: MaterialLine[];
  orders: DraftPo[];
}

// Competitor price and stock watch. See server/competitors.ts.
export interface CompetitorProduct {
  id: number;
  name: string;
  url: string;
  our_item_id: number | null;
  our_name: string | null;
  grams: number | null;
  price: number | null;
  currency: string | null;
  in_stock: boolean | null;
  /** Why the last check failed, if it did. */
  error: string | null;
  checked_at: string | null;
  per_100g: number | null;
  our_per_100g: number | null;
  /** The price before it last changed. */
  was: number | null;
  changed_at: string | null;
}

export interface CompetitorReport {
  products: CompetitorProduct[];
  ours: { id: number; name: string }[];
}

export interface CompetitorInput {
  name: string;
  url: string;
  our_item_id: number | null;
  grams: number | null;
}

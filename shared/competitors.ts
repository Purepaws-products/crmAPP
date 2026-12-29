// Competitor price and stock watch. See server/competitors.ts.
export interface CompetitorProduct {
  id: number;
  name: string;
  url: string;
  shop_id: number | null;
  shop: string;
  grams: number | null;
  price: number | null;
  currency: string | null;
  in_stock: boolean | null;
  /** Why the last check failed, if it did. */
  error: string | null;
  checked_at: string | null;
  per_100g: number | null;
  /** Oldest first: each time the price moved, and the latest reading. */
  history: { at: string; price: number }[];
  /** Stock on each of the last 30 days it was read, oldest first. */
  stock: { day: string; in: boolean }[];
}

export interface CompetitorChange {
  at: string;
  shop: string;
  name: string;
  kind: 'cheaper' | 'dearer' | 'out' | 'back' | 'new';
  from: number | null;
  to: number | null;
}

export interface CompetitorReport {
  products: CompetitorProduct[];
  shops: { id: number; name: string; url: string }[];
  ours: { id: number; name: string; price: number; grams: number; per_100g: number }[];
  /** The last 14 days, newest first. */
  changes: CompetitorChange[];
}

export interface CompetitorInput {
  name: string;
  url: string;
  grams: number | null;
}

/** Variety packs and combos hold several sizes, so a single pack size doesn't apply. */
export const isMultiPack = (name: string) => /variety|sampler|pack of|\bpacks\b|combo|bundle|gift|hamper/i.test(name);

/** Which kind of meat, so like is compared with like. */
export function meatOf(name: string) {
  // Chips are a different, cheaper product from jerky.
  if (/\bchips\b/i.test(name)) return 'Chips';
  if (/buffalo|beef/i.test(name)) return 'Buffalo and beef';
  if (/chicken|murgh/i.test(name)) return 'Chicken';
  if (/pork/i.test(name)) return 'Pork';
  if (/mutton|lamb/i.test(name)) return 'Mutton';
  if (/fish|prawn|tuna/i.test(name)) return 'Seafood';
  return 'Other';
}

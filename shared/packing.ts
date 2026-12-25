// The packing list: every pack that New orders still need, added up by meat and flavour. Combos are
// counted as the single packs inside them. Built by GET /api/orders/packing, shown on Orders → Packing list.
import { inScope, type OrderChannel, type OrderScope, type PaymentStatus } from './orders.ts';

/** One thing to pack. Products not in Inventory are kept under their own name, never dropped. */
export interface PackProduct {
  key: string;
  sku: string;
  name: string;
  /** Beef, Chicken..., or Other. */
  meat: string;
  /** The name without the meat and "Jerky": Flaming Hot. */
  flavour: string;
  grams: number | null;
  /** Finished packs on record; null when the product isn't in Inventory. */
  on_hand: number | null;
  /** Why someone has to check it by hand. */
  problem: 'not_in_inventory' | 'empty_combo' | null;
}

export interface PackLine {
  key: string;
  quantity: number;
  /** How many of them came out of a combo. */
  from_combo: number;
}

export interface PackOrder {
  id: number;
  number: string;
  channel: OrderChannel;
  customer_name: string;
  city: string | null;
  payment_status: PaymentStatus;
  placed_at: string;
  notes: string | null;
  packed_at: string | null;
  /** It was packed, then its items changed: back on the list. */
  changed: boolean;
  lines: PackLine[];
}

export interface PackingList {
  products: PackProduct[];
  /** New orders, oldest first. */
  orders: PackOrder[];
  /** New orders imported as history: stock and packing don't apply to them. */
  history: number;
}

export interface PackTotal extends PackProduct {
  quantity: number;
  from_combo: number;
  /** How many orders want it. */
  orders: number;
  /** Finished packs free for these orders, and how many still have to be made. Null when stock isn't known here. */
  have: number | null;
  make: number | null;
}

export interface PackGroup {
  meat: string;
  quantity: number;
  rows: PackTotal[];
}

export interface PackSummary {
  groups: PackGroup[];
  packs: number;
  grams: number;
  /** Orders still to pack, and the ones already packed. */
  todo: PackOrder[];
  packed: PackOrder[];
  /** Orders waiting for payment, left out unless asked for. */
  unpaid: number;
  /** Orders with no items on record: nothing can be added up for them. */
  empty: PackOrder[];
}

const unpaid = (o: PackOrder) => o.payment_status === 'pending' || o.payment_status === 'unpaid';
const MEATS = ['Beef', 'Chicken', 'Pork', 'Mutton', 'Duck', 'Buff', 'Lamb'];

export const meatOf = (name: string) => MEATS.find((m) => new RegExp(`\\b${m}\\b`, 'i').test(name)) ?? 'Other';

/** "Flaming Hot Beef Jerky 50g" → "Flaming Hot". The whole name when nothing would be left. */
export function flavourOf(name: string) {
  const short = name
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d+\s*(g|gm|gms|grams?)\b/gi, ' ')
    .replace(new RegExp(`\\b(${MEATS.join('|')}|jerky)\\b`, 'gi'), ' ')
    .replace(/[-–,|]+\s*$/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return short || name.trim();
}

/** Adds up what is left to pack. */
export function packingSummary(list: PackingList, opts: { scope?: OrderScope; withUnpaid?: boolean } = {}): PackSummary {
  const scope = opts.scope ?? 'all';
  const here = list.orders.filter((o) => inScope(scope, o.channel));
  const wanted = here.filter((o) => opts.withUnpaid || !unpaid(o));
  const packed = here.filter((o) => o.packed_at);
  const open = wanted.filter((o) => !o.packed_at);
  const empty = open.filter((o) => !o.lines.length);
  const todo = open.filter((o) => o.lines.length);

  const byKey = new Map(list.products.map((p) => [p.key, p]));
  const sums = new Map<string, { quantity: number; from_combo: number; orders: number }>();
  for (const o of todo)
    for (const l of o.lines) {
      const s = sums.get(l.key) ?? { quantity: 0, from_combo: 0, orders: 0 };
      s.quantity += l.quantity;
      s.from_combo += l.from_combo;
      s.orders++;
      sums.set(l.key, s);
    }
  // Packed orders have their packs in the box already, but stock only drops when they ship.
  const boxed = new Map<string, number>();
  for (const o of list.orders) if (o.packed_at) for (const l of o.lines) boxed.set(l.key, (boxed.get(l.key) ?? 0) + l.quantity);
  // Online and offline share one shelf, so "make" is only right for all orders together. With no
  // stock on record at all, nobody is counting it: say nothing rather than "0 in stock" everywhere.
  const counted = scope === 'all' && list.products.some((p) => (p.on_hand ?? 0) > 0);

  const rows: PackTotal[] = [...sums].map(([key, s]) => {
    const p = byKey.get(key)!;
    const have = counted && p.on_hand != null ? Math.max(0, p.on_hand - (boxed.get(key) ?? 0)) : null;
    return { ...p, ...s, have, make: have == null ? null : Math.max(0, s.quantity - have) };
  });
  const groups = new Map<string, PackGroup>();
  for (const r of rows) {
    const g = groups.get(r.meat) ?? { meat: r.meat, quantity: 0, rows: [] };
    g.quantity += r.quantity;
    g.rows.push(r);
    groups.set(r.meat, g);
  }
  const rank = (m: string) => (m === 'Other' ? 99 : MEATS.indexOf(m));
  return {
    groups: [...groups.values()].sort((a, b) => rank(a.meat) - rank(b.meat)).map((g) => ({ ...g, rows: g.rows.sort((a, b) => b.quantity - a.quantity || a.flavour.localeCompare(b.flavour)) })),
    packs: rows.reduce((s, r) => s + r.quantity, 0),
    grams: rows.reduce((s, r) => s + r.quantity * (r.grams ?? 0), 0),
    todo,
    packed,
    unpaid: here.filter((o) => unpaid(o) && !o.packed_at).length,
    empty,
  };
}

/** The totals as plain text, to send to whoever is packing. */
export function packingText(s: PackSummary, date: string) {
  const out = [`Packing list, ${date}`, `${s.packs} packs for ${s.todo.length} ${s.todo.length === 1 ? 'order' : 'orders'}`];
  for (const g of s.groups) {
    out.push('', `${g.meat}: ${g.quantity}`);
    for (const r of g.rows) out.push(`${r.quantity} x ${r.flavour}${r.grams ? ` ${r.grams}g` : ''}${r.make ? ` (make ${r.make})` : ''}`);
  }
  return out.join('\n');
}

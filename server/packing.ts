// The packing list (shared/packing.ts): what New orders need as single packs, and marking orders packed.
// Packed is only a note for the packing table: stock, the customer and the store change at shipping, as before.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { bundleComponents, getItem, getItemBySku, onHand } from './inventory.ts';
import { getOrderRow, logEvent, type OrderRow } from './orders.ts';
import { flavourOf, meatOf, type PackingList, type PackLine, type PackOrder, type PackProduct } from '../shared/packing.ts';

type Line = { item_id: number | null; sku: string; name: string; quantity: number };
const linesOf = (db: Db, orderId: number) => db.prepare('SELECT item_id, sku, name, quantity FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as unknown as Line[];

/** What was in the order when it was packed; a different answer later means it has to be packed again. */
export const packedSignature = (lines: Line[]) => {
  const sums = new Map<string, number>();
  for (const l of lines) {
    const k = (l.sku || l.name).trim().toLowerCase();
    sums.set(k, (sums.get(k) ?? 0) + l.quantity);
  }
  return JSON.stringify([...sums].sort(([a], [b]) => (a < b ? -1 : 1)));
};

export function packingList(db: Db): PackingList {
  const rows = db.prepare("SELECT * FROM orders WHERE stage = 'new' ORDER BY placed_at, id").all() as unknown as OrderRow[];
  const products = new Map<string, PackProduct>();
  const known = (id: number) => {
    const key = `item:${id}`;
    if (!products.has(key)) {
      const it = getItem(db, id)!;
      products.set(key, { key, sku: it.sku, name: it.name, meat: meatOf(it.name), flavour: flavourOf(it.name), grams: it.pack_grams, on_hand: onHand(db, id), problem: null });
    }
    return key;
  };
  const byHand = (l: Line, problem: PackProduct['problem']) => {
    const key = `name:${(l.sku || l.name).trim().toLowerCase()}`;
    if (!products.has(key)) products.set(key, { key, sku: l.sku, name: l.name, meat: problem === 'empty_combo' ? 'Other' : meatOf(l.name), flavour: problem === 'empty_combo' ? l.name : flavourOf(l.name), grams: null, on_hand: null, problem });
    return key;
  };

  const orders = rows.filter((r) => !r.history_only).map((r): PackOrder => {
    const lines = linesOf(db, r.id);
    const need = new Map<string, PackLine>();
    const add = (key: string, quantity: number, combo: boolean) => {
      const n = need.get(key) ?? { key, quantity: 0, from_combo: 0 };
      n.quantity += quantity;
      if (combo) n.from_combo += quantity;
      need.set(key, n);
    };
    for (const l of lines) {
      if (!(l.quantity > 0)) continue;
      const item = l.item_id ? getItem(db, l.item_id) : getItemBySku(db, l.sku);
      if (!item) add(byHand(l, 'not_in_inventory'), l.quantity, false);
      else if (!item.is_bundle) add(known(item.id), l.quantity, false);
      else {
        const inside = bundleComponents(db, item.id);
        if (!inside.length) add(byHand(l, 'empty_combo'), l.quantity, false);
        for (const c of inside) add(known(c.component_id), c.quantity * l.quantity, true);
      }
    }
    const same = r.packed_at != null && r.packed_items === packedSignature(lines);
    return {
      id: r.id,
      number: r.number,
      channel: r.channel,
      customer_name: r.customer_name,
      city: r.city,
      payment_status: r.payment_status,
      placed_at: r.placed_at,
      notes: r.notes,
      packed_at: same ? r.packed_at : null,
      changed: r.packed_at != null && !same,
      lines: [...need.values()],
    };
  });
  return { products: [...products.values()], orders, history: rows.length - orders.length };
}

/** Marks New orders packed, or takes the mark off. All or none. */
export function setPacked(db: Db, ids: number[], packed: boolean, now = new Date()) {
  transaction(db, () => {
    for (const id of new Set(ids)) {
      const o = getOrderRow(db, id);
      if (!o) throw new HttpError(404, 'Order not found');
      if (o.stage !== 'new') throw new HttpError(409, `#${o.number} is already ${o.stage}. Refresh the list.`);
      db.prepare('UPDATE orders SET packed_at = ?, packed_items = ?, updated_at = ? WHERE id = ?').run(packed ? now.toISOString() : null, packed ? packedSignature(linesOf(db, id)) : null, now.toISOString(), id);
      logEvent(db, id, packed ? 'packed' : 'unpacked', null, 'app', now.toISOString());
    }
  });
  return packingList(db);
}

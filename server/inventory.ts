// Inventory core: the item master, stock lots and the stock ledger.
//
// Rules every module follows:
//  - Stock lives in lots. On hand = sum of quantity_remaining across an item's lots.
//  - Every change goes through addLot() or consume(), which also write a stock_movements row,
//    so the ledger always explains the current stock.
//  - consume() takes from the lot that expires first (FEFO), then the oldest received.
//  - Quantities are in the item's base unit (g, ml, pcs ...). Costs are per base unit.
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import type {
  AdjustmentInput,
  BundleComponent,
  InventoryAlert,
  Item,
  ItemCategory,
  ItemDetail,
  ItemStage,
  ItemSummary,
  LotUse,
  MovementReason,
  StockLot,
  StockMovement,
} from '../shared/erp.ts';

const DAY = 86_400_000;
export const EXPIRY_WARN_DAYS: Record<ItemStage, number> = {
  pre_production: 14,
  post_production: 30,
  packing: 30,
  finished: 30,
};
const EPS = 1e-9;
const iso = (d = new Date()) => d.toISOString();

// ---------- items ----------

type ItemRow = Omit<Item, 'regulated' | 'cold_storage' | 'is_bundle' | 'active'> & {
  regulated: number;
  cold_storage: number;
  is_bundle: number;
  active: number;
};

const toItem = (r: ItemRow): Item => ({
  ...r,
  regulated: !!r.regulated,
  cold_storage: !!r.cold_storage,
  is_bundle: !!r.is_bundle,
  active: !!r.active,
});

export function getItem(db: Db, id: number): Item | null {
  const r = db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
  return r ? toItem(r) : null;
}

export function getItemBySku(db: Db, sku: string): Item | null {
  const r = db.prepare('SELECT * FROM items WHERE sku = ? COLLATE NOCASE').get(sku) as ItemRow | undefined;
  return r ? toItem(r) : null;
}

export function onHand(db: Db, itemId: number): number {
  const r = db
    .prepare('SELECT COALESCE(SUM(quantity_remaining), 0) AS q FROM stock_lots WHERE item_id = ?')
    .get(itemId) as { q: number };
  return r.q;
}

export function bundleComponents(db: Db, bundleId: number): BundleComponent[] {
  return db
    .prepare(
      `SELECT bc.component_id, i.sku, i.name, bc.quantity
       FROM bundle_components bc JOIN items i ON i.id = bc.component_id
       WHERE bc.bundle_id = ? ORDER BY i.sku`,
    )
    .all(bundleId) as unknown as BundleComponent[];
}

function buildable(db: Db, bundleId: number) {
  const comps = bundleComponents(db, bundleId);
  if (!comps.length) return 0;
  return Math.min(...comps.map((c) => Math.floor((onHand(db, c.component_id) + EPS) / c.quantity)));
}

const SUMMARY_SQL = `
  SELECT i.*,
         COALESCE(SUM(l.quantity_remaining), 0) AS on_hand,
         COALESCE(SUM(l.quantity_remaining * l.unit_cost), 0) AS stock_value,
         COUNT(CASE WHEN l.quantity_remaining > 0 THEN 1 END) AS lot_count,
         MIN(CASE WHEN l.quantity_remaining > 0 THEN l.expires_at END) AS next_expiry
  FROM items i LEFT JOIN stock_lots l ON l.item_id = i.id`;

function toSummary(db: Db, r: ItemRow & { on_hand: number; stock_value: number; lot_count: number; next_expiry: string | null }): ItemSummary {
  const item = toItem(r);
  const summary: ItemSummary = {
    ...item,
    on_hand: r.on_hand,
    stock_value: r.stock_value,
    lot_count: r.lot_count,
    next_expiry: r.next_expiry,
    low: item.reorder_level != null && r.on_hand <= item.reorder_level + EPS,
  };
  if (item.is_bundle) {
    summary.buildable = buildable(db, item.id);
    summary.low = false;
  }
  return summary;
}

export function listItems(db: Db, opts: { stage?: ItemStage; includeInactive?: boolean } = {}): ItemSummary[] {
  const where: string[] = [];
  const params: string[] = [];
  if (opts.stage) {
    where.push('i.stage = ?');
    params.push(opts.stage);
  }
  if (!opts.includeInactive) where.push('i.active = 1');
  const rows = db
    .prepare(`${SUMMARY_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} GROUP BY i.id ORDER BY i.stage, i.category, i.name`)
    .all(...params) as unknown as Parameters<typeof toSummary>[1][];
  return rows.map((r) => toSummary(db, r));
}

export function getItemDetail(db: Db, id: number): ItemDetail | null {
  const row = db.prepare(`${SUMMARY_SQL} WHERE i.id = ? GROUP BY i.id`).get(id) as Parameters<typeof toSummary>[1] | undefined;
  if (!row) return null;
  const lots = db
    .prepare(
      `SELECT id, item_id, lot_code, quantity_received, quantity_remaining, unit_cost, received_at, expires_at, source, purchase_id, batch_id
       FROM stock_lots WHERE item_id = ?
       ORDER BY quantity_remaining <= 0, expires_at IS NULL, expires_at, received_at, id
       LIMIT 200`,
    )
    .all(id) as unknown as StockLot[];
  const movements = db
    .prepare(
      `SELECT m.id, m.item_id, m.lot_id, l.lot_code, m.change, m.reason, m.ref_type, m.ref_id, m.unit_cost, m.note, m.created_at
       FROM stock_movements m LEFT JOIN stock_lots l ON l.id = m.lot_id
       WHERE m.item_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200`,
    )
    .all(id) as unknown as StockMovement[];
  const used_in_bundles = db
    .prepare(
      `SELECT i.id, i.sku, i.name, bc.quantity FROM bundle_components bc JOIN items i ON i.id = bc.bundle_id
       WHERE bc.component_id = ? ORDER BY i.sku`,
    )
    .all(id) as ItemDetail['used_in_bundles'];
  // Traceability: which batch made each lot, and which batches each lot went into.
  const made = db.prepare('SELECT code FROM production_batches WHERE id = ?');
  const uses = db.prepare(
    `SELECT b.id AS batch_id, b.code, -SUM(m.change) AS quantity
     FROM stock_movements m JOIN production_batches b ON b.id = m.ref_id
     WHERE m.lot_id = ? AND m.ref_type = 'batch' GROUP BY b.id ORDER BY b.id`,
  );
  for (const lot of lots) {
    lot.batch_code = lot.batch_id ? ((made.get(lot.batch_id) as { code: string } | undefined)?.code ?? null) : null;
    lot.used_in = uses.all(lot.id) as unknown as LotUse[];
  }
  return { ...toSummary(db, row), lots, movements, components: bundleComponents(db, id), used_in_bundles };
}

export interface ItemInput {
  sku: string;
  name: string;
  stage: ItemStage;
  category: ItemCategory;
  unit: string;
  purchase_unit: string;
  purchase_factor: number;
  reorder_level: number | null;
  unit_cost?: number;
  regulated?: boolean;
  cold_storage?: boolean;
  shelf_life_days?: number | null;
  pack_grams?: number | null;
  sale_price?: number | null;
  is_bundle?: boolean;
  notes?: string | null;
  active?: boolean;
  components?: { component_id: number; quantity: number }[];
}

function writeComponents(db: Db, bundleId: number, comps: { component_id: number; quantity: number }[]) {
  db.prepare('DELETE FROM bundle_components WHERE bundle_id = ?').run(bundleId);
  const ins = db.prepare('INSERT INTO bundle_components (bundle_id, component_id, quantity) VALUES (?, ?, ?)');
  for (const c of comps) {
    if (c.component_id === bundleId) throw new HttpError(400, "A combo can't contain itself");
    const comp = getItem(db, c.component_id);
    if (!comp || comp.stage !== 'finished' || comp.is_bundle)
      throw new HttpError(400, 'Combo contents must be single finished products');
    ins.run(bundleId, c.component_id, c.quantity);
  }
}

export function createItem(db: Db, input: ItemInput): Item {
  if (getItemBySku(db, input.sku)) throw new HttpError(409, `SKU ${input.sku} already exists`);
  const now = iso();
  const id = transaction(db, () => {
    const r = db
      .prepare(
        `INSERT INTO items (sku, name, stage, category, unit, purchase_unit, purchase_factor, reorder_level, unit_cost,
           regulated, cold_storage, shelf_life_days, pack_grams, sale_price, is_bundle, notes, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.sku.toUpperCase(), input.name, input.stage, input.category, input.unit, input.purchase_unit,
        input.purchase_factor, input.reorder_level, input.unit_cost ?? 0,
        input.regulated ? 1 : 0, input.cold_storage ? 1 : 0, input.shelf_life_days ?? null, input.pack_grams ?? null,
        input.sale_price ?? null, input.is_bundle ? 1 : 0, input.notes ?? null, input.active === false ? 0 : 1, now, now,
      );
    const newId = Number(r.lastInsertRowid);
    if (input.is_bundle && input.components) writeComponents(db, newId, input.components);
    return newId;
  });
  return getItem(db, id)!;
}

export function updateItem(db: Db, id: number, patch: Partial<ItemInput>): Item | null {
  const current = getItem(db, id);
  if (!current) return null;
  if (patch.sku && patch.sku.toUpperCase() !== current.sku) {
    const clash = getItemBySku(db, patch.sku);
    if (clash && clash.id !== id) throw new HttpError(409, `SKU ${patch.sku} already exists`);
  }
  const hasStock = onHand(db, id) > EPS;
  if (hasStock && patch.unit && patch.unit !== current.unit)
    throw new HttpError(400, "The base unit can't change while the item has stock. Use the purchase unit instead.");
  const next = { ...current, ...patch, sku: (patch.sku ?? current.sku).toUpperCase() };
  transaction(db, () => {
    db.prepare(
      `UPDATE items SET sku = ?, name = ?, stage = ?, category = ?, unit = ?, purchase_unit = ?, purchase_factor = ?,
         reorder_level = ?, unit_cost = ?, regulated = ?, cold_storage = ?, shelf_life_days = ?, pack_grams = ?,
         sale_price = ?, is_bundle = ?, notes = ?, active = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      next.sku, next.name, next.stage, next.category, next.unit, next.purchase_unit, next.purchase_factor,
      next.reorder_level, next.unit_cost, next.regulated ? 1 : 0, next.cold_storage ? 1 : 0, next.shelf_life_days,
      next.pack_grams, next.sale_price, next.is_bundle ? 1 : 0, next.notes, next.active ? 1 : 0, iso(), id,
    );
    if (next.is_bundle && patch.components) writeComponents(db, id, patch.components);
  });
  return getItem(db, id);
}

// ---------- stock in / out ----------

export interface NewLot {
  itemId: number;
  quantity: number; // base units, > 0
  unitCost: number | null; // per base unit; null keeps the item's current average
  lotCode: string | null;
  expiresAt: string | null;
  receivedAt?: string;
  source: 'purchase' | 'opening' | 'adjustment' | 'production' | 'return';
  reason: MovementReason;
  purchaseId?: number | null;
  batchId?: number | null;
  refType?: string | null;
  refId?: number | null;
  note?: string | null;
}

/** Adds stock as a new lot, logs the movement and updates the weighted-average cost. Call inside a transaction. */
export function addLot(db: Db, l: NewLot): StockLot {
  if (!(l.quantity > 0)) throw new HttpError(400, 'Quantity must be more than zero');
  const item = getItem(db, l.itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  if (item.is_bundle) throw new HttpError(400, 'Combo packs hold no stock of their own; stock their contents instead');
  const now = iso();
  const before = onHand(db, l.itemId);
  const cost = l.unitCost ?? item.unit_cost;
  const r = db
    .prepare(
      `INSERT INTO stock_lots (item_id, lot_code, quantity_received, quantity_remaining, unit_cost, received_at, expires_at,
         source, purchase_id, batch_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      l.itemId, 'PENDING', l.quantity, l.quantity, cost, l.receivedAt ?? now, l.expiresAt, l.source,
      l.purchaseId ?? null, l.batchId ?? null, now,
    );
  const lotId = Number(r.lastInsertRowid);
  const code = l.lotCode?.trim() || `${item.sku}-L${String(lotId).padStart(4, '0')}`;
  db.prepare('UPDATE stock_lots SET lot_code = ? WHERE id = ?').run(code, lotId);
  db.prepare(
    `INSERT INTO stock_movements (item_id, lot_id, change, reason, ref_type, ref_id, unit_cost, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(l.itemId, lotId, l.quantity, l.reason, l.refType ?? null, l.refId ?? null, cost, l.note ?? null, now);
  if (l.unitCost != null) {
    const total = before + l.quantity;
    const avg = before > EPS ? (before * item.unit_cost + l.quantity * l.unitCost) / total : l.unitCost;
    db.prepare('UPDATE items SET unit_cost = ?, updated_at = ? WHERE id = ?').run(avg, now, l.itemId);
  }
  return db.prepare('SELECT * FROM stock_lots WHERE id = ?').get(lotId) as unknown as StockLot;
}

export interface Allocation {
  lot_id: number;
  lot_code: string;
  quantity: number;
  unit_cost: number;
  expires_at: string | null;
}

export class InsufficientStock extends HttpError {
  constructor(item: Pick<Item, 'name' | 'unit'>, needed: number, available: number) {
    super(409, `Not enough ${item.name}: need ${round(needed)} ${item.unit}, have ${round(available)} ${item.unit}`);
  }
}
const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Takes stock first-expired-first-out (or from one lot), logging a movement per lot touched.
 * Throws InsufficientStock unless allowShort, in which case it takes what exists and reports the rest.
 * Call inside a transaction.
 */
export function consume(
  db: Db,
  itemId: number,
  quantity: number,
  reason: MovementReason,
  opts: { refType?: string; refId?: number; note?: string | null; lotId?: number | null; allowShort?: boolean } = {},
): { allocations: Allocation[]; shortfall: number } {
  if (!(quantity > 0)) throw new HttpError(400, 'Quantity must be more than zero');
  const item = getItem(db, itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  const lots = (
    opts.lotId
      ? db.prepare('SELECT * FROM stock_lots WHERE id = ? AND item_id = ? AND quantity_remaining > 0').all(opts.lotId, itemId)
      : db
          .prepare(
            `SELECT * FROM stock_lots WHERE item_id = ? AND quantity_remaining > 0
             ORDER BY expires_at IS NULL, expires_at, received_at, id`,
          )
          .all(itemId)
  ) as unknown as StockLot[];
  const available = lots.reduce((s, l) => s + l.quantity_remaining, 0);
  if (available + EPS < quantity && !opts.allowShort) throw new InsufficientStock(item, quantity, available);

  const now = iso();
  const take = db.prepare('UPDATE stock_lots SET quantity_remaining = quantity_remaining - ? WHERE id = ?');
  const log = db.prepare(
    `INSERT INTO stock_movements (item_id, lot_id, change, reason, ref_type, ref_id, unit_cost, note, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const allocations: Allocation[] = [];
  let left = quantity;
  for (const lot of lots) {
    if (left <= EPS) break;
    const q = Math.min(left, lot.quantity_remaining);
    take.run(q, lot.id);
    log.run(itemId, lot.id, -q, reason, opts.refType ?? null, opts.refId ?? null, lot.unit_cost, opts.note ?? null, now);
    allocations.push({ lot_id: lot.id, lot_code: lot.lot_code, quantity: q, unit_cost: lot.unit_cost, expires_at: lot.expires_at });
    left -= q;
  }
  return { allocations, shortfall: Math.max(0, left) };
}

/** Manual stock changes: opening stock, count corrections, wastage and returns. */
export function adjustStock(db: Db, itemId: number, input: AdjustmentInput) {
  const item = getItem(db, itemId);
  if (!item) throw new HttpError(404, 'Item not found');
  if (input.change === 0) throw new HttpError(400, 'Enter a quantity');
  if (input.reason === 'wastage' && input.change > 0) throw new HttpError(400, 'Wastage removes stock');
  return transaction(db, () => {
    if (input.change > 0) {
      addLot(db, {
        itemId,
        quantity: input.change,
        unitCost: input.unit_cost ?? null,
        lotCode: input.lot_code ?? null,
        expiresAt: input.expires_at ?? null,
        source: input.reason === 'return' ? 'return' : input.reason === 'opening' ? 'opening' : 'adjustment',
        reason: input.reason,
        note: input.note,
      });
    } else {
      consume(db, itemId, -input.change, input.reason, { note: input.note, lotId: input.lot_id ?? null });
    }
    return getItemDetail(db, itemId)!;
  });
}

// ---------- alerts ----------

export function inventoryAlerts(db: Db, now = new Date()): InventoryAlert[] {
  const alerts: InventoryAlert[] = [];
  for (const it of listItems(db)) {
    if (it.is_bundle || it.reorder_level == null) continue;
    if (it.on_hand <= EPS)
      alerts.push({ kind: 'out_of_stock', item_id: it.id, sku: it.sku, name: it.name, stage: it.stage, message: 'Out of stock', on_hand: 0, reorder_level: it.reorder_level, unit: it.unit });
    else if (it.low)
      alerts.push({ kind: 'low_stock', item_id: it.id, sku: it.sku, name: it.name, stage: it.stage, message: 'At or below reorder level', on_hand: it.on_hand, reorder_level: it.reorder_level, unit: it.unit });
  }
  const lots = db
    .prepare(
      `SELECT l.id, l.lot_code, l.expires_at, l.quantity_remaining, i.id AS item_id, i.sku, i.name, i.stage, i.unit
       FROM stock_lots l JOIN items i ON i.id = l.item_id
       WHERE l.quantity_remaining > 0 AND l.expires_at IS NOT NULL AND i.active = 1
       ORDER BY l.expires_at`,
    )
    .all() as { id: number; lot_code: string; expires_at: string; quantity_remaining: number; item_id: number; sku: string; name: string; stage: ItemStage; unit: string }[];
  for (const l of lots) {
    const days = Math.floor((new Date(l.expires_at).getTime() - now.getTime()) / DAY);
    if (days < 0)
      alerts.push({ kind: 'expired', item_id: l.item_id, sku: l.sku, name: l.name, stage: l.stage, lot_id: l.id, lot_code: l.lot_code, expires_at: l.expires_at, on_hand: l.quantity_remaining, unit: l.unit, message: `Lot ${l.lot_code} has expired` });
    else if (days <= EXPIRY_WARN_DAYS[l.stage])
      alerts.push({ kind: 'expiring', item_id: l.item_id, sku: l.sku, name: l.name, stage: l.stage, lot_id: l.id, lot_code: l.lot_code, expires_at: l.expires_at, on_hand: l.quantity_remaining, unit: l.unit, message: days === 0 ? `Lot ${l.lot_code} expires today` : `Lot ${l.lot_code} expires in ${days} ${days === 1 ? 'day' : 'days'}` });
  }
  const order: Record<InventoryAlert['kind'], number> = { out_of_stock: 0, short_for_orders: 1, expired: 2, low_stock: 3, runs_out_soon: 4, count_gap: 5, expiring: 6 };
  return alerts.sort((a, b) => order[a.kind] - order[b.kind]);
}

// ---------- catalogue ----------

type Seed = Omit<ItemInput, 'reorder_level' | 'components'> & { reorder_level?: null; bundle_of?: string[] };

const meat = (sku: string, name: string): Seed => ({
  sku, name, stage: 'pre_production', category: 'meat', unit: 'g', purchase_unit: 'kg', purchase_factor: 1000,
  cold_storage: true, notes: 'Record the supplier lot number and use-by date on every delivery.',
});
const dry = (sku: string, name: string, category: ItemCategory = 'spice', extra: Partial<Seed> = {}): Seed => ({
  sku, name, stage: 'pre_production', category, unit: 'g', purchase_unit: 'kg', purchase_factor: 1000, ...extra,
});
const liquid = (sku: string, name: string): Seed => ({
  sku, name, stage: 'pre_production', category: 'sauce', unit: 'ml', purchase_unit: 'l', purchase_factor: 1000,
});
const piece = (sku: string, name: string, stage: ItemStage, category: ItemCategory, unit = 'pcs'): Seed => ({
  sku, name, stage, category, unit, purchase_unit: unit, purchase_factor: 1,
});
const jerky = (sku: string, name: string, grams: number, price: number): Seed => ({
  sku, name, stage: 'finished', category: 'jerky', unit: 'pcs', purchase_unit: 'pcs', purchase_factor: 1,
  shelf_life_days: 180, pack_grams: grams, sale_price: price,
});
const combo = (sku: string, name: string, price: number, of: string[]): Seed => ({
  sku, name, stage: 'finished', category: 'bundle', unit: 'pcs', purchase_unit: 'pcs', purchase_factor: 1,
  sale_price: price, is_bundle: true, bundle_of: of,
});

const FLAVOURS: [string, string, number, number][] = [
  ['OGB', 'Original Smoked Beef Jerky', 50, 300],
  ['FHB', 'Flaming Hot Beef Jerky', 50, 300],
  ['SBB', 'Sweet Barbecue Beef Jerky', 50, 300],
  ['GJB', 'Ghost Jerky (Beef)', 25, 199],
  ['OGC', 'Original Smoked Chicken Jerky', 50, 300],
  ['FHC', 'Flaming Hot Chicken Jerky', 50, 300],
];

export const CATALOGUE: Seed[] = [
  // A. Pre-production
  meat('BEEF', 'Beef'),
  meat('CHICKEN', 'Chicken'),
  dry('BLACK-PEPPER', 'Black pepper'),
  dry('RED-CHILLI', 'Red chilli'),
  dry('GARLIC-POWDER', 'Garlic powder'),
  dry('ONION-POWDER', 'Onion powder'),
  dry('SUGAR', 'Sugar'),
  dry('MSG', 'MSG', 'additive'),
  dry('IG', 'Disodium ribonucleotide (I+G)', 'additive'),
  dry('CITRIC-ACID', 'Citric acid', 'additive'),
  dry('INSTACURE', 'Instacure', 'additive', {
    regulated: true,
    notes: 'Regulated curing agent. Recipes must state an exact grams-per-kg dose; follow the supplier and FSSAI limits.',
  }),
  liquid('WORCESTERSHIRE', 'Worcestershire sauce'),
  dry('GINGER-GARLIC', 'Ginger garlic paste', 'sauce'),
  liquid('VINEGAR', 'Vinegar'),
  liquid('HOT-SAUCE', 'Hot sauce'),
  liquid('RED-CHILLI-SAUCE', 'Red chilli sauce'),
  liquid('BBQ-SAUCE', 'Barbecue sauce'),
  liquid('LIQUID-SMOKE', 'Liquid smoke'),
  liquid('GHOST-SAUCE', 'Ghost sauce'),
  liquid('SOY-SAUCE', 'Soy sauce'),
  // B. Post-production
  piece('POUCH-50', 'Black zip pouch (50g pack)', 'post_production', 'pouch'),
  piece('POUCH-25', 'Black zip pouch (25g pack)', 'post_production', 'pouch'),
  piece('PILLOW-5X7', 'Inner transparent pillow pouch (5x7)', 'post_production', 'pouch'),
  piece('O2-ABSORBER', 'Oxygen absorbers', 'post_production', 'preservation'),
  ...FLAVOURS.map(([sku, name]) => piece(`LABEL-${sku}`, `Product labels: ${name}`, 'post_production', 'label')),
  {
    ...piece('NITROGEN', 'Nitrogen', 'post_production', 'gas', 'cylinder'),
    notes: 'Tracked by cylinder. Log a swap when a cylinder is replaced.',
  },
  // C. Packing
  piece('COURIER-S', 'Courier cover (small)', 'packing', 'courier'),
  piece('COURIER-M', 'Courier cover (mid)', 'packing', 'courier'),
  piece('COURIER-L', 'Courier cover (large)', 'packing', 'courier'),
  {
    ...piece('SHIP-LABEL', 'Thermal shipping labels', 'packing', 'shipping_label', 'labels'),
    notes: 'Set the purchase unit to "roll" and the labels per roll once you know your roll size.',
  },
  piece('RIBBON', 'Thermal printer ribbon roll', 'packing', 'shipping_label', 'roll'),
  piece('BOX', 'Boxes', 'packing', 'box'),
  piece('THANK-YOU', 'Thank-you cards', 'packing', 'insert'),
  piece('STICKERS', 'Sticker sheets', 'packing', 'insert'),
  piece('TAPE', 'Packing tape', 'packing', 'insert', 'roll'),
  // D. Finished goods
  ...FLAVOURS.map(([sku, name, grams, price]) => jerky(sku, name, grams, price)),
  combo('CMBO_BEEF', 'Bold Beef Trio', 850, ['OGB', 'FHB', 'SBB']),
  combo('CMBO_ALL', 'Ultimate Jerky Pack', 1450, ['OGB', 'FHB', 'SBB', 'OGC', 'FHC', 'GJB']),
  combo('CMBO_CHKN', 'Winner Winner Chicken Dinner', 550, ['OGC', 'FHC']),
];

/** Loads the item catalogue once. Stock, costs and reorder levels start empty for the team to fill in. */
export function ensureCatalogue(db: Db) {
  if (getSetting(db, 'erp_catalogue_seeded')) return;
  transaction(db, () => {
    for (const s of CATALOGUE) {
      if (getItemBySku(db, s.sku)) continue;
      const { bundle_of, ...input } = s;
      const item = createItem(db, { ...input, reorder_level: null });
      if (bundle_of)
        writeComponents(
          db,
          item.id,
          bundle_of.map((sku) => ({ component_id: getItemBySku(db, sku)!.id, quantity: 1 })),
        );
    }
    setSetting(db, 'erp_catalogue_seeded', '1');
  });
}

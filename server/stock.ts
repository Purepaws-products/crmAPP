// Stock as the team sees it: what's on hand, what open orders still need, how fast it's being used,
// and the staff stock app's add / remove / count entries. Every change goes through lots and
// movements (inventory.ts), so the staff app, purchases, production and shipped orders all keep
// the same figures.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addLot, consume, getItem, inventoryAlerts, listItems } from './inventory.ts';
import { stockNeeds } from './orders.ts';
import {
  COUNT_FLAG_SHARE,
  type InventoryAlert,
  type MovementReason,
  type StockEntry,
  type StockEntryInput,
  type StockOverview,
  type StockRow,
} from '../shared/erp.ts';

const iso = (d = new Date()) => d.toISOString();
const DAY = 86_400_000;
const EPS = 1e-9;
const round = (n: number) => Math.round(n * 1000) / 1000;

/** How far back usage is averaged. */
const USE_DAYS = 30;
/** Warn when available stock covers fewer days than this at the current rate of use. */
export const RUNS_OUT_DAYS = 7;
/** Staff can undo their entries for this long. */
const UNDO_HOURS = 48;

/** Movements that count as using stock up (not corrections, wastage or undo). */
const USE_REASONS: MovementReason[] = ['order', 'dispatch', 'production_use', 'consignment', 'used', 'sample'];

/** Stock needed by orders that are New (not shipped yet), per item, with combos split into pouches. */
export function reservedStock(db: Db): Map<number, number> {
  const out = new Map<number, number>();
  const lines = db
    .prepare(
      `SELECT oi.item_id, oi.sku, oi.name, oi.quantity FROM order_items oi JOIN orders o ON o.id = oi.order_id
       WHERE o.stage IN ('new', 'packing') AND o.history_only = 0`,
    )
    .all() as { item_id: number | null; sku: string; name: string; quantity: number }[];
  const { needs } = stockNeeds(db, lines);
  for (const [id, q] of needs) out.set(id, (out.get(id) ?? 0) + q);
  return out;
}

function dailyUse(db: Db, now: Date): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT item_id, -SUM(change) AS used FROM stock_movements
       WHERE change < 0 AND created_at >= ? AND reason IN (${USE_REASONS.map(() => '?').join(', ')})
       GROUP BY item_id`,
    )
    .all(iso(new Date(now.getTime() - USE_DAYS * DAY)), ...USE_REASONS) as { item_id: number; used: number }[];
  // Undone entries put stock back; take them off the usage too.
  const undone = db
    .prepare(
      `SELECT m.item_id, SUM(m.change) AS back FROM stock_movements m
       WHERE m.reason = 'undo' AND m.change > 0 AND m.created_at >= ? GROUP BY m.item_id`,
    )
    .all(iso(new Date(now.getTime() - USE_DAYS * DAY))) as { item_id: number; back: number }[];
  const map = new Map(rows.map((r) => [r.item_id, r.used]));
  for (const u of undone) map.set(u.item_id, Math.max(0, (map.get(u.item_id) ?? 0) - u.back));
  return new Map([...map].map(([k, v]) => [k, v / USE_DAYS]));
}

/** Every stocked item (combos excluded: they hold no stock of their own) with live figures. */
export function stockRows(db: Db, now = new Date()): StockRow[] {
  const reserved = reservedStock(db);
  const use = dailyUse(db, now);
  const counted = new Map(
    (db.prepare("SELECT item_id, MAX(created_at) AS at FROM stock_entries WHERE mode = 'count' AND undone_at IS NULL GROUP BY item_id").all() as {
      item_id: number;
      at: string;
    }[]).map((r) => [r.item_id, r.at]),
  );
  return listItems(db)
    .filter((i) => !i.is_bundle)
    .map((i) => {
      const r = reserved.get(i.id) ?? 0;
      const available = i.on_hand - r;
      const d = use.get(i.id) ?? 0;
      return {
        id: i.id,
        sku: i.sku,
        name: i.name,
        stage: i.stage,
        category: i.category,
        unit: i.unit,
        purchase_unit: i.purchase_unit,
        purchase_factor: i.purchase_factor,
        on_hand: round(i.on_hand),
        reserved: round(r),
        available: round(available),
        reorder_level: i.reorder_level,
        low: i.reorder_level != null && available <= i.reorder_level + EPS,
        daily_use: round(d),
        days_left: d > EPS ? Math.max(0, Math.floor(Math.max(0, available) / d)) : null,
        next_expiry: i.next_expiry,
        last_count_at: counted.get(i.id) ?? null,
      };
    });
}

/**
 * All stock alerts, most urgent first. On top of the expiry alerts from inventory.ts:
 *  - out of stock: nothing left of something on reorder watch, in use, or needed by an order
 *  - short for orders: New orders need more than is on hand
 *  - low: available (after New orders) at or below the item's reorder level
 *  - runs out soon: under a week left at the last 30 days' rate of use
 *  - count gap: a staff count far from the app's figure, not reviewed yet
 */
export function stockAlerts(db: Db, now = new Date(), rows = stockRows(db, now)): InventoryAlert[] {
  const alerts: InventoryAlert[] = [];
  for (const i of rows) {
    const base = { item_id: i.id, sku: i.sku, name: i.name, stage: i.stage, unit: i.unit, on_hand: i.on_hand, reorder_level: i.reorder_level };
    const watched = i.reorder_level != null || i.daily_use > EPS || i.reserved > EPS;
    if (i.on_hand <= EPS && watched) {
      alerts.push({ ...base, kind: 'out_of_stock', message: i.reserved > EPS ? `Out of stock; New orders need ${round(i.reserved)} ${i.unit}` : 'Out of stock' });
    } else if (i.available < -EPS) {
      alerts.push({ ...base, kind: 'short_for_orders', message: `New orders need ${round(-i.available)} ${i.unit} more than is on hand` });
    } else if (i.low) {
      alerts.push({ ...base, kind: 'low_stock', message: 'At or below reorder level' });
    } else if (i.days_left != null && i.days_left < RUNS_OUT_DAYS) {
      alerts.push({ ...base, kind: 'runs_out_soon', message: i.days_left === 0 ? 'Runs out today at the current rate' : `About ${i.days_left} ${i.days_left === 1 ? 'day' : 'days'} left at the current rate` });
    }
  }
  // Expiry alerts as before.
  for (const a of inventoryAlerts(db, now)) if (a.kind === 'expiring' || a.kind === 'expired') alerts.push(a);
  const gaps = db
    .prepare(
      `SELECT e.id, e.item_id, e.quantity, e.expected, i.sku, i.name, i.stage, i.unit FROM stock_entries e JOIN items i ON i.id = e.item_id
       WHERE e.flagged = 1 AND e.reviewed_at IS NULL AND e.undone_at IS NULL ORDER BY e.id DESC`,
    )
    .all() as { id: number; item_id: number; quantity: number; expected: number; sku: string; name: string; stage: StockRow['stage']; unit: string }[];
  for (const g of gaps)
    alerts.push({
      kind: 'count_gap',
      item_id: g.item_id,
      sku: g.sku,
      name: g.name,
      stage: g.stage,
      unit: g.unit,
      on_hand: g.quantity,
      entry_id: g.id,
      message: `Counted ${round(g.quantity)} ${g.unit}; the app had ${round(g.expected)} ${g.unit}`,
    });
  const order: Record<InventoryAlert['kind'], number> = { out_of_stock: 0, short_for_orders: 1, expired: 2, low_stock: 3, runs_out_soon: 4, count_gap: 5, expiring: 6 };
  return alerts.sort((a, b) => order[a.kind] - order[b.kind]);
}

// ---------- staff entries ----------

const ENTRY_SQL = `SELECT e.*, i.name AS item_name, i.unit FROM stock_entries e JOIN items i ON i.id = e.item_id`;

type EntryRow = Omit<StockEntry, 'flagged' | 'can_undo'> & { flagged: number };

function toEntry(db: Db, r: EntryRow, now: Date): StockEntry {
  const recent = now.getTime() - new Date(r.created_at).getTime() < UNDO_HOURS * 3_600_000;
  return { ...r, flagged: !!r.flagged, can_undo: !r.undone_at && recent && r.change !== 0 && undoBlocker(db, r.id) === null };
}

export function recentEntries(db: Db, opts: { limit?: number; itemId?: number; flagged?: boolean } = {}, now = new Date()): StockEntry[] {
  const where: string[] = [];
  const params: number[] = [];
  if (opts.itemId) {
    where.push('e.item_id = ?');
    params.push(opts.itemId);
  }
  if (opts.flagged) where.push('e.flagged = 1 AND e.reviewed_at IS NULL AND e.undone_at IS NULL');
  return (
    db.prepare(`${ENTRY_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.id DESC LIMIT ?`).all(...params, opts.limit ?? 20) as unknown as EntryRow[]
  ).map((r) => toEntry(db, r, now));
}

const getEntry = (db: Db, id: number, now = new Date()) => {
  const r = db.prepare(`${ENTRY_SQL} WHERE e.id = ?`).get(id) as unknown as EntryRow | undefined;
  return r ? toEntry(db, r, now) : null;
};

/** Add, remove or count one item. Returns the entry, with the stock already changed. */
export function recordStock(db: Db, input: StockEntryInput, now = new Date()): StockEntry {
  const item = getItem(db, input.item_id);
  if (!item || !item.active) throw new HttpError(404, 'Item not found');
  if (item.is_bundle) throw new HttpError(400, 'Combo packs hold no stock of their own. Count their pouches instead.');
  const by = input.by.trim().slice(0, 40);
  if (!by) throw new HttpError(400, 'Enter your name first');
  const qty = round(input.quantity);
  if (!(qty >= 0) || (input.mode !== 'count' && qty <= 0)) throw new HttpError(400, 'Enter a quantity');
  const note = input.note?.trim().slice(0, 300) || null;

  return transaction(db, () => {
    const before = round(
      (db.prepare('SELECT COALESCE(SUM(quantity_remaining), 0) AS n FROM stock_lots WHERE item_id = ?').get(item.id) as { n: number }).n,
    );
    let change = 0;
    let reason: string | null = input.reason ?? null;
    let flagged = false;
    let expected: number | null = null;
    if (input.mode === 'add') change = qty;
    else if (input.mode === 'remove') {
      if (qty > before + EPS) throw new HttpError(409, `Only ${before} ${item.unit} of ${item.name} on record. Do a count if the shelf has more.`);
      change = -qty;
    } else {
      expected = before;
      change = round(qty - before);
      const firstCount = !(db.prepare('SELECT 1 FROM stock_movements WHERE item_id = ? LIMIT 1').get(item.id));
      reason = firstCount ? 'opening' : 'count';
      flagged = !firstCount && Math.abs(change) > EPS && (before <= EPS || Math.abs(change) / before > COUNT_FLAG_SHARE);
    }
    const r = db
      .prepare(
        `INSERT INTO stock_entries (item_id, mode, quantity, change, expected, reason, note, entered_by, flagged, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(item.id, input.mode, qty, change, expected, reason, note, by, flagged ? 1 : 0, iso(now));
    const entryId = Number(r.lastInsertRowid);
    const ref = { refType: 'stock_entry', refId: entryId };
    const movementNote = [by, note].filter(Boolean).join(': ');
    if (change > EPS) {
      const movementReason: MovementReason =
        input.mode === 'count' ? (reason === 'opening' ? 'opening' : 'count') : input.reason === 'return' ? 'return' : input.reason === 'other' ? 'adjustment' : 'received';
      addLot(db, {
        itemId: item.id,
        quantity: change,
        unitCost: null,
        lotCode: null,
        expiresAt: input.expires_at || null,
        source: movementReason === 'opening' ? 'opening' : movementReason === 'return' ? 'return' : 'adjustment',
        reason: movementReason,
        note: movementNote,
        ...ref,
      });
    } else if (change < -EPS) {
      const movementReason: MovementReason =
        input.mode === 'count' ? 'count' : input.reason === 'wastage' ? 'wastage' : input.reason === 'sample' ? 'sample' : input.reason === 'other' ? 'adjustment' : 'used';
      consume(db, item.id, -change, movementReason, { ...ref, note: movementNote, allowShort: input.mode === 'count' });
    }
    return getEntry(db, entryId, now)!;
  });
}

/** Why an entry can't be undone, or null. Added stock must still be in its lot. */
function undoBlocker(db: Db, entryId: number): string | null {
  const moves = db
    .prepare("SELECT m.lot_id, m.change, l.quantity_remaining FROM stock_movements m JOIN stock_lots l ON l.id = m.lot_id WHERE m.ref_type = 'stock_entry' AND m.ref_id = ? AND m.reason != 'undo'")
    .all(entryId) as { lot_id: number; change: number; quantity_remaining: number }[];
  for (const m of moves) if (m.change > 0 && m.quantity_remaining + EPS < m.change) return 'Some of this stock has already been used, so it can’t be undone. Do a count instead.';
  return null;
}

export function undoEntry(db: Db, id: number, by: string, now = new Date()): StockEntry {
  const e = getEntry(db, id, now);
  if (!e) throw new HttpError(404, 'Entry not found');
  if (e.undone_at) return e;
  if (now.getTime() - new Date(e.created_at).getTime() > UNDO_HOURS * 3_600_000) throw new HttpError(409, `Entries can be undone for ${UNDO_HOURS} hours. Do a count instead.`);
  const blocked = undoBlocker(db, id);
  if (blocked) throw new HttpError(409, blocked);
  return transaction(db, () => {
    const moves = db
      .prepare("SELECT item_id, lot_id, change, unit_cost FROM stock_movements WHERE ref_type = 'stock_entry' AND ref_id = ? AND reason != 'undo'")
      .all(id) as { item_id: number; lot_id: number; change: number; unit_cost: number | null }[];
    const at = iso(now);
    for (const m of moves) {
      db.prepare('UPDATE stock_lots SET quantity_remaining = quantity_remaining - ? WHERE id = ?').run(m.change, m.lot_id);
      db.prepare(
        `INSERT INTO stock_movements (item_id, lot_id, change, reason, ref_type, ref_id, unit_cost, note, created_at)
         VALUES (?, ?, ?, 'undo', 'stock_entry', ?, ?, ?, ?)`,
      ).run(m.item_id, m.lot_id, -m.change, id, m.unit_cost, `Undone by ${by.trim().slice(0, 40) || 'staff'}`, at);
    }
    db.prepare('UPDATE stock_entries SET undone_at = ?, undone_by = ? WHERE id = ?').run(at, by.trim().slice(0, 40) || null, id);
    return getEntry(db, id, now)!;
  });
}

export function reviewEntry(db: Db, id: number, now = new Date()) {
  const r = db.prepare('UPDATE stock_entries SET reviewed_at = ? WHERE id = ? AND flagged = 1').run(iso(now), id);
  if (!r.changes) throw new HttpError(404, 'Entry not found');
  return getEntry(db, id, now)!;
}

export function stockOverview(db: Db, now = new Date()): StockOverview {
  const items = stockRows(db, now);
  return {
    items,
    alerts: stockAlerts(db, now, items),
    recent: recentEntries(db, { limit: 15 }, now),
    to_review: (db.prepare('SELECT COUNT(*) AS n FROM stock_entries WHERE flagged = 1 AND reviewed_at IS NULL AND undone_at IS NULL').get() as { n: number }).n,
  };
}

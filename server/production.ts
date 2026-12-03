// Recipes and production batches.
//
// A batch deducts stock in two steps:
//  1. Start (Prep): the meat and every ingredient are taken first-expiry-first-out.
//  2. Finish packing: pouches, absorbers, labels etc. are taken, and the finished pouches are added
//     as a stock lot coded with the batch code, best-before = packing date + the product's shelf life.
// Every deduction is a stock movement with ref_type 'batch', which is what traceability reads.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addLot, consume, getItem, onHand } from './inventory.ts';
import {
  BATCH_FLOW,
  type Batch,
  type BatchCompleteInput,
  type BatchDetail,
  type BatchInputLine,
  type BatchStartInput,
  type BatchStatus,
  type Recipe,
  type RecipeInput,
  type RecipeLine,
  type RecipeSummary,
} from '../shared/erp.ts';

const iso = () => new Date().toISOString();
const DEFAULT_SHELF_LIFE_DAYS = 180;

// ---------- recipes ----------

function requireProduct(db: Db, productId: number) {
  const p = getItem(db, productId);
  if (!p || p.stage !== 'finished' || p.is_bundle) throw new HttpError(404, 'Product not found. Recipes belong to single finished products.');
  return p;
}

export function getRecipe(db: Db, productId: number): Recipe | null {
  const product = requireProduct(db, productId);
  const r = db.prepare('SELECT * FROM recipes WHERE product_id = ?').get(productId) as
    | { id: number; meat_item_id: number | null; yield_pct: number | null; notes: string | null; updated_at: string }
    | undefined;
  if (!r) return null;
  const lines = (
    db
      .prepare(
        `SELECT rl.item_id, i.sku, i.name, i.unit, i.stage, rl.basis, rl.quantity, i.unit_cost, i.regulated
         FROM recipe_lines rl JOIN items i ON i.id = rl.item_id
         WHERE rl.recipe_id = ? ORDER BY rl.basis, rl.id`,
      )
      .all(r.id) as unknown as (Omit<RecipeLine, 'on_hand' | 'regulated'> & { regulated: number })[]
  ).map((l) => ({ ...l, regulated: !!l.regulated, on_hand: onHand(db, l.item_id) }));
  const meat = r.meat_item_id ? getItem(db, r.meat_item_id) : null;
  const perKg = lines.filter((l) => l.basis === 'per_kg_meat').reduce((s, l) => s + l.quantity * l.unit_cost, 0) + (meat ? meat.unit_cost * 1000 : 0);
  const perPouch = lines.filter((l) => l.basis === 'per_pouch').reduce((s, l) => s + l.quantity * l.unit_cost, 0);
  // Pouches per kg of raw meat = (1000 g × yield) / pouch weight.
  const pouchesPerKg = r.yield_pct && product.pack_grams ? (1000 * r.yield_pct) / 100 / product.pack_grams : null;
  return {
    id: r.id,
    product_id: product.id,
    product_sku: product.sku,
    product_name: product.name,
    pack_grams: product.pack_grams,
    sale_price: product.sale_price,
    meat_item_id: r.meat_item_id,
    meat_name: meat?.name ?? null,
    meat_unit_cost: meat?.unit_cost ?? 0,
    yield_pct: r.yield_pct,
    notes: r.notes,
    lines,
    updated_at: r.updated_at,
    est_cost_per_kg_meat: perKg,
    est_packaging_per_pouch: perPouch,
    est_cost_per_pouch: pouchesPerKg ? perKg / pouchesPerKg + perPouch : null,
  };
}

export function listRecipes(db: Db): RecipeSummary[] {
  const products = db
    .prepare(`SELECT id FROM items WHERE stage = 'finished' AND is_bundle = 0 AND active = 1 ORDER BY sku`)
    .all() as { id: number }[];
  const lastBatch = db.prepare(
    `SELECT ingredient_cost + packaging_cost AS cost, pouches FROM production_batches
     WHERE product_id = ? AND status = 'ready' AND pouches > 0 ORDER BY packed_at DESC, id DESC LIMIT 1`,
  );
  return products.map(({ id }) => {
    const p = getItem(db, id)!;
    const r = getRecipe(db, id);
    const last = lastBatch.get(id) as { cost: number; pouches: number } | undefined;
    return {
      product_id: p.id,
      product_sku: p.sku,
      product_name: p.name,
      sale_price: p.sale_price,
      pack_grams: p.pack_grams,
      recipe_id: r?.id ?? null,
      line_count: r?.lines.length ?? 0,
      yield_pct: r?.yield_pct ?? null,
      est_cost_per_pouch: r?.est_cost_per_pouch ?? null,
      last_batch_cost_per_pouch: last ? last.cost / last.pouches : null,
    };
  });
}

export function saveRecipe(db: Db, productId: number, input: RecipeInput): Recipe {
  requireProduct(db, productId);
  if (input.meat_item_id != null) {
    const meat = getItem(db, input.meat_item_id);
    if (!meat || meat.stage !== 'pre_production') throw new HttpError(400, 'Choose the meat from pre-production items');
  }
  const seen = new Set<string>();
  for (const l of input.lines) {
    const item = getItem(db, l.item_id);
    if (!item || item.is_bundle) throw new HttpError(400, 'A recipe item was not found');
    if (l.basis === 'per_kg_meat' && item.stage !== 'pre_production') throw new HttpError(400, `${item.name} isn't a pre-production ingredient`);
    if (l.basis === 'per_pouch' && item.stage !== 'post_production') throw new HttpError(400, `${item.name} isn't post-production packaging`);
    if (l.item_id === input.meat_item_id) throw new HttpError(400, 'The meat is set separately; leave it out of the ingredients');
    const key = `${l.basis}:${l.item_id}`;
    if (seen.has(key)) throw new HttpError(400, `${item.name} is listed twice`);
    seen.add(key);
  }
  const now = iso();
  transaction(db, () => {
    const existing = db.prepare('SELECT id FROM recipes WHERE product_id = ?').get(productId) as { id: number } | undefined;
    let id: number;
    if (existing) {
      id = existing.id;
      db.prepare('UPDATE recipes SET meat_item_id = ?, yield_pct = ?, notes = ?, updated_at = ? WHERE id = ?').run(
        input.meat_item_id, input.yield_pct, input.notes, now, id,
      );
      db.prepare('DELETE FROM recipe_lines WHERE recipe_id = ?').run(id);
    } else {
      id = Number(
        db
          .prepare('INSERT INTO recipes (product_id, meat_item_id, yield_pct, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(productId, input.meat_item_id, input.yield_pct, input.notes, now, now).lastInsertRowid,
      );
    }
    const ins = db.prepare('INSERT INTO recipe_lines (recipe_id, item_id, basis, quantity) VALUES (?, ?, ?, ?)');
    for (const l of input.lines) ins.run(id, l.item_id, l.basis, l.quantity);
  });
  return getRecipe(db, productId)!;
}

// ---------- batches ----------

const BATCH_SQL = `
  SELECT b.*, i.sku AS product_sku, i.name AS product_name, i.sale_price, i.pack_grams,
         CASE WHEN b.pouches > 0 THEN (b.ingredient_cost + b.packaging_cost) / b.pouches END AS cost_per_pouch
  FROM production_batches b JOIN items i ON i.id = b.product_id`;

export function listBatches(db: Db, opts: { productId?: number; open?: boolean; limit?: number } = {}): Batch[] {
  const where: string[] = [];
  const params: (number | string)[] = [];
  if (opts.productId) {
    where.push('b.product_id = ?');
    params.push(opts.productId);
  }
  if (opts.open === true) where.push("b.status NOT IN ('ready', 'cancelled')");
  if (opts.open === false) where.push("b.status IN ('ready', 'cancelled')");
  return db
    .prepare(`${BATCH_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY b.started_at DESC, b.id DESC LIMIT ?`)
    .all(...params, opts.limit ?? 300) as unknown as Batch[];
}

function inputLines(db: Db, batchId: number, reason: 'production_use'): BatchInputLine[] {
  return db
    .prepare(
      `SELECT m.item_id, i.sku, i.name, i.unit, i.stage, m.lot_id, l.lot_code, l.expires_at, -m.change AS quantity, m.unit_cost
       FROM stock_movements m JOIN items i ON i.id = m.item_id LEFT JOIN stock_lots l ON l.id = m.lot_id
       WHERE m.ref_type = 'batch' AND m.ref_id = ? AND m.reason = ? ORDER BY m.id`,
    )
    .all(batchId, reason) as unknown as BatchInputLine[];
}

export function getBatch(db: Db, id: number): BatchDetail | null {
  const b = db.prepare(`${BATCH_SQL} WHERE b.id = ?`).get(id) as unknown as Batch | undefined;
  if (!b) return null;
  const used = inputLines(db, id, 'production_use') as (BatchInputLine & { stage: string })[];
  return {
    ...b,
    ingredients: used.filter((l) => l.stage === 'pre_production'),
    packaging: used.filter((l) => l.stage !== 'pre_production'),
    output_lot: b.output_lot_id ? (db.prepare('SELECT * FROM stock_lots WHERE id = ?').get(b.output_lot_id) as never) : null,
    events: db.prepare('SELECT id, status, note, created_at FROM batch_events WHERE batch_id = ? ORDER BY id').all(id) as never,
  };
}

function nextCode(db: Db, sku: string) {
  const rows = db.prepare('SELECT code FROM production_batches WHERE code LIKE ?').all(`${sku}%`) as { code: string }[];
  const re = new RegExp(`^${sku.replace(/[^A-Z0-9]/gi, '')}(\\d+)$`, 'i');
  const max = rows.reduce((m, r) => Math.max(m, Number(re.exec(r.code)?.[1] ?? 0)), 0);
  return `${sku.replace(/[^A-Z0-9]/gi, '')}${String(max + 1).padStart(3, '0')}`;
}

const logEvent = (db: Db, batchId: number, status: BatchStatus, note: string | null = null) =>
  db.prepare('INSERT INTO batch_events (batch_id, status, note, created_at) VALUES (?, ?, ?, ?)').run(batchId, status, note, iso());

/** Merges repeated items so each is deducted once. */
function merge(lines: { item_id: number; quantity: number }[]) {
  const m = new Map<number, number>();
  for (const l of lines) if (l.quantity > 0) m.set(l.item_id, (m.get(l.item_id) ?? 0) + l.quantity);
  return [...m].map(([item_id, quantity]) => ({ item_id, quantity }));
}

/** Step 1: create the batch and take the meat and ingredients out of stock. */
export function startBatch(db: Db, input: BatchStartInput): BatchDetail {
  const product = requireProduct(db, input.product_id);
  if (!(input.raw_meat_g > 0)) throw new HttpError(400, 'Enter the raw meat weight');
  const lines = merge(input.ingredients);
  if (!lines.length) throw new HttpError(400, 'Add the meat and ingredients used');
  for (const l of lines) {
    const item = getItem(db, l.item_id);
    if (!item || item.stage !== 'pre_production') throw new HttpError(400, 'Batch ingredients must be pre-production items');
  }
  const recipe = db.prepare('SELECT yield_pct FROM recipes WHERE product_id = ?').get(product.id) as { yield_pct: number | null } | undefined;
  const id = transaction(db, () => {
    const now = iso();
    const r = db
      .prepare(
        `INSERT INTO production_batches (code, product_id, meat_item_id, status, raw_meat_g, expected_yield_pct, started_at, notes, created_at, updated_at)
         VALUES (?, ?, ?, 'prep', ?, ?, ?, ?, ?, ?)`,
      )
      .run(nextCode(db, product.sku), product.id, input.meat_item_id, input.raw_meat_g, recipe?.yield_pct ?? null, input.started_at, input.notes, now, now);
    const batchId = Number(r.lastInsertRowid);
    const code = (db.prepare('SELECT code FROM production_batches WHERE id = ?').get(batchId) as { code: string }).code;
    let cost = 0;
    for (const l of lines) {
      const { allocations } = consume(db, l.item_id, l.quantity, 'production_use', { refType: 'batch', refId: batchId, note: `Batch ${code}` });
      cost += allocations.reduce((s, a) => s + a.quantity * a.unit_cost, 0);
    }
    db.prepare('UPDATE production_batches SET ingredient_cost = ? WHERE id = ?').run(cost, batchId);
    logEvent(db, batchId, 'prep');
    return batchId;
  });
  return getBatch(db, id)!;
}

/** Moves a batch forward through Prep → Marination → Drying → Packing. */
export function advanceBatch(db: Db, id: number, status: BatchStatus, note: string | null = null): BatchDetail {
  const b = getBatch(db, id);
  if (!b) throw new HttpError(404, 'Batch not found');
  if (status === 'ready') throw new HttpError(400, 'Finish packing to mark the batch ready');
  if (status === 'cancelled' || b.status === 'ready' || b.status === 'cancelled')
    throw new HttpError(400, `This batch is ${b.status === 'ready' ? 'already ready' : 'cancelled'}`);
  if (BATCH_FLOW.indexOf(status) <= BATCH_FLOW.indexOf(b.status)) throw new HttpError(400, 'A batch can only move forward');
  transaction(db, () => {
    db.prepare('UPDATE production_batches SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(), id);
    logEvent(db, id, status, note);
  });
  return getBatch(db, id)!;
}

const addDays = (date: string, days: number) => {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Step 2: take the packaging, add the finished pouches as a lot, and mark the batch ready for sale. */
export function completeBatch(db: Db, id: number, input: BatchCompleteInput): BatchDetail {
  const b = getBatch(db, id);
  if (!b) throw new HttpError(404, 'Batch not found');
  if (b.status === 'ready' || b.status === 'cancelled') throw new HttpError(400, `This batch is ${b.status === 'ready' ? 'already ready' : 'cancelled'}`);
  if (!Number.isInteger(input.pouches) || input.pouches <= 0) throw new HttpError(400, 'Enter how many pouches were packed');
  const product = getItem(db, b.product_id)!;
  const packaging = merge(input.packaging);
  for (const l of packaging) {
    const item = getItem(db, l.item_id);
    if (!item || item.stage !== 'post_production') throw new HttpError(400, 'Packaging must be post-production items');
  }
  const bestBefore = input.best_before ?? addDays(input.packed_at, product.shelf_life_days ?? DEFAULT_SHELF_LIFE_DAYS);
  transaction(db, () => {
    let packCost = 0;
    for (const l of packaging) {
      const { allocations } = consume(db, l.item_id, l.quantity, 'production_use', { refType: 'batch', refId: id, note: `Batch ${b.code}` });
      packCost += allocations.reduce((s, a) => s + a.quantity * a.unit_cost, 0);
    }
    const unitCost = (b.ingredient_cost + packCost) / input.pouches;
    const lot = addLot(db, {
      itemId: b.product_id,
      quantity: input.pouches,
      unitCost,
      lotCode: b.code,
      expiresAt: bestBefore,
      receivedAt: `${input.packed_at.slice(0, 10)}T12:00:00.000Z`,
      source: 'production',
      reason: 'production_output',
      batchId: id,
      refType: 'batch',
      refId: id,
      note: `Batch ${b.code}`,
    });
    db.prepare(
      `UPDATE production_batches SET status = 'ready', pouches = ?, dried_g = ?, packed_at = ?, best_before = ?,
         packaging_cost = ?, output_lot_id = ?, updated_at = ? WHERE id = ?`,
    ).run(input.pouches, input.dried_g, input.packed_at, bestBefore, packCost, lot.id, iso(), id);
    logEvent(db, id, 'ready', `${input.pouches} pouches packed`);
  });
  return getBatch(db, id)!;
}

/** Stops a batch that failed. Ingredients already used stay used (they were really consumed). */
export function cancelBatch(db: Db, id: number, note: string | null): BatchDetail {
  const b = getBatch(db, id);
  if (!b) throw new HttpError(404, 'Batch not found');
  if (b.status === 'ready' || b.status === 'cancelled') throw new HttpError(400, `This batch is ${b.status === 'ready' ? 'already ready' : 'already cancelled'}`);
  transaction(db, () => {
    db.prepare("UPDATE production_batches SET status = 'cancelled', updated_at = ? WHERE id = ?").run(iso(), id);
    logEvent(db, id, 'cancelled', note);
  });
  return getBatch(db, id)!;
}

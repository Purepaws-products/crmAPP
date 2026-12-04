// /api/erp/* : item master, stock, suppliers, purchases, alerts and database backups.
// Mounted behind requireAuth.
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import { backupDir, listBackups, snapshot } from './backup.ts';
import { attachBills, billPath, billsForPurchase, deleteBill, getBill, MAX_BILL_BYTES, saveBill } from './bills.ts';
import { transaction } from './db.ts';
import { adjustStock, createItem, getItem, getItemDetail, listItems, updateItem } from './inventory.ts';
import { recentEntries, recordStock, reviewEntry, stockAlerts, stockOverview, undoEntry } from './stock.ts';
import {
  createSupplier,
  deleteSupplier,
  getPurchase,
  getSupplier,
  listPurchases,
  listSuppliers,
  recordPurchase,
  updateSupplier,
} from './purchasing.ts';
import { advanceBatch, cancelBatch, completeBatch, getBatch, getRecipe, listBatches, listRecipes, saveRecipe, startBatch } from './production.ts';
import { ADD_REASONS, BATCH_STATUSES, ITEM_CATEGORIES, ITEM_STAGES, RECIPE_BASES, REMOVE_REASONS, STOCK_MODES } from '../shared/erp.ts';

const text = (max = 2000) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}/, 'Use a date like 2026-12-31')
  .nullish()
  .or(z.literal(''))
  .transform((v) => (v ? v.slice(0, 10) : null));

const optionalNumber = (min = 0) =>
  z
    .union([z.coerce.number().min(min), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v == null ? null : v));

const itemSchema = z.object({
  sku: z
    .string()
    .trim()
    .min(1, 'SKU is required')
    .max(40)
    .regex(/^[A-Za-z0-9_-]+$/, 'Letters, numbers, - and _ only'),
  name: z.string().trim().min(1, 'Name is required').max(120),
  stage: z.enum(ITEM_STAGES),
  category: z.enum(ITEM_CATEGORIES),
  unit: z.string().trim().min(1).max(20),
  purchase_unit: z.string().trim().min(1).max(20),
  purchase_factor: z.coerce.number().positive('Must be more than zero'),
  reorder_level: optionalNumber(),
  regulated: z.boolean().optional(),
  cold_storage: z.boolean().optional(),
  shelf_life_days: optionalNumber(1).transform((v) => (v == null ? null : Math.round(v))),
  pack_grams: optionalNumber(),
  sale_price: optionalNumber(),
  is_bundle: z.boolean().optional(),
  notes: text(),
  active: z.boolean().optional(),
  components: z
    .array(z.object({ component_id: z.number().int().positive(), quantity: z.coerce.number().positive() }))
    .max(20)
    .optional(),
});

const itemPatchSchema = itemSchema.partial().refine((p) => Object.keys(p).length > 0, 'No fields to update');

const adjustmentSchema = z.object({
  change: z.coerce.number().refine((n) => n !== 0 && Number.isFinite(n), 'Enter a quantity'),
  reason: z.enum(['opening', 'adjustment', 'wastage', 'return']),
  note: text(500),
  lot_code: text(60),
  expires_at: date,
  unit_cost: optionalNumber(),
  lot_id: z.number().int().positive().nullish(),
});

const supplierSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  contact: text(120),
  phone: text(40),
  email: z
    .union([z.email('Enter a valid email address').trim().max(200), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
  gstin: text(20),
  notes: text(),
});

const purchaseSchema = z.object({
  supplier_id: z.number().int().positive().nullable(),
  invoice_ref: text(60),
  purchased_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick the purchase date'),
  notes: text(),
  bill_ids: z.array(z.number().int().positive()).max(10).optional(),
  lines: z
    .array(
      z.object({
        item_id: z.number().int().positive(),
        quantity: z.coerce.number().positive('Quantity must be more than zero'),
        unit_price: z.coerce.number().min(0, "Price can't be negative"),
        lot_code: text(60),
        expires_at: date,
      }),
    )
    .min(1, 'Add at least one item')
    .max(100),
});

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick a date');
const usedLines = z
  .array(z.object({ item_id: z.number().int().positive(), quantity: z.coerce.number().min(0) }))
  .max(60);

const recipeSchema = z.object({
  meat_item_id: z.number().int().positive().nullable(),
  yield_pct: optionalNumber().refine((v) => v == null || (v > 0 && v <= 100), 'Between 1 and 100'),
  notes: text(),
  lines: z
    .array(z.object({ item_id: z.number().int().positive(), basis: z.enum(RECIPE_BASES), quantity: z.coerce.number().positive('Must be more than zero') }))
    .max(60),
});

const batchStartSchema = z.object({
  product_id: z.number().int().positive(),
  meat_item_id: z.number().int().positive().nullable(),
  raw_meat_g: z.coerce.number().positive('Enter the raw meat weight'),
  started_at: day,
  notes: text(),
  ingredients: usedLines.min(1, 'Add the meat and ingredients used'),
});

const batchCompleteSchema = z.object({
  pouches: z.coerce.number().int('Whole pouches only').positive('Enter how many pouches were packed'),
  dried_g: optionalNumber(),
  packed_at: day,
  best_before: date,
  packaging: usedLines,
});

const stockEntrySchema = z
  .object({
    item_id: z.number().int().positive(),
    mode: z.enum(STOCK_MODES),
    quantity: z.number().min(0).max(1e9),
    reason: z.enum([...ADD_REASONS, ...REMOVE_REASONS]).optional(),
    note: z.string().trim().max(300).optional(),
    expires_at: date,
    by: z.string().trim().min(1, 'Enter your name').max(40),
  })
  .refine((v) => v.mode === 'count' || v.quantity > 0, { message: 'Enter a quantity', path: ['quantity'] })
  .refine((v) => !v.reason || (v.mode === 'add' ? (ADD_REASONS as readonly string[]) : v.mode === 'remove' ? (REMOVE_REASONS as readonly string[]) : []).includes(v.reason), {
    message: 'That reason does not fit this entry',
    path: ['reason'],
  });

export function erpRouter(db: Db, dbFile: string | null, uploadsDir: string | null = null) {
  const r = express.Router();
  // Bills are kept next to the database, outside the website folder.
  const uploads = uploadsDir ?? (dbFile && dbFile !== ':memory:' ? path.join(path.dirname(dbFile), 'uploads') : null);
  const requireUploads = () => {
    if (!uploads) throw new HttpError(400, 'Bill uploads are not set up on this server');
    return uploads;
  };

  // ---------- items ----------

  r.get('/items', (req, res) => {
    const { stage, all } = parse(
      z.object({ stage: z.enum(ITEM_STAGES).optional(), all: z.enum(['1', 'true']).optional() }),
      req.query,
    );
    res.json(listItems(db, { stage, includeInactive: !!all }));
  });

  r.post('/items', (req, res) => {
    const input = parse(itemSchema, req.body);
    res.status(201).json(createItem(db, input));
  });

  r.get('/items/:id', (req, res) => {
    const item = getItemDetail(db, parseId(req));
    if (!item) throw new HttpError(404, 'Item not found');
    res.json(item);
  });

  r.patch('/items/:id', (req, res) => {
    const id = parseId(req);
    if (!updateItem(db, id, parse(itemPatchSchema, req.body))) throw new HttpError(404, 'Item not found');
    res.json(getItemDetail(db, id));
  });

  r.post('/items/:id/adjust', (req, res) => {
    const id = parseId(req);
    if (!getItem(db, id)) throw new HttpError(404, 'Item not found');
    res.json(adjustStock(db, id, parse(adjustmentSchema, req.body)));
  });

  r.get('/alerts', (_req, res) => {
    res.json(stockAlerts(db));
  });

  // ---------- stock app (staff add / remove / count) ----------

  r.get('/stock', (_req, res) => {
    res.json(stockOverview(db));
  });

  r.get('/stock/entries', (req, res) => {
    const q = parse(
      z.object({
        item_id: z.coerce.number().int().positive().optional(),
        flagged: z.enum(['1', 'true']).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      req.query,
    );
    res.json(recentEntries(db, { itemId: q.item_id, flagged: !!q.flagged, limit: q.limit ?? 100 }));
  });

  r.post('/stock/entries', (req, res) => {
    const input = parse(stockEntrySchema, req.body);
    res.status(201).json(recordStock(db, input));
  });

  r.post('/stock/entries/:id/undo', (req, res) => {
    const { by } = parse(z.object({ by: z.string().trim().max(40).default('') }), req.body ?? {});
    res.json(undoEntry(db, parseId(req), by));
  });

  r.post('/stock/entries/:id/review', (req, res) => {
    res.json(reviewEntry(db, parseId(req)));
  });

  // The low-stock alert level, set from the stock app.
  r.put('/stock/items/:id/level', (req, res) => {
    const id = parseId(req);
    const { reorder_level } = parse(z.object({ reorder_level: z.number().min(0).max(1e9).nullable() }), req.body);
    if (!updateItem(db, id, { reorder_level })) throw new HttpError(404, 'Item not found');
    res.json(stockOverview(db).items.find((i) => i.id === id) ?? null);
  });

  // ---------- suppliers ----------

  r.get('/suppliers', (_req, res) => {
    res.json(listSuppliers(db));
  });

  r.post('/suppliers', (req, res) => {
    res.status(201).json(createSupplier(db, parse(supplierSchema, req.body)));
  });

  r.patch('/suppliers/:id', (req, res) => {
    const s = updateSupplier(db, parseId(req), parse(supplierSchema.partial(), req.body));
    if (!s) throw new HttpError(404, 'Supplier not found');
    res.json(s);
  });

  r.delete('/suppliers/:id', (req, res) => {
    const id = parseId(req);
    if (!getSupplier(db, id)) throw new HttpError(404, 'Supplier not found');
    deleteSupplier(db, id);
    res.status(204).end();
  });

  // ---------- purchases ----------

  r.get('/purchases', (req, res) => {
    const q = parse(
      z.object({ supplier_id: z.coerce.number().int().positive().optional(), item_id: z.coerce.number().int().positive().optional() }),
      req.query,
    );
    res.json(listPurchases(db, { supplierId: q.supplier_id, itemId: q.item_id }));
  });

  r.post('/purchases', (req, res) => {
    res.status(201).json(recordPurchase(db, parse(purchaseSchema, req.body)));
  });

  r.get('/purchases/:id', (req, res) => {
    const p = getPurchase(db, parseId(req));
    if (!p) throw new HttpError(404, 'Purchase not found');
    res.json(p);
  });

  // ---------- recipes ----------

  r.get('/recipes', (_req, res) => {
    res.json(listRecipes(db));
  });

  r.get('/recipes/:productId', (req, res) => {
    res.json(getRecipe(db, parseId(req, 'productId')));
  });

  r.put('/recipes/:productId', (req, res) => {
    res.json(saveRecipe(db, parseId(req, 'productId'), parse(recipeSchema, req.body)));
  });

  // ---------- production batches ----------

  r.get('/batches', (req, res) => {
    const q = parse(
      z.object({ product_id: z.coerce.number().int().positive().optional(), open: z.enum(['1', '0']).optional() }),
      req.query,
    );
    res.json(listBatches(db, { productId: q.product_id, open: q.open === undefined ? undefined : q.open === '1' }));
  });

  r.post('/batches', (req, res) => {
    res.status(201).json(startBatch(db, parse(batchStartSchema, req.body)));
  });

  r.get('/batches/:id', (req, res) => {
    const b = getBatch(db, parseId(req));
    if (!b) throw new HttpError(404, 'Batch not found');
    res.json(b);
  });

  r.post('/batches/:id/status', (req, res) => {
    const { status, note } = parse(z.object({ status: z.enum(BATCH_STATUSES), note: text(500) }), req.body);
    const id = parseId(req);
    res.json(status === 'cancelled' ? cancelBatch(db, id, note) : advanceBatch(db, id, status, note));
  });

  r.post('/batches/:id/complete', (req, res) => {
    res.json(completeBatch(db, parseId(req), parse(batchCompleteSchema, req.body)));
  });

  // ---------- bills ----------

  r.post('/bills', express.raw({ type: () => true, limit: MAX_BILL_BYTES + 1024 }), (req, res) => {
    const root = requireUploads();
    const name = typeof req.headers['x-file-name'] === 'string' ? decodeURIComponent(req.headers['x-file-name']) : null;
    res.status(201).json(saveBill(db, root, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name));
  });

  r.get('/bills/:id', (req, res) => {
    const root = requireUploads();
    const bill = getBill(db, parseId(req));
    if (!bill) throw new HttpError(404, 'Bill not found');
    const file = billPath(root, bill.stored_name);
    if (!fs.existsSync(file)) throw new HttpError(404, 'The bill file is missing');
    res.setHeader('Content-Type', bill.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox");
    const ext = bill.stored_name.split('.').pop();
    res.setHeader('Content-Disposition', `inline; filename="bill-${bill.id}.${ext}"`);
    res.sendFile(file);
  });

  r.delete('/bills/:id', (req, res) => {
    if (!deleteBill(db, requireUploads(), parseId(req))) throw new HttpError(404, 'Bill not found');
    res.status(204).end();
  });

  r.post('/purchases/:id/bills', (req, res) => {
    const id = parseId(req);
    if (!getPurchase(db, id)) throw new HttpError(404, 'Purchase not found');
    const { bill_ids } = parse(z.object({ bill_ids: z.array(z.number().int().positive()).min(1).max(10) }), req.body);
    transaction(db, () => attachBills(db, id, bill_ids));
    res.json(billsForPurchase(db, id));
  });

  // ---------- backups ----------

  const requireFile = () => {
    if (!dbFile || dbFile === ':memory:') throw new HttpError(400, 'Backups are not available for this database');
    return dbFile;
  };

  r.get('/backups', (_req, res) => {
    res.json(dbFile && dbFile !== ':memory:' ? listBackups(dbFile) : []);
  });

  r.post('/backups', (_req, res) => {
    const file = requireFile();
    snapshot(db, file, 'manual');
    res.status(201).json(listBackups(file));
  });

  r.get('/backups/:name', (req, res) => {
    const file = requireFile();
    const name = String(req.params.name);
    if (!/^crm-[\w-]+\.db$/.test(name)) throw new HttpError(400, 'Invalid backup name');
    const full = path.join(backupDir(file), name);
    if (!fs.existsSync(full)) throw new HttpError(404, 'Backup not found');
    res.download(full, name);
  });

  return r;
}

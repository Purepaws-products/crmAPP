// Suppliers and purchases (stock-in). Recording a purchase creates one stock lot per line,
// logs the movement and updates each item's weighted-average cost.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { addLot, getItem } from './inventory.ts';
import { attachBills, billsForPurchase } from './bills.ts';
import type { Purchase, PurchaseInput, PurchaseLine, Supplier } from '../shared/erp.ts';

const iso = () => new Date().toISOString();

export interface SupplierInput {
  name: string;
  contact: string | null;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  notes: string | null;
}

export function listSuppliers(db: Db): Supplier[] {
  return db
    .prepare(
      `SELECT s.*, COUNT(p.id) AS purchase_count, COALESCE(SUM(p.total), 0) AS total_spent, MAX(p.purchased_at) AS last_purchase_at
       FROM suppliers s LEFT JOIN purchases p ON p.supplier_id = s.id
       GROUP BY s.id ORDER BY s.name COLLATE NOCASE`,
    )
    .all() as unknown as Supplier[];
}

export function getSupplier(db: Db, id: number): Supplier | null {
  return (db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as unknown as Supplier) ?? null;
}

export function createSupplier(db: Db, input: SupplierInput): Supplier {
  const now = iso();
  const r = db
    .prepare(
      `INSERT INTO suppliers (name, contact, phone, email, gstin, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(input.name, input.contact, input.phone, input.email, input.gstin, input.notes, now, now);
  return getSupplier(db, Number(r.lastInsertRowid))!;
}

export function updateSupplier(db: Db, id: number, patch: Partial<SupplierInput>): Supplier | null {
  const cur = getSupplier(db, id);
  if (!cur) return null;
  const n = { ...cur, ...patch };
  db.prepare(
    'UPDATE suppliers SET name = ?, contact = ?, phone = ?, email = ?, gstin = ?, notes = ?, updated_at = ? WHERE id = ?',
  ).run(n.name, n.contact, n.phone, n.email, n.gstin, n.notes, iso(), id);
  return getSupplier(db, id);
}

export function deleteSupplier(db: Db, id: number) {
  const used = db.prepare('SELECT COUNT(*) AS n FROM purchases WHERE supplier_id = ?').get(id) as { n: number };
  if (used.n) throw new HttpError(409, 'This supplier has purchases on record, so it can’t be deleted');
  return db.prepare('DELETE FROM suppliers WHERE id = ?').run(id).changes > 0;
}

const PURCHASE_SQL = `
  SELECT p.*, s.name AS supplier_name, (SELECT COUNT(*) FROM purchase_lines pl WHERE pl.purchase_id = p.id) AS line_count,
         (SELECT COUNT(*) FROM purchase_bills b WHERE b.purchase_id = p.id) AS bill_count
  FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id`;

export function listPurchases(db: Db, opts: { supplierId?: number; itemId?: number; limit?: number } = {}): Purchase[] {
  const where: string[] = [];
  const params: number[] = [];
  if (opts.supplierId) {
    where.push('p.supplier_id = ?');
    params.push(opts.supplierId);
  }
  if (opts.itemId) {
    where.push('EXISTS (SELECT 1 FROM purchase_lines pl WHERE pl.purchase_id = p.id AND pl.item_id = ?)');
    params.push(opts.itemId);
  }
  return db
    .prepare(
      `${PURCHASE_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY p.purchased_at DESC, p.id DESC LIMIT ?`,
    )
    .all(...params, opts.limit ?? 200) as unknown as Purchase[];
}

export function getPurchase(db: Db, id: number): Purchase | null {
  const p = db.prepare(`${PURCHASE_SQL} WHERE p.id = ?`).get(id) as unknown as Purchase | undefined;
  if (!p) return null;
  const lines = db
    .prepare(
      `SELECT pl.id, pl.item_id, i.sku, i.name, i.purchase_unit, pl.quantity, pl.unit_price, pl.line_total,
              pl.lot_id, l.lot_code, l.expires_at
       FROM purchase_lines pl JOIN items i ON i.id = pl.item_id LEFT JOIN stock_lots l ON l.id = pl.lot_id
       WHERE pl.purchase_id = ? ORDER BY pl.id`,
    )
    .all(id) as unknown as PurchaseLine[];
  return { ...p, lines, bills: billsForPurchase(db, id) };
}

export function recordPurchase(db: Db, input: PurchaseInput): Purchase {
  if (!input.lines.length) throw new HttpError(400, 'Add at least one item');
  if (input.supplier_id != null && !getSupplier(db, input.supplier_id)) throw new HttpError(400, 'Supplier not found');
  const id = transaction(db, () => {
    const r = db
      .prepare('INSERT INTO purchases (supplier_id, invoice_ref, purchased_at, notes, total, created_at) VALUES (?, ?, ?, ?, 0, ?)')
      .run(input.supplier_id, input.invoice_ref, input.purchased_at, input.notes, iso());
    const purchaseId = Number(r.lastInsertRowid);
    const insLine = db.prepare(
      'INSERT INTO purchase_lines (purchase_id, item_id, lot_id, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?)',
    );
    let total = 0;
    for (const line of input.lines) {
      const item = getItem(db, line.item_id);
      if (!item) throw new HttpError(400, 'Item not found');
      const base = line.quantity * item.purchase_factor;
      const lot = addLot(db, {
        itemId: item.id,
        quantity: base,
        unitCost: line.unit_price / item.purchase_factor,
        lotCode: line.lot_code,
        expiresAt: line.expires_at,
        receivedAt: input.purchased_at,
        source: 'purchase',
        reason: 'purchase',
        purchaseId,
        refType: 'purchase',
        refId: purchaseId,
        note: input.invoice_ref ? `Invoice ${input.invoice_ref}` : null,
      });
      const lineTotal = line.quantity * line.unit_price;
      total += lineTotal;
      insLine.run(purchaseId, item.id, lot.id, line.quantity, line.unit_price, lineTotal);
    }
    db.prepare('UPDATE purchases SET total = ? WHERE id = ?').run(total, purchaseId);
    if (input.bill_ids?.length) attachBills(db, purchaseId, input.bill_ids);
    return purchaseId;
  });
  return getPurchase(db, id)!;
}

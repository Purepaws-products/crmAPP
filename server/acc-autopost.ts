// Books sales orders and purchases from the rest of the app into the ledger. Safe to run repeatedly:
// each order/purchase is booked once, and re-booked (reverse + post) only when what matters changes.
//
// Orders (from the books start date):
//   payment pending        → not a sale yet, skipped
//   cancelled / refunded   → reversed if it was booked
//   website/WhatsApp paid  → Dr Payment gateway clearing (cleared by Razorpay settlements in the bank)
//   COD                    → Dr COD due from couriers (cleared by courier remittances)
//   Zoho / credit / unpaid → a bill of supply for the customer (Dr Accounts receivable), so ageing works
//   Cr Sales – online / WhatsApp / B2B by channel.
// Purchases → a supplier bill (Dr raw materials / packaging / … by item category, Cr Accounts payable).
// Purchase prices are taken as the full cost paid (GST included), as on the composition scheme.
import { ignoreBeforeStart } from './acc-bank.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { accountByKey, lockDate, postJournal, reverseJournal } from './accounts.ts';
import { createDoc, partyByName, voidDoc } from './acc-docs.ts';
import { type AutopostResult } from '../shared/accounts.ts';

const FROM_KEY = 'acc_autopost_from';
const ACTOR = 'auto';
const paise = (rupees: number) => Math.round(rupees * 100);
/** Order times are stored in UTC; the books use the Indian date. */
const istDate = (isoTime: string) => new Date(Date.parse(isoTime) + 330 * 60_000).toISOString().slice(0, 10);

/** The books start date. Until it is set, nothing is booked automatically. */
export function autopostFrom(db: Db): string | null {
  return getSetting(db, FROM_KEY) || null;
}
export function setAutopostFrom(db: Db, date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Date must look like 2026-04-01');
  setSetting(db, FROM_KEY, date);
  ignoreBeforeStart(db);
}

interface Booked { fingerprint: string; journal_id: number | null; doc_id: number | null }
const booked = (db: Db, source: string, id: number) =>
  db.prepare('SELECT fingerprint, journal_id, doc_id FROM acc_autopost WHERE source = ? AND source_id = ?').get(source, id) as Booked | undefined;

function unbook(db: Db, source: string, id: number, b: Booked) {
  const lock = lockDate(db);
  const today = new Date().toISOString().slice(0, 10);
  if (b.doc_id) {
    const st = db.prepare('SELECT status FROM acc_docs WHERE id = ?').get(b.doc_id) as { status: string } | undefined;
    if (st?.status === 'posted') voidDoc(db, b.doc_id, ACTOR, 'source changed');
  } else if (b.journal_id) {
    const j = db.prepare('SELECT date FROM acc_journals WHERE id = ?').get(b.journal_id) as { date: string };
    reverseJournal(db, b.journal_id, ACTOR, lock && j.date <= lock ? today : undefined, 'source changed');
  }
  db.prepare('DELETE FROM acc_autopost WHERE source = ? AND source_id = ?').run(source, id);
}

function record(db: Db, source: string, id: number, fingerprint: string, journal_id: number | null, doc_id: number | null) {
  db.prepare('INSERT INTO acc_autopost (source, source_id, fingerprint, journal_id, doc_id, posted_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(source, id, fingerprint, journal_id, doc_id, new Date().toISOString());
}

/** A fresh document number when an earlier (now void) document used the base number. */
function freeNumber(db: Db, kind: 'invoice' | 'bill', partyId: number, base: string) {
  let n = base;
  for (let i = 2; db.prepare('SELECT 1 FROM acc_docs WHERE kind = ? AND party_id = ? AND number = ?').get(kind, partyId, n); i++) n = `${base}-${i}`;
  return n;
}

interface OrderRow { id: number; channel: string; external_source: string | null; number: string; customer_name: string; email: string | null; phone: string | null; stage: string; payment_status: string; total: number; placed_at: string }

function postOrders(db: Db, from: string, res: AutopostResult) {
  const orders = db
    .prepare('SELECT id, channel, external_source, number, customer_name, email, phone, stage, payment_status, total, placed_at FROM orders WHERE placed_at >= ? ORDER BY placed_at, id')
    .all(`${from}T00:00:00`) as unknown as OrderRow[];
  const salesKey = (o: OrderRow) => (o.channel === 'website' ? 'sales_online' : o.channel === 'whatsapp' ? 'sales_whatsapp' : 'sales_b2b');
  for (const o of orders) {
    const date = istDate(o.placed_at);
    if (date < from) continue;
    const prev = booked(db, 'order', o.id);
    const isZoho = o.external_source === 'zoho_invoice';
    const off = o.stage === 'cancelled' || o.payment_status === 'refunded' || o.payment_status === 'pending' || o.total <= 0;
    const online = o.channel === 'website' || o.channel === 'whatsapp';
    // Offline and direct orders become invoices for the customer; their money is matched from the bank.
    const mode = off ? 'off' : isZoho || !online || o.payment_status === 'credit' || o.payment_status === 'unpaid' ? 'receivable' : o.payment_status === 'cod' ? 'cod' : 'gateway';
    const fp = `${date}|${paise(o.total)}|${mode}|${salesKey(o)}`;
    if (prev?.fingerprint === fp) continue;
    try {
      transaction(db, () => {
        if (prev) (unbook(db, 'order', o.id, prev), res.reversed++);
        if (mode === 'off') return;
        const sales = accountByKey(db, salesKey(o)).id;
        if (mode === 'receivable') {
          const party = partyByName(db, o.customer_name, 'customer', { email: o.email, phone: o.phone });
          const doc = createDoc(db, { kind: 'invoice', number: freeNumber(db, 'invoice', party, o.number), party_id: party, date, lines: [{ description: `Order ${o.number}`, qty: 1, rate: paise(o.total), account_id: sales }] }, ACTOR, { source: isZoho ? 'zoho' : 'order', source_ref: `order:${o.id}:${Date.now()}` });
          record(db, 'order', o.id, fp, doc.journal_id, doc.id);
        } else {
          const dr = accountByKey(db, mode === 'cod' ? 'cod_clearing' : 'gateway_clearing').id;
          const j = postJournal(db, { date, narration: `Order ${o.number} · ${o.customer_name}${mode === 'cod' ? ' · COD' : ''}`, lines: [
            { account_id: dr, debit: paise(o.total), credit: 0 },
            { account_id: sales, debit: 0, credit: paise(o.total) },
          ] }, ACTOR, { source: 'order', source_ref: `order:${o.id}` });
          record(db, 'order', o.id, fp, j.id, null);
        }
        res.orders++;
      });
    } catch (e) {
      res.errors.push(`Order ${o.number}: ${(e as Error).message}`);
    }
  }
}

const CATEGORY_ACCOUNT: Record<string, string> = {
  meat: '5000', spice: '5000', additive: '5000', sauce: '5000', jerky: '5000', bundle: '5000',
  pouch: '5010', preservation: '5010', label: '5010', box: '5010', insert: '5010', shipping_label: '5010',
  gas: '5420', courier: '5100',
};

function postPurchases(db: Db, from: string, res: AutopostResult) {
  const rows = db
    .prepare(`SELECT p.id, p.invoice_ref, p.purchased_at, p.total, s.name AS supplier, s.gstin
              FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.purchased_at >= ? ORDER BY p.purchased_at, p.id`)
    .all(from) as { id: number; invoice_ref: string | null; purchased_at: string; total: number; supplier: string | null; gstin: string | null }[];
  const accId = (code: string) => (db.prepare('SELECT id FROM acc_accounts WHERE code = ?').get(code) as { id: number } | undefined)?.id ?? accountByKey(db, 'purchases_raw').id;
  const seen = new Set<number>();
  for (const p of rows) {
    seen.add(p.id);
    const date = p.purchased_at.slice(0, 10);
    const lines = db
      .prepare('SELECT pl.quantity, pl.line_total, i.name, i.category FROM purchase_lines pl JOIN items i ON i.id = pl.item_id WHERE pl.purchase_id = ? ORDER BY pl.id')
      .all(p.id) as { quantity: number; line_total: number; name: string; category: string }[];
    const fp = `${date}|${paise(p.total)}|${lines.map((l) => `${l.category}:${paise(l.line_total)}`).join(',')}|${p.supplier ?? ''}|${p.invoice_ref ?? ''}`;
    const prev = booked(db, 'purchase', p.id);
    if (prev?.fingerprint === fp) continue;
    try {
      transaction(db, () => {
        if (prev) (unbook(db, 'purchase', p.id, prev), res.reversed++);
        const docLines = lines.filter((l) => l.line_total > 0).map((l) => ({ description: `${l.name} × ${l.quantity}`, qty: 1, rate: paise(l.line_total), account_id: accId(CATEGORY_ACCOUNT[l.category] ?? '5000') }));
        if (!docLines.length) return;
        const party = partyByName(db, p.supplier ?? 'Unknown supplier', 'vendor', { gstin: p.gstin || null });
        const doc = createDoc(db, { kind: 'bill', number: freeNumber(db, 'bill', party, p.invoice_ref?.trim() || `PUR-${p.id}`), party_id: party, date, lines: docLines }, ACTOR, { source: 'purchase', source_ref: `purchase:${p.id}:${Date.now()}` });
        record(db, 'purchase', p.id, fp, doc.journal_id, doc.id);
        res.purchases++;
      });
    } catch (e) {
      res.errors.push(`Purchase ${p.invoice_ref ?? p.id}: ${(e as Error).message}`);
    }
  }
  // Purchases deleted in the app: void their bills.
  for (const b of db.prepare("SELECT source_id, fingerprint, journal_id, doc_id FROM acc_autopost WHERE source = 'purchase'").all() as unknown as (Booked & { source_id: number })[]) {
    if (seen.has(b.source_id) || db.prepare('SELECT 1 FROM purchases WHERE id = ?').get(b.source_id)) continue;
    try {
      transaction(db, () => unbook(db, 'purchase', b.source_id, b));
      res.reversed++;
    } catch (e) {
      res.errors.push(`Deleted purchase ${b.source_id}: ${(e as Error).message}`);
    }
  }
}

export function autopost(db: Db): AutopostResult {
  const from = autopostFrom(db);
  const res: AutopostResult = { from, orders: 0, purchases: 0, reversed: 0, errors: [] };
  if (!from) return res;
  // The start date moved later: take back anything booked before it.
  const early = db.prepare('SELECT ap.source, ap.source_id, ap.fingerprint, ap.journal_id, ap.doc_id FROM acc_autopost ap JOIN acc_journals j ON j.id = ap.journal_id WHERE j.date < ?').all(from) as unknown as (Booked & { source: string; source_id: number })[];
  for (const b of early) {
    try {
      transaction(db, () => unbook(db, b.source, b.source_id, b));
      res.reversed++;
    } catch (e) {
      res.errors.push(`${b.source} ${b.source_id}: ${(e as Error).message}`);
    }
  }
  postOrders(db, from, res);
  postPurchases(db, from, res);
  res.errors = res.errors.slice(0, 50);
  return res;
}

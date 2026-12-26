// Shops that buy wholesale (B2B): each shop's own price list, a credit limit, and WhatsApp payment
// reminders for invoices past their due date.
//
// Shops are the customers in Accounts → Parties; invoices and payments stay in Accounts. Amounts in
// Accounts are paise; the price list is rupees per pack.
//  - Credit limit: a new invoice that would take the shop over its limit is refused, with what is owed.
//  - Reminders: on the due date's 3rd day overdue, then every 7 days, at most 4 times per invoice.
import { getSetting, setSetting, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { accountByKey } from './accounts.ts';
import { createDoc, getParty } from './acc-docs.ts';
import { enqueue, rupees } from './whatsapp.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import type { B2bShop, B2bInvoiceDue, B2bShopInput } from '../shared/b2b.ts';

export const INVOICE_REMINDER_TEMPLATE = 'kj_invoice_reminder';
const ACTOR = 'b2b';
const DAY = 86_400_000;
const today = (now = new Date()) => new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

export const b2bRemindersOn = (db: Db) => getSetting(db, 'b2b_reminders_on') === '1';
export const setB2bRemindersOn = (db: Db, on: boolean) => setSetting(db, 'b2b_reminders_on', on ? '1' : '0');

interface ShopRow {
  party_id: number;
  credit_limit: number | null;
  prices: string | null;
  reminders: number;
}
const shopRow = (db: Db, id: number) =>
  (db.prepare('SELECT party_id, credit_limit, prices, reminders FROM b2b_shops WHERE party_id = ?').get(id) as ShopRow | undefined) ?? null;

/** Unpaid invoices for a shop (or all shops), oldest first, in rupees. */
export function invoicesDue(db: Db, partyId: number | null, now = new Date()): B2bInvoiceDue[] {
  const t = today(now);
  const rows = db
    .prepare(
      `SELECT d.id, d.number, d.party_id, p.name party, p.phone, d.date, d.due_date, d.total,
              d.total - (SELECT COALESCE(SUM(amount), 0) FROM acc_payments x WHERE x.doc_id = d.id AND x.void_journal_id IS NULL) owed,
              (SELECT COUNT(*) FROM b2b_reminders r WHERE r.doc_id = d.id) reminded, (SELECT MAX(sent_at) FROM b2b_reminders r WHERE r.doc_id = d.id) last_reminded
       FROM acc_docs d JOIN acc_parties p ON p.id = d.party_id
       WHERE d.kind = 'invoice' AND d.status = 'posted' AND (? IS NULL OR d.party_id = ?) ORDER BY d.due_date, d.id`,
    )
    .all(partyId, partyId) as { id: number; number: string; party_id: number; party: string; phone: string | null; date: string; due_date: string; total: number; owed: number; reminded: number; last_reminded: string | null }[];
  return rows
    .filter((r) => r.owed > 0)
    .map((r) => ({
      doc_id: r.id,
      number: r.number,
      party_id: r.party_id,
      party: r.party,
      phone: r.phone,
      date: r.date,
      due_date: r.due_date,
      total: r.total / 100,
      owed: r.owed / 100,
      days_overdue: Math.max(0, daysBetween(r.due_date, t)),
      reminded: r.reminded,
      last_reminded: r.last_reminded,
    }));
}

export function listShops(db: Db, now = new Date()): B2bShop[] {
  const parties = db.prepare("SELECT id, name, phone, email FROM acc_parties WHERE kind IN ('customer', 'both') ORDER BY name").all() as {
    id: number;
    name: string;
    phone: string | null;
    email: string | null;
  }[];
  const due = invoicesDue(db, null, now);
  return parties.map((p) => {
    const s = shopRow(db, p.id);
    const mine = due.filter((d) => d.party_id === p.id);
    const owed = mine.reduce((a, d) => a + d.owed, 0);
    return {
      party_id: p.id,
      name: p.name,
      phone: p.phone,
      email: p.email,
      is_shop: !!s,
      credit_limit: s?.credit_limit ?? null,
      prices: s?.prices ? (JSON.parse(s.prices) as Record<string, number>) : {},
      reminders: s ? !!s.reminders : true,
      owed: Math.round(owed * 100) / 100,
      overdue: Math.round(mine.filter((d) => d.days_overdue > 0).reduce((a, d) => a + d.owed, 0) * 100) / 100,
      oldest_overdue_days: Math.max(0, ...mine.map((d) => d.days_overdue)),
      invoices: mine,
    };
  });
}

export function saveShop(db: Db, partyId: number, input: B2bShopInput) {
  getParty(db, partyId);
  const prices = Object.fromEntries(Object.entries(input.prices).filter(([, v]) => Number.isFinite(v) && v > 0).map(([k, v]) => [k.toUpperCase(), Math.round(v * 100) / 100]));
  db.prepare(
    `INSERT INTO b2b_shops (party_id, credit_limit, prices, reminders, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(party_id) DO UPDATE SET credit_limit = excluded.credit_limit, prices = excluded.prices, reminders = excluded.reminders, updated_at = excluded.updated_at`,
  ).run(partyId, input.credit_limit, JSON.stringify(prices), input.reminders ? 1 : 0, new Date().toISOString());
  return listShops(db).find((s) => s.party_id === partyId)!;
}

/** Refuses an invoice that takes the shop over its credit limit. `amount` in paise. */
export function checkCreditLimit(db: Db, partyId: number, amount: number) {
  const s = shopRow(db, partyId);
  if (!s || s.credit_limit == null) return;
  const owed = invoicesDue(db, partyId).reduce((a, d) => a + d.owed, 0);
  const after = owed + amount / 100;
  if (after > s.credit_limit)
    throw new HttpError(
      400,
      `This invoice takes ${getParty(db, partyId).name} to ${rupees(after)} owed, over their ${rupees(s.credit_limit)} credit limit. Record a payment first, or raise the limit in Accounts → Shops (B2B).`,
    );
}

/** The shop's price list as a message to send them. */
export function priceListText(db: Db, partyId: number) {
  const shop = listShops(db).find((s) => s.party_id === partyId);
  if (!shop) throw new HttpError(404, 'Shop not found');
  const items = db.prepare("SELECT sku, name, pack_grams, sale_price FROM items WHERE stage = 'finished' AND active = 1 ORDER BY name").all() as {
    sku: string;
    name: string;
    pack_grams: number | null;
    sale_price: number | null;
  }[];
  const rows = items.filter((i) => shop.prices[i.sku]).map((i) => `• ${i.name}${i.pack_grams ? ` (${i.pack_grams} g)` : ''}: ${rupees(shop.prices[i.sku])}${i.sale_price ? ` (MRP ${rupees(i.sale_price)})` : ''}`);
  if (!rows.length) throw new HttpError(400, 'Set some prices for this shop first');
  return `Kochin Jerky Company: prices for ${shop.name}\n\n${rows.join('\n')}\n\nReply here to order.`;
}

/** An invoice from the shop's price list: { sku: packs }. */
export function invoiceFromPriceList(db: Db, partyId: number, qty: Record<string, number>, date: string) {
  const shop = listShops(db).find((s) => s.party_id === partyId);
  if (!shop) throw new HttpError(404, 'Shop not found');
  const names = new Map((db.prepare("SELECT sku, name FROM items WHERE stage = 'finished'").all() as { sku: string; name: string }[]).map((i) => [i.sku, i.name]));
  const account = accountByKey(db, 'sales_b2b').id;
  const lines = Object.entries(qty)
    .filter(([, q]) => q > 0)
    .map(([sku, q]) => {
      const rate = shop.prices[sku.toUpperCase()];
      if (!rate) throw new HttpError(400, `No price for ${names.get(sku) ?? sku} in this shop's list`);
      return { description: names.get(sku.toUpperCase()) ?? sku, qty: q, rate: Math.round(rate * 100), account_id: account };
    });
  if (!lines.length) throw new HttpError(400, 'Enter how many packs');
  checkCreditLimit(db, partyId, lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0));
  return createDoc(db, { kind: 'invoice', party_id: partyId, date, lines }, ACTOR);
}

const reminderParams = (d: B2bInvoiceDue) => [
  d.party,
  d.number,
  rupees(d.owed),
  new Date(`${d.due_date}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }),
];

/** Queues one reminder for an invoice now (from the button). */
export function remindNow(db: Db, docId: number, now = new Date()) {
  const d = invoicesDue(db, null, now).find((x) => x.doc_id === docId);
  if (!d) throw new HttpError(404, 'That invoice is paid or not found');
  if (!normalizeIndianPhone(d.phone)) throw new HttpError(400, `Add a mobile number for ${d.party} in Accounts → Parties`);
  return queueReminder(db, d, now, true);
}

function queueReminder(db: Db, d: B2bInvoiceDue, now: Date, manual: boolean) {
  const n = d.reminded + 1;
  const id = enqueue(db, {
    event: 'invoice_reminder',
    phone: d.phone!,
    name: d.party,
    idem: `invoice-reminder:${d.doc_id}:${n}${manual ? `:${now.getTime()}` : ''}`,
    automation: null,
    force: true,
    template: INVOICE_REMINDER_TEMPLATE,
    params: reminderParams(d),
  });
  if (id) db.prepare('INSERT INTO b2b_reminders (doc_id, sent_at, manual) VALUES (?, ?, ?)').run(d.doc_id, now.toISOString(), manual ? 1 : 0);
  return !!id;
}

/** Overdue invoices that are due a reminder. Safe to run often. */
export function runInvoiceReminders(db: Db, now = new Date()) {
  if (!b2bRemindersOn(db)) return 0;
  let n = 0;
  const off = new Set((db.prepare('SELECT party_id FROM b2b_shops WHERE reminders = 0').all() as { party_id: number }[]).map((r) => r.party_id));
  for (const d of invoicesDue(db, null, now)) {
    if (off.has(d.party_id) || d.days_overdue < 3 || d.reminded >= 4 || !normalizeIndianPhone(d.phone)) continue;
    if (d.last_reminded && now.getTime() - Date.parse(d.last_reminded) < 7 * DAY - 3_600_000) continue;
    if (queueReminder(db, d, now, false)) n++;
  }
  return n;
}

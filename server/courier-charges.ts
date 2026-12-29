// What couriers charged us: from a Shiprocket or DTDC bill (CSV or pasted rows), receipt photos,
// or typed on one order. Profit uses these instead of guessing from what the customer paid.
import type { Db } from './db.ts';
import { transaction } from './db.ts';
import { HttpError } from './http.ts';
import type { ChargeImport } from '../shared/profit.ts';

const cleanAwb = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const money = (s: string) => {
  const t = s.replace(/₹|rs\.?|inr|,|\s/gi, '');
  return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};

/** One line of CSV (quotes handled) or of tab-separated rows pasted from a spreadsheet. */
export function splitRow(line: string): string[] {
  if (line.includes('\t')) return line.split('\t').map((c) => c.trim());
  const out: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') (cell += '"', i++);
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',' || ch === ';') (out.push(cell.trim()), (cell = ''));
    else cell += ch;
  }
  out.push(cell.trim());
  return out;
}

const AWB_HEAD = /awb|consignment|docket|tracking|c\.?n\.? ?no|waybill/i;
// Best first: a total beats one part of the bill. Weights and values of goods are never charges.
const AMOUNT_HEADS = [/total.*(charge|amount|freight)|grand total|billed|net amount/i, /freight|courier charge|shipping charge/i, /charge|amount|price|cost/i];
const NOT_AMOUNT = /weight|cod amount|cod value|order (value|amount|total)|product|declared|invoice value/i;

/** Reads AWB and charge from a bill. Rows for one AWB (forward and return) are added together. */
export function parseCharges(text: string): { rows: { awb: string; amount: number }[]; skipped: number; columns: string | null } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { rows: [], skipped: 0, columns: null };
  let head = -1;
  let awbCol = 0;
  let amountCol = 1;
  for (let i = 0; i < Math.min(lines.length, 10) && head < 0; i++) {
    const cells = splitRow(lines[i]);
    const a = cells.findIndex((c) => AWB_HEAD.test(c) && !/url|link|status|date/i.test(c));
    if (a < 0) continue;
    for (const re of AMOUNT_HEADS) {
      const m = cells.findIndex((c, k) => k !== a && re.test(c) && !NOT_AMOUNT.test(c));
      if (m >= 0) {
        [head, awbCol, amountCol] = [i, a, m];
        break;
      }
    }
  }
  const header = head >= 0 ? splitRow(lines[head]) : null;
  const sums = new Map<string, number>();
  let skipped = 0;
  for (const line of lines.slice(head + 1)) {
    let cells = splitRow(line);
    // Without a header, "AWB amount" separated by spaces works too.
    if (!header && cells.length === 1) cells = line.trim().split(/\s+/);
    const awb = cleanAwb(cells[awbCol] ?? '');
    const amount = money(cells[header ? amountCol : cells.length - 1] ?? '');
    if (awb.length < 6 || !/\d{5}/.test(awb) || amount == null || amount <= 0 || amount > 100_000) {
      skipped++;
      continue;
    }
    sums.set(awb, Math.round(((sums.get(awb) ?? 0) + amount) * 100) / 100);
  }
  return { rows: [...sums].map(([awb, amount]) => ({ awb, amount })), skipped, columns: header ? `${header[awbCol]} and ${header[amountCol]}` : null };
}

export function saveCharge(db: Db, awb: string, amount: number, source: 'file' | 'receipt', now = new Date()) {
  db.prepare(
    `INSERT INTO courier_charges (awb, amount, source, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(awb) DO UPDATE SET amount = excluded.amount, source = excluded.source, created_at = excluded.created_at`,
  ).run(cleanAwb(awb), amount, source, now.toISOString());
}

/** Reads a bill; saves it only when `save` is set, so the owner sees what was understood first. */
export function importCharges(db: Db, text: string, save: boolean): ChargeImport {
  const { rows, skipped, columns } = parseCharges(text);
  if (!rows.length) throw new HttpError(400, 'No AWB and amount found. Paste the bill with its header row (AWB, total charge), or one "AWB, amount" per line.');
  const onOrder = db.prepare("SELECT number FROM orders WHERE UPPER(REPLACE(REPLACE(awb, ' ', ''), '-', '')) = ? LIMIT 1");
  const read = rows.map((r) => ({ ...r, order: (onOrder.get(r.awb) as { number: string } | undefined)?.number ?? null }));
  if (save) transaction(db, () => rows.forEach((r) => saveCharge(db, r.awb, r.amount, 'file')));
  return {
    saved: save,
    columns,
    skipped,
    rows: read.slice(0, 200),
    count: read.length,
    matched: read.filter((r) => r.order).length,
    total: Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100,
  };
}

/** A charge typed on one order. Null goes back to the bill's figure or the estimate. */
export function setOrderCourierCost(db: Db, orderId: number, amount: number | null) {
  const r = db.prepare('UPDATE orders SET courier_cost = ? WHERE id = ?').run(amount, orderId);
  if (!r.changes) throw new HttpError(404, 'Order not found');
}

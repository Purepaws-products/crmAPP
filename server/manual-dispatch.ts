// Manual dispatch: orders packed and handed to a courier counter by hand (DTDC and the like).
// They are shipped without an AWB, and the AWBs come later from photos of the courier receipts
// or of the booking list, matched to the orders by pincode, phone, name and order number.

import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { getOrderRow, logEvent, shipOrder, updateTracking } from './orders.ts';
import { guessCourier } from '../shared/shipping.ts';
import { isUnshipped } from '../shared/orders.ts';
import type { AwbMatch, AwbMatchResult, ManualDispatchResult } from '../shared/orders.ts';

/** Ships each order as a manual dispatch: no AWB yet, stock taken, the customer told once the AWB is in. */
export function markManualDispatch(db: Db, ids: number[]): ManualDispatchResult {
  const shipped: string[] = [];
  const skipped: { number: string; reason: string }[] = [];
  for (const id of ids) {
    const o = getOrderRow(db, id);
    if (!o) continue;
    try {
      shipOrder(db, id, { source: 'app' });
      // A booked order already has its AWB: nothing to wait for.
      if (!o.awb) {
        db.prepare('UPDATE orders SET manual_dispatch = 1 WHERE id = ?').run(id);
        logEvent(db, id, 'manual_dispatch', 'Manual dispatch: AWB to come from the courier receipt', 'app');
      }
      shipped.push(o.number);
    } catch (err) {
      skipped.push({ number: o.number, reason: err instanceof HttpError ? err.message : String(err) });
    }
  }
  return { shipped, skipped };
}

// ---------- reading AWBs out of receipt and list text ----------

/** AWB-like tokens on one line: 8–20 letters and digits, mostly digits; not phones or dates. */
export function awbTokens(line: string): string[] {
  // Join AWBs printed in groups of four ("1234 5678 9012"), but never a pincode to a phone number.
  const joined = line.replace(/\b(\d{4})[ -](?=\d{4}\b)/g, '$1').toUpperCase();
  const out: string[] = [];
  for (const m of joined.matchAll(/\b[A-Z0-9]{8,20}\b/g)) {
    const tok = m[0];
    const digits = tok.replace(/\D/g, '').length;
    if (digits < 7 || digits < tok.length - 4) continue;
    if (/^[6-9]\d{9}$/.test(tok) || /^(91|0)[6-9]\d{9}$/.test(tok)) continue; // mobile numbers
    if (/^(19|20)\d{6}$/.test(tok)) continue; // dates like 20261204
    if (!out.includes(tok)) out.push(tok);
  }
  return out;
}

/** Each AWB in the text with the words that belong to it: the whole text for one receipt, its own rows for a list. */
export function awbSegments(text: string): { awb: string; text: string }[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const at = lines.map((l) => awbTokens(l));
  const all = [...new Set(at.flat())];
  if (all.length === 0) return [];
  if (all.length === 1) return [{ awb: all[0], text: lines.join('\n') }];
  const awbLines = at.map((t, i) => (t.length ? i : -1)).filter((i) => i >= 0);
  const out: { awb: string; text: string }[] = [];
  awbLines.forEach((i, k) => {
    const from = k === 0 ? Math.max(0, i - 3) : awbLines[k - 1] + 1;
    const to = k === awbLines.length - 1 ? Math.min(lines.length - 1, i + 3) : awbLines[k + 1] - 1;
    // Lines between two AWBs could belong to either: give them to both, the scores sort it out.
    const seg = lines.slice(from, to + 1);
    if (!seg.includes(lines[i])) seg.push(lines[i]);
    for (const awb of at[i]) if (!out.some((x) => x.awb === awb)) out.push({ awb, text: seg.join('\n') });
  });
  return out;
}

interface Waiting {
  id: number;
  number: string;
  customer_name: string;
  phone: string | null;
  postcode: string | null;
  city: string | null;
  manual_dispatch: number;
  shipped_at: string | null;
}

/** Orders shipped in the last 30 days that still have no AWB. */
function waitingOrders(db: Db, now: Date): Waiting[] {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  return db
    .prepare(
      `SELECT id, number, customer_name, phone, postcode, city, manual_dispatch, shipped_at FROM orders
       WHERE stage IN ('shipped', 'delivered') AND (awb IS NULL OR awb = '') AND history_only = 0 AND shipped_at >= ?
       ORDER BY shipped_at DESC`,
    )
    .all(since) as unknown as Waiting[];
}

const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);

/** How well a receipt's words point at an order, and why. */
export function scoreOrder(seg: string, o: Pick<Waiting, 'number' | 'customer_name' | 'phone' | 'postcode' | 'city' | 'manual_dispatch'>) {
  const digits = seg.replace(/\D/g, '');
  const segWords = new Set(words(seg));
  let score = 0;
  const why: string[] = [];
  const pin = (o.postcode ?? '').replace(/\D/g, '');
  if (pin.length === 6 && (new RegExp(`(^|\\D)${pin}(\\D|$)`).test(seg.replace(/(\d{3})\s(\d{3})/g, '$1$2')))) (score += 3, why.push('pincode'));
  const phone = (o.phone ?? '').replace(/\D/g, '').slice(-10);
  if (phone.length === 10 && digits.includes(phone)) (score += 4, why.push('phone'));
  const nameHits = words(o.customer_name).filter((w) => w.length >= 3 && segWords.has(w));
  if (nameHits.length) (score += Math.min(3, nameHits.length + 1), why.push('name'));
  const num = o.number.replace(/^#/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (num.length >= 3 && new RegExp(`(^|[^0-9])${num}([^0-9]|$)`).test(seg)) (score += 4, why.push('order number'));
  const city = words(o.city ?? '').filter((w) => w.length >= 4);
  if (city.length && city.every((w) => segWords.has(w))) (score += 1, why.push('city'));
  if (o.manual_dispatch && score > 0) score += 1;
  return { score, why };
}

const SURE = 5;

/**
 * Matches the AWBs in receipt and list text to shipped orders that have none. A match is sure when one
 * order scores well clearly ahead of the rest; those are saved at once (and the customer is told).
 * The others come back to be picked by hand.
 */
export function matchAwbs(db: Db, texts: string[], now = new Date()): AwbMatchResult {
  const orders = waitingOrders(db, now);
  const taken = new Set((db.prepare("SELECT awb FROM orders WHERE awb IS NOT NULL AND awb != ''").all() as { awb: string }[]).map((r) => r.awb.toUpperCase()));
  const found: { awb: string; text: string; courier: string | null }[] = [];
  for (const t of texts) {
    const courier = guessCourier(t)?.name ?? null;
    for (const s of awbSegments(t)) if (!found.some((f) => f.awb === s.awb)) found.push({ ...s, courier });
  }
  const already = found.filter((f) => taken.has(f.awb)).map((f) => f.awb);
  const fresh = found.filter((f) => !taken.has(f.awb));
  // Every AWB's options, best first; then the surest pairs are handed out first, one order each.
  const options = fresh.map((f) => ({
    f,
    ranked: orders
      .map((o) => ({ o, ...scoreOrder(f.text, o) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score),
  }));
  const used = new Set<number>();
  const saved: AwbMatch[] = [];
  const check: AwbMatchResult['check'] = [];
  const sorted = [...options].sort((a, b) => (b.ranked[0]?.score ?? 0) - (a.ranked[0]?.score ?? 0));
  for (const { f, ranked } of sorted) {
    const left = ranked.filter((x) => !used.has(x.o.id));
    const [best, next] = left;
    const pick = (x: (typeof left)[number]) => ({ order_id: x.o.id, number: x.o.number, customer_name: x.o.customer_name, city: x.o.city, score: x.score, why: x.why });
    if (best && best.score >= SURE && (!next || best.score - next.score >= 2)) {
      used.add(best.o.id);
      updateTracking(db, best.o.id, { awb: f.awb, ...(f.courier ? { courier: 'other' as const, courier_name: f.courier } : {}) }, 'app');
      logEvent(db, best.o.id, 'awb_from_receipt', `AWB ${f.awb} read from a courier receipt (matched on ${best.why.join(', ')})`, 'app');
      saved.push({ awb: f.awb, courier: f.courier, ...pick(best) });
    } else check.push({ awb: f.awb, courier: f.courier, text: f.text.slice(0, 300), options: left.slice(0, 4).map(pick) });
  }
  const waiting = orders.filter((o) => !used.has(o.id)).map((o) => ({ order_id: o.id, number: o.number, customer_name: o.customer_name, city: o.city, score: 0, why: [] }));
  return { saved, check, already, waiting };
}

/** Saves AWBs picked by hand. */
export function applyAwbs(db: Db, picks: { order_id: number; awb: string; courier: string | null }[]) {
  const done: string[] = [];
  for (const p of picks) {
    const o = getOrderRow(db, p.order_id);
    if (!o) throw new HttpError(404, 'Order not found');
    if (o.awb) throw new HttpError(409, `#${o.number} already has AWB ${o.awb}`);
    const clash = db.prepare('SELECT number FROM orders WHERE UPPER(awb) = ? AND id != ?').get(p.awb.toUpperCase(), o.id) as { number: string } | undefined;
    if (clash) throw new HttpError(409, `AWB ${p.awb} is already on #${clash.number}`);
    // A courier receipt means it has gone: an order not yet shipped moves to Shipped first.
    if (isUnshipped(o.stage)) {
      const r = markManualDispatch(db, [o.id]);
      if (!r.shipped.length) throw new HttpError(409, `#${o.number} couldn't move to Shipped: ${r.skipped[0]?.reason ?? 'unknown reason'}`);
    }
    updateTracking(db, o.id, { awb: p.awb, ...(p.courier ? { courier: 'other' as const, courier_name: p.courier } : {}) }, 'app');
    done.push(o.number);
  }
  return { saved: done };
}

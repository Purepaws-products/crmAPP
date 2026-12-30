// AWBs from photos of courier receipts and booking lists, read by Claude instead of plain OCR (which
// misreads digits on creased, angled or handwritten slips). Each slip comes back as fields (AWB,
// courier, receiver name, phone, pincode, city), the AWB is checked (India Post's check digit, each
// courier's usual pattern), and the slip is matched to a shipped order on name, pincode, phone and order
// number. Clear matches are saved at once, and saving the AWB sends the customer the shipping
// WhatsApp and email (server/orders.ts announceShipping).
import crypto from 'node:crypto';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import type { ContentCaller } from './content-ai.ts';
import { getOrderRow, logEvent, updateTracking, whatsappEnabled } from './orders.ts';
import { orderEmailsOn } from './order-email.ts';
import { emailConfigFromEnv } from './email.ts';
import { saveTrackingPhoto } from './tracking.ts';
import { markManualDispatch } from './manual-dispatch.ts';
import { saveCharge } from './courier-charges.ts';
import { courierByName } from '../shared/shipping.ts';
import { isUnshipped, validAwb, type AwbMatch, type AwbOption, type AwbSlip, type AwbSlipResult } from '../shared/orders.ts';

const SlipOut = z.object({
  slips: z.array(
    z.object({
      awb: z.string(),
      /** false when any character of the AWB is hard to read. */
      awb_clear: z.boolean(),
      courier: z.string().nullable(),
      receiver_name: z.string().nullable(),
      receiver_phone: z.string().nullable(),
      receiver_pincode: z.string().nullable(),
      receiver_city: z.string().nullable(),
      order_ref: z.string().nullable(),
      /** Total charged for this parcel, when the slip or bill prints it. */
      amount: z.number().nullable(),
    }),
  ),
});

const SYSTEM = `You read photos of Indian courier booking receipts, waybills and booking lists for Kochin Jerky Company, which sends parcels to its customers (DTDC most often; also India Post / Speed Post, Delhivery, Blue Dart, Xpressbees, Ekart, Shree Maruti, Professional and others).

For every parcel in the photo return one slip:
- awb: the consignment / AWB / docket / article / tracking number, exactly as printed, with spaces and dashes removed. Read it character by character. Barcodes usually have the same number printed under them: use that. Tell 0/O, 1/I/L, 5/S, 8/B, 2/Z, 6/G apart from the courier's usual pattern: DTDC is usually one letter and 8 digits (like D12345678) or 9–12 digits; India Post is 2 letters, 9 digits and "IN" (like EE123456789IN); Delhivery 13–14 digits; Blue Dart 11 digits; Xpressbees 14–15 digits.
- awb_clear: false if any character is smudged, cut off, handwritten unclearly or guessed. Never invent digits; give your best reading and mark it unclear instead.
- courier: the courier company's name, or null.
- receiver_name, receiver_phone, receiver_pincode, receiver_city: the CONSIGNEE / receiver / "To" details only. The sender ("From", shipper, consignor) is Kochin Jerky Company or its owner: never return the sender's name, phone or pincode.
- order_ref: an order or reference number written on the slip (like #1234 or Ref 1234), or null.
- amount: the total charge in rupees for this one parcel, if printed (freight plus tax). Not the weight, not the declared value of goods, not a total for the whole list. null if it isn't printed.

A booking list or screenshot with many rows gives one slip per row. Skip the sender's own copy of the same slip if it repeats the same AWB. If there is no parcel number in the photo, return an empty list.`;

export async function readSlipPhoto(caller: ContentCaller, jpeg: Buffer, mime = 'image/jpeg'): Promise<AwbSlip[]> {
  const out = await caller(SYSTEM, [{ type: 'text', text: 'Read every parcel in this photo.' }, { type: 'image', data: jpeg.toString('base64'), mime }], SlipOut);
  const seen = new Set<string>();
  const slips: AwbSlip[] = [];
  for (const s of out.slips) {
    const awb = normaliseAwb(s.awb);
    if (awb.length < 6 || seen.has(awb)) continue;
    seen.add(awb);
    const courier = courierByName(s.courier)?.name ?? (s.courier?.trim() || null);
    const check = checkAwb(awb, courier);
    slips.push({
      awb,
      awb_clear: s.awb_clear,
      format_ok: check.ok,
      format_note: check.note,
      courier,
      name: s.receiver_name?.trim() || null,
      phone: s.receiver_phone?.replace(/\D/g, '').slice(-10) || null,
      pincode: s.receiver_pincode?.replace(/\D/g, '').slice(0, 6) || null,
      city: s.receiver_city?.trim() || null,
      order_ref: s.order_ref?.replace(/[^0-9A-Za-z-]/g, '') || null,
      amount: s.amount && s.amount > 0 && s.amount < 100_000 ? s.amount : null,
      photo: null,
    });
  }
  return slips;
}

export const normaliseAwb = (s: string) => s.toUpperCase().replace(/[\s\-–—.]/g, '').replace(/[^A-Z0-9]/g, '');

/** India Post (UPU S10) check digit: weights 8 6 4 2 3 5 9 7 over the first 8 digits. */
export function s10Valid(awb: string): boolean {
  const m = /^[A-Z]{2}(\d{8})(\d)[A-Z]{2}$/.exec(awb);
  if (!m) return false;
  const w = [8, 6, 4, 2, 3, 5, 9, 7];
  const sum = [...m[1]].reduce((s, d, i) => s + Number(d) * w[i], 0);
  let c = 11 - (sum % 11);
  if (c === 10) c = 0;
  if (c === 11) c = 5;
  return c === Number(m[2]);
}

/** Does the AWB look like one from this courier? A failed India Post check digit means a misread. */
export function checkAwb(awb: string, courier: string | null): { ok: boolean; note: string | null } {
  const c = (courier ?? '').toLowerCase();
  if (/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(awb)) return s10Valid(awb) ? { ok: true, note: null } : { ok: false, note: "India Post number whose check digit doesn't add up: a digit was misread" };
  if (c.includes('india post') || c.includes('speed post')) return { ok: false, note: 'India Post numbers look like EE123456789IN' };
  const digits = awb.replace(/\D/g, '').length;
  if (digits < 7) return { ok: false, note: 'Too few digits for an AWB' };
  if (c.includes('dtdc') && !/^[A-Z]\d{8}$|^[A-Z]{1,2}\d{8,10}$|^\d{9,12}$/.test(awb)) return { ok: false, note: 'Unusual for DTDC (one letter and 8 digits, or 9–12 digits)' };
  if (c.includes('delhivery') && !/^\d{11,15}$/.test(awb)) return { ok: false, note: 'Delhivery numbers are 11–15 digits' };
  if (c.includes('blue dart') && !/^\d{11}$/.test(awb)) return { ok: false, note: 'Blue Dart numbers are 11 digits' };
  return { ok: true, note: null };
}

// ---------- matching slips to orders ----------

interface Waiting {
  id: number;
  number: string;
  customer_name: string;
  phone: string | null;
  postcode: string | null;
  city: string | null;
  manual_dispatch: number;
  stage: string;
}

/**
 * Orders an AWB can go on: shipped in the last 30 days without one, and paid orders from the last 30
 * days still in New (a courier receipt means the parcel has gone: they move to Shipped first).
 */
function waitingOrders(db: Db, now: Date): Waiting[] {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString();
  return db
    .prepare(
      `SELECT id, number, customer_name, phone, postcode, city, manual_dispatch, stage FROM orders
       WHERE (awb IS NULL OR awb = '') AND history_only = 0
         AND ((stage IN ('shipped', 'delivered') AND shipped_at >= ?)
           OR (stage IN ('new', 'packing') AND payment_status IN ('paid', 'cod', 'credit') AND placed_at >= ?))
       ORDER BY COALESCE(shipped_at, placed_at) DESC`,
    )
    .all(since, since) as unknown as Waiting[];
}

const nameWords = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !['mr', 'mrs', 'ms', 'dr', 'smt', 'shri', 'sri'].includes(w));

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 3;
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = t;
    }
  }
  return prev[b.length];
}

/** 0–1: how well a handwritten or printed name fits an order's name (spelling slips, initials, word order). */
export function nameMatch(slip: string, order: string): number {
  const a = nameWords(slip);
  const b = nameWords(order);
  if (!a.length || !b.length) return 0;
  const used = new Set<number>();
  let hit = 0;
  for (const w of a) {
    const j = b.findIndex((v, k) => {
      if (used.has(k)) return false;
      if (v === w) return true;
      if (w.length === 1 || v.length === 1) return v[0] === w[0];
      const tol = Math.max(w.length, v.length) >= 7 ? 2 : Math.max(w.length, v.length) >= 4 ? 1 : 0;
      return editDistance(w, v) <= tol || (w.length >= 4 && v.length >= 4 && (v.startsWith(w) || w.startsWith(v)));
    });
    if (j >= 0) {
      used.add(j);
      hit += w.length === 1 || b[j].length === 1 ? 0.5 : 1;
    }
  }
  return hit / Math.max(a.length, Math.min(b.length, 2));
}

export function scoreSlip(s: Pick<AwbSlip, 'name' | 'phone' | 'pincode' | 'city' | 'order_ref'>, o: Pick<Waiting, 'number' | 'customer_name' | 'phone' | 'postcode' | 'city' | 'manual_dispatch'>) {
  let score = 0;
  let fullName = false;
  const why: string[] = [];
  const phone = (o.phone ?? '').replace(/\D/g, '').slice(-10);
  if (s.phone && phone.length === 10 && s.phone === phone) (score += 4, why.push('phone'));
  const pin = (o.postcode ?? '').replace(/\D/g, '');
  if (s.pincode && pin.length === 6 && s.pincode === pin) (score += 3, why.push('pincode'));
  const nm = s.name ? nameMatch(s.name, o.customer_name) : 0;
  // The whole name (two words or more) is strong on its own: booking lists carry nothing else.
  if (nm >= 0.99 && nameWords(s.name ?? '').length >= 2) (score += 4, why.push('full name'), (fullName = true));
  else if (nm >= 0.99) (score += 3, why.push('name'));
  else if (nm >= 0.5) (score += 2, why.push('name (close)'));
  const num = o.number.replace(/^#/, '');
  if (s.order_ref && num.length >= 3 && s.order_ref.replace(/^#/, '') === num) (score += 4, why.push('order number'));
  const city = (o.city ?? '').toLowerCase().trim();
  if (s.city && city.length >= 3 && (s.city.toLowerCase().includes(city) || city.includes(s.city.toLowerCase()))) (score += 1, why.push('city'));
  if (o.manual_dispatch && score > 0) score += 0.5;
  return { score, why, fullName };
}

const SURE = 5;

/** Photos waiting to be attached to the order their slip matches (in memory, 30 minutes). */
const inbox = new Map<string, { buf: Buffer; at: number }>();
export function keepPhoto(buf: Buffer): string {
  const now = Date.now();
  for (const [k, v] of inbox) if (now - v.at > 30 * 60_000) inbox.delete(k);
  while (inbox.size >= 60) inbox.delete(inbox.keys().next().value!);
  const token = crypto.randomBytes(12).toString('hex');
  inbox.set(token, { buf, at: now });
  return token;
}

/** Why a customer will or won't get the shipping message now. */
function tellNote(db: Db, orderId: number, now: Date): string | null {
  const o = getOrderRow(db, orderId);
  if (!o) return null;
  if (o.stage !== 'shipped') return 'Not messaged: the order is already marked delivered';
  if (o.shipped_at && now.getTime() - new Date(o.shipped_at).getTime() > 96 * 3_600_000) return 'Not messaged: shipped more than 4 days ago';
  const wa = !!o.phone && whatsappEnabled(db);
  const mail = !!o.email && orderEmailsOn(db) && !!emailConfigFromEnv();
  if (wa && mail) return null;
  if (wa) return 'WhatsApp only: order emails are off or there is no email address';
  if (mail) return 'Email only: WhatsApp order updates are off or there is no phone';
  return 'Not messaged yet: turn on order updates (WhatsApp) or order emails, and the message goes out';
}

/** Attaches a held photo to an order that has no AWB yet (before the AWB, so the shipping email carries it). */
export function attachInboxPhoto(db: Db, uploadsDir: string | null, orderId: number, token: string) {
  const held = inbox.get(token);
  const o = getOrderRow(db, orderId);
  if (!held || !uploadsDir || !o || o.awb) return;
  try {
    saveTrackingPhoto(db, uploadsDir, orderId, held.buf);
  } catch {
    // The AWB matters more than the photo.
  }
}

export function matchSlips(db: Db, slips: AwbSlip[], opts: { uploadsDir?: string | null; now?: Date; courier?: string | null } = {}): AwbSlipResult {
  const now = opts.now ?? new Date();
  const orders = waitingOrders(db, now);
  const taken = new Map((db.prepare("SELECT UPPER(awb) awb, number FROM orders WHERE awb IS NOT NULL AND awb != ''").all() as { awb: string; number: string }[]).map((r) => [r.awb, r.number]));
  const fallback = opts.courier?.trim() || null;
  const uniq = slips.filter((s, i) => slips.findIndex((x) => x.awb === s.awb) === i).map((s) => ({ ...s, courier: s.courier ?? fallback }));
  const already = uniq.filter((s) => taken.has(s.awb)).map((s) => ({ awb: s.awb, number: taken.get(s.awb)! }));
  const fresh = uniq.filter((s) => !taken.has(s.awb));
  // What the courier charged, for profit: kept by AWB, so it applies whenever the AWB reaches an order.
  for (const s of uniq) if (s.amount && s.awb_clear) saveCharge(db, s.awb, s.amount, 'receipt', now);
  const options = fresh.map((s) => ({
    s,
    ranked: orders
      .map((o) => ({ o, ...scoreSlip(s, o) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score),
  }));
  const used = new Set<number>();
  const saved: (AwbMatch & { told: string | null })[] = [];
  const check: AwbSlipResult['check'] = [];
  const pick = (x: { o: Waiting; score: number; why: string[] }): AwbOption => ({ order_id: x.o.id, number: x.o.number, customer_name: x.o.customer_name, city: x.o.city, score: x.score, why: x.why, unshipped: isUnshipped(x.o.stage) });
  for (const { s, ranked } of [...options].sort((a, b) => (b.ranked[0]?.score ?? 0) - (a.ranked[0]?.score ?? 0))) {
    const left = ranked.filter((x) => !used.has(x.o.id));
    const [best, next] = left;
    const clear = s.awb_clear && s.format_ok && validAwb(s.awb);
    const sure =
      !!best &&
      ((best.score >= SURE && (!next || best.score - next.score >= 2) && best.why.some((w) => w.includes('name') || w === 'phone' || w === 'order number')) ||
        (best.fullName && (!next || next.score < 2)));
    let shipFail: string | null = null;
    if (sure && clear && isUnshipped(best.o.stage)) {
      const r = markManualDispatch(db, [best.o.id]);
      if (!r.shipped.length) shipFail = `#${best.o.number} couldn't move to Shipped: ${r.skipped[0]?.reason ?? 'unknown reason'}`;
    }
    if (sure && clear && !shipFail) {
      used.add(best.o.id);
      // The photo first, so the shipping email can carry it.
      if (s.photo && opts.uploadsDir && inbox.has(s.photo) && slips.filter((x) => x.photo === s.photo).length === 1) {
        try {
          saveTrackingPhoto(db, opts.uploadsDir, best.o.id, inbox.get(s.photo)!.buf);
        } catch {
          // The AWB matters more than the photo.
        }
      }
      updateTracking(db, best.o.id, { awb: s.awb, ...(s.courier ? { courier: 'other' as const, courier_name: s.courier } : {}) }, 'app');
      logEvent(db, best.o.id, 'awb_from_receipt', `AWB ${s.awb} read from a courier receipt photo (matched on ${best.why.join(', ')})`, 'app');
      saved.push({ awb: s.awb, courier: s.courier, ...pick(best), told: tellNote(db, best.o.id, now) });
    } else {
      const reason = shipFail
        ? shipFail
        : !s.awb_clear
        ? 'Some characters of the AWB were hard to read: check it against the slip'
        : !s.format_ok
          ? (s.format_note ?? "The AWB doesn't look right")
          : !best
            ? 'No order without an AWB matches the name, pincode or phone'
            : best.fullName && next && next.score >= 2
              ? 'Another order has the same or a close name'
              : best.score < SURE
                ? `Only ${best.why.join(', ')} matched: not enough to be sure`
                : 'Two orders match about as well';
      check.push({ slip: s, reason, options: left.slice(0, 4).map(pick) });
    }
  }
  const waiting = orders.filter((o) => !used.has(o.id)).map((o) => ({ order_id: o.id, number: o.number, customer_name: o.customer_name, city: o.city, score: 0, why: [], unshipped: isUnshipped(o.stage) }));
  // A booked order (AWB saved, still being packed) whose receipt has arrived has gone: ship it.
  const known: typeof already = [];
  for (const a of already) {
    const o = db.prepare("SELECT id, customer_name, city, courier_name FROM orders WHERE UPPER(awb) = ? AND stage IN ('new', 'packing') AND history_only = 0").get(a.awb) as
      | { id: number; customer_name: string; city: string | null; courier_name: string | null }
      | undefined;
    if (o && markManualDispatch(db, [o.id]).shipped.length)
      saved.push({ awb: a.awb, courier: o.courier_name, order_id: o.id, number: a.number, customer_name: o.customer_name, city: o.city, score: 0, why: ['AWB'], told: tellNote(db, o.id, now) });
    else known.push(a);
  }
  return { saved, check, already: known, waiting };
}

export function requireReader(caller: ContentCaller | null | undefined): ContentCaller {
  if (!caller) throw new HttpError(400, 'Reading photos needs ANTHROPIC_API_KEY on the server');
  return caller;
}

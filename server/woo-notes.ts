// AWBs from WooCommerce order notes.
//
// When an order is booked in Shiprocket (or another shipping tool connected to the store), the tool
// writes the shipment back to the website order, usually as an order note with the AWB, courier and
// a tracking link. This reads those notes for paid orders still waiting for their AWB, so booking a
// shipment is enough: the order gets its AWB and moves to Packing. It ships (and the customer gets the
// tracking details) once the courier has it or the team marks it shipped.
//
// It needs no Shiprocket login, which matters because Shiprocket's API refuses the CRM's server.
// The courier webhook and the Shiprocket/Nimbuspost sync still work alongside it; whichever
// arrives first fills the AWB, and the rest see it is already there.

import { getSetting, setSetting, type Db } from './db.ts';
import { applyCourierUpdate, getOrderRow } from './orders.ts';
import type { Fetcher } from './woocommerce.ts';
import type { Courier } from '../shared/orders.ts';

const iso = (d = new Date()) => d.toISOString();
const MIN = 60_000;
/** Each waiting order is looked at no more than this often; older ones, less often. */
const RECHECK_MS = 20 * MIN;
const RECHECK_OLD_MS = 120 * MIN;
const OLD_AFTER_MS = 3 * 86_400_000;
/** When each waiting order was last read. Kept in the database, so a restart doesn't read them all again. */
const CHECKS_KEY = 'woo_note_checks';

interface WooNote {
  id?: number;
  note?: string;
  date_created_gmt?: string;
  customer_note?: boolean;
  author?: string;
}

const COURIER_NAMES = [
  'Delhivery', 'Xpressbees', 'XpressBees', 'Ekart', 'Blue Dart', 'BlueDart', 'DTDC', 'Shadowfax', 'Ecom Express', 'Amazon Shipping',
  'India Post', 'Speed Post', 'Professional Couriers', 'Trackon', 'Gati', 'Smartr', 'Shree Maruti', 'Bluedart',
];

// "AWB: 1234567890", "AWB No. 1234567890", "Tracking number - SF123456789", "Waybill #1234…"
const AWB_RE = /\b(?:awb|air\s*way\s*bill|airwaybill|way\s*bill|tracking\s*(?:no|number|id|code))\b\.?\s*(?:no\b\.?|number|#|code|id)?\s*(?:is)?\s*[:#\-–]?\s*([A-Z0-9]{8,22})\b/i;

/** The AWB, courier and link in one order note, or null. Notes the app wrote itself are skipped. */
export function shipmentFromNote(raw: string): { awb: string; courier: Courier | null; courier_name: string | null; tracking_url: string | null } | null {
  const text = raw.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text || /^Kochin Jerky CRM:/i.test(text)) return null;
  const m = AWB_RE.exec(text);
  // An AWB is mostly digits; this keeps words like "assigned" out.
  if (!m || (m[1].match(/\d/g)?.length ?? 0) < 6) return null;
  const courier: Courier | null = /shiprocket/i.test(text) ? 'shiprocket' : /nimbus/i.test(text) ? 'nimbuspost' : null;
  const name = COURIER_NAMES.find((c) => new RegExp(`\\b${c.replace(' ', '\\s*')}\\b`, 'i').test(text)) ?? null;
  const link = /https?:\/\/[^\s"'<>]+/i.exec(raw)?.[0]?.replace(/[).,]+$/, '') ?? null;
  return { awb: m[1].toUpperCase(), courier, courier_name: name, tracking_url: link };
}

/** Paid store orders, booked or about to be, that have no AWB yet. */
function waiting(db: Db, now: Date) {
  return db
    .prepare(
      `SELECT id, external_id, placed_at FROM orders
       WHERE external_source = 'woocommerce' AND external_id IS NOT NULL AND history_only = 0 AND awb IS NULL
         AND payment_status IN ('paid', 'cod') AND stage IN ('new', 'packing', 'shipped') AND placed_at >= ?
       ORDER BY placed_at DESC LIMIT 60`,
    )
    .all(iso(new Date(now.getTime() - 21 * 86_400_000))) as { id: number; external_id: number; placed_at: string }[];
}

/** Reads the notes of orders waiting for an AWB. Returns how many got one. */
export async function awbsFromStoreNotes(db: Db, fetcher: Fetcher, now = new Date()) {
  let found = 0;
  let calls = 0;
  const orders = waiting(db, now);
  const saved = JSON.parse(getSetting(db, CHECKS_KEY) || '{}') as Record<string, number>;
  // Orders no longer waiting drop out of the list.
  const checks = Object.fromEntries(orders.filter((o) => saved[o.id]).map((o) => [o.id, saved[o.id]]));
  for (const o of orders) {
    const every = now.getTime() - Date.parse(o.placed_at) > OLD_AFTER_MS ? RECHECK_OLD_MS : RECHECK_MS;
    if (now.getTime() - (checks[o.id] ?? 0) < every) continue;
    if (calls++ >= 25) break; // a slice per run; the rest next time
    checks[o.id] = now.getTime();
    setSetting(db, CHECKS_KEY, JSON.stringify(checks));
    let notes: WooNote[];
    try {
      notes = (await fetcher(`orders/${o.external_id}/notes`, 1)).items as WooNote[];
    } catch (err) {
      console.error(`Order notes for store order ${o.external_id}:`, err instanceof Error ? err.message : err);
      // One order missing from the store is fine; anything else means the store is struggling, so stop asking.
      if (err instanceof Error && /HTTP 404/.test(err.message)) continue;
      break;
    }
    // Newest first, as the store lists them; a re-booked shipment's newer AWB wins.
    const sorted = [...notes].sort((a, b) => String(b.date_created_gmt ?? '').localeCompare(String(a.date_created_gmt ?? '')));
    for (const n of sorted) {
      if (n.customer_note === true && !/awb|tracking/i.test(n.note ?? '')) continue;
      const s = shipmentFromNote(String(n.note ?? ''));
      if (!s) continue;
      const before = getOrderRow(db, o.id);
      if (!before || before.awb) break;
      applyCourierUpdate(
        db,
        o.id,
        { awb: s.awb, courier: s.courier ?? 'other', courier_name: s.courier_name, tracking_url: s.tracking_url, status: null, at: n.date_created_gmt ? `${n.date_created_gmt}Z` : null },
        now,
        'woocommerce',
      );
      if (getOrderRow(db, o.id)?.awb) found++;
      break;
    }
  }
  return found;
}

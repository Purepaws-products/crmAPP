// WooCommerce ⇄ order pipeline.
//  - importWooOrders: creates/updates pipeline orders from store orders (items, address, payment,
//    tracking added by the Shipment Tracker plugin) and moves them along when the store moves them.
//  - processWooOutbox: sends the app's changes back (shipped / completed / processing / cancelled).
//    Needs a Read/Write API key; with a read-only key the changes wait and the screen says so.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { saveAttribution, saveCoupons, saveShipping } from './attribution.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { erasedSince } from './privacy.ts';
import { getItemBySku } from './inventory.ts';
import {
  applyCourierUpdate,
  autoDeliver,
  cancelOrder,
  confirmPayment,
  courierStatus,
  deliverOrder,
  getOrderRow,
  goLive,
  insertOrder,
  logEvent,
  queueNotification,
  shipOrder,
  startPacking,
  type OrderRow,
} from './orders.ts';
import { fetchAll, httpFetcher, type Fetcher, type WooConfig } from './woocommerce.ts';
import { linkStoreOrder, pushWhatsAppOrders, setStorePushHook } from './wa-woo.ts';
import { sendPayLinks } from './chat-order.ts';
import { awbsFromStoreNotes } from './woo-notes.ts';
import { isUnshipped, type Courier, type OrderStage, type PaymentStatus } from '../shared/orders.ts';

interface WooAddr {
  first_name?: string;
  last_name?: string;
  company?: string;
  address_1?: string;
  address_2?: string;
  city?: string;
  state?: string;
  postcode?: string;
  email?: string;
  phone?: string;
}

export interface WooOrderFull {
  id: number;
  number?: string;
  status: string;
  currency?: string;
  total: string;
  date_created_gmt: string;
  date_modified_gmt?: string;
  date_completed_gmt?: string | null;
  payment_method?: string;
  payment_method_title?: string;
  transaction_id?: string;
  date_paid_gmt?: string | null;
  billing?: WooAddr;
  shipping?: WooAddr;
  line_items?: { sku?: string; name?: string; quantity?: number; price?: number | string; total?: string }[];
  meta_data?: { key: string; value: unknown }[];
  coupon_lines?: { code?: string }[];
  shipping_total?: string;
  refunds?: { total?: string }[];
}

/** Refunds made in the store (partial ones don't change the order's status). */
function saveRefunds(db: Db, orderId: number, refunds: WooOrderFull['refunds']) {
  if (!refunds) return;
  const amount = refunds.reduce((s, r) => s + Math.abs(Number(r.total) || 0), 0);
  db.prepare('UPDATE orders SET refund_amount = ? WHERE id = ?').run(amount || null, orderId);
}

const HISTORY_DAYS = 14;
const SKIP = new Set(['pending', 'checkout-draft', 'trash']);
const gmt = (s?: string | null) => (s ? new Date(s.endsWith('Z') ? s : `${s}Z`).toISOString() : null);
const clean = (s?: string | null) => (s ?? '').trim() || null;

/** What the store's state means for the pipeline. */
export function wooStage(o: WooOrderFull, tracking: Tracking): OrderStage {
  const s = o.status;
  if (s === 'cancelled' || s === 'failed' || s === 'refunded') return 'cancelled';
  // Read with the courier rules: "Out for delivery" and "Undelivered" are not deliveries.
  const carrier = courierStatus(tracking.status);
  if (s === 'completed' || s === 'delivered' || carrier === 'delivered') return 'delivered';
  if (s === 'shipped' || s === 'out-for-delivery' || s === 'in-transit' || carrier) return 'shipped';
  // Booked or being packed: still with us.
  if (tracking.awb || s === 'packed' || s === 'awaitingpickup' || s === 'pending-pickup') return 'packing';
  return 'new';
}

/** The store says delivered. The customer is told only when the courier's own status says so too. */
function deliveredInStore(db: Db, id: number, tracking: Tracking) {
  deliverOrder(db, id, 'woocommerce', new Date().toISOString(), courierStatus(tracking.status) === 'delivered');
}

export interface WooPayment {
  status: PaymentStatus;
  /** What shows the payment was made: Razorpay's payment id, or the UPI ref the customer entered. */
  ref: string | null;
}

const metaValue = (o: WooOrderFull, key: string) => {
  const v = (o.meta_data ?? []).find((m) => m.key === key)?.value;
  return typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
};

/**
 * Whether a store order was paid, from what the payment plugins record:
 *  - Razorpay sets the transaction id and paid date when the payment goes through; failed or abandoned
 *    payments have neither.
 *  - The UPI QR Code plugin (wc-upi) holds the order "on-hold" for checking, but marks
 *    _upiwc_order_paid = yes once the customer confirms the payment, usually with the UPI transaction
 *    ref (_transaction_upi_id) and a screenshot. That counts as paid; the ref is kept so the team can
 *    match it against the bank.
 *  - Any order the store moved on to processing, shipped or completed was accepted as paid there.
 */
export function wooPayment(o: WooOrderFull): WooPayment {
  const upiRef = metaValue(o, '_transaction_upi_id');
  const upiPaid = /^(yes|1|true)$/i.test(metaValue(o, '_upiwc_order_paid'));
  const screenshot = !!(metaValue(o, '_upiwc_screenshot_file') || metaValue(o, '_upiwc_order_attachment_id'));
  const txn = clean(o.transaction_id);
  const isUpi = o.payment_method === 'wc-upi' || upiPaid;
  const ref = txn
    ? `${o.payment_method === 'razorpay' ? 'Razorpay' : clean(o.payment_method_title) ?? 'Payment'} ${txn}`
    : isUpi && (upiRef || screenshot)
      ? ['UPI', upiRef ? `ref ${upiRef.slice(0, 60)}` : null, screenshot ? 'screenshot sent' : null].filter(Boolean).join(' · ')
      : null;
  if (o.status === 'refunded') return { status: 'refunded', ref };
  if (o.payment_method === 'cod') return { status: 'cod', ref };
  const evidence = !!txn || !!o.date_paid_gmt || (isUpi && upiPaid);
  if (evidence) return { status: 'paid', ref };
  if (o.status === 'cancelled' || o.status === 'failed') return { status: 'unpaid', ref };
  if (o.status === 'on-hold' || o.status === 'pending' || o.status === 'checkout-draft') return { status: 'pending', ref };
  return { status: 'paid', ref };
}

interface Tracking {
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  status: string | null;
}

/** Courier and AWB from the Shipment Tracker plugin (and similar plugins' meta). */
export function wooTracking(o: WooOrderFull): Tracking {
  const meta = new Map((o.meta_data ?? []).map((m) => [m.key, m.value]));
  let t: Record<string, unknown> = {};
  const raw = meta.get('_bt_shipment_tracking');
  if (raw && typeof raw === 'object') t = raw as Record<string, unknown>;
  else if (typeof raw === 'string') {
    try {
      t = JSON.parse(raw);
    } catch {
      t = {};
    }
  }
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);
  const awb = str(meta.get('_bt_shipping_awb')) ?? str(t.awb) ?? str(meta.get('awb')) ?? str(meta.get('AWB Number'));
  const provider = (str(meta.get('_bt_shipping_provider')) ?? str(t.shipping_provider) ?? '').toLowerCase();
  const courier: Courier | null = !awb ? null : provider.includes('shiprocket') ? 'shiprocket' : provider.includes('nimbus') ? 'nimbuspost' : 'other';
  return {
    courier,
    courier_name: str(t.courier_name) ?? (courier === 'other' ? provider || null : null),
    awb,
    tracking_url: str(t.tracking_url) ?? str(meta.get('track_url')) ?? str(meta.get('Tracking Url')),
    status: str(t.current_status),
  };
}

/** Whether the plugin's tracking says something the order doesn't have yet. */
const trackingChanged = (cur: { awb: string | null; tracking_url: string | null; courier_name: string | null; carrier_status: string | null }, t: Tracking) =>
  (!!t.awb && !cur.awb) || (!!t.tracking_url && !cur.tracking_url) || (!!t.courier_name && !cur.courier_name) || (!!t.status && t.status !== cur.carrier_status);

/**
 * Brings an order's payment in line with the store. Only moves forward: pending or not paid ->
 * paid, anything -> refunded, and pending -> not paid when the store cancels an unpaid order.
 * A payment confirmed by hand in the app is never undone by the store.
 */
function syncPayment(db: Db, cur: OrderRow, pay: WooPayment, now: Date) {
  let changed = false;
  if (pay.ref && pay.ref !== cur.payment_ref) {
    db.prepare('UPDATE orders SET payment_ref = ? WHERE id = ?').run(pay.ref, cur.id);
    changed = true;
  }
  if (pay.status === cur.payment_status || cur.payment_status === 'refunded' || cur.payment_status === 'cod' || cur.payment_status === 'credit') return changed;
  const at = now.toISOString();
  if (pay.status === 'paid' && (cur.payment_status === 'pending' || cur.payment_status === 'unpaid')) {
    if (cur.history_only || cur.payment_status === 'unpaid') {
      db.prepare("UPDATE orders SET payment_status = 'paid', updated_at = ? WHERE id = ?").run(at, cur.id);
      if (!cur.history_only) logEvent(db, cur.id, 'payment_confirmed', 'Paid in the store', 'woocommerce');
    } else confirmPayment(db, cur.id, 'woocommerce');
    return true;
  }
  if (pay.status === 'refunded') {
    db.prepare("UPDATE orders SET payment_status = 'refunded', updated_at = ? WHERE id = ?").run(at, cur.id);
    return true;
  }
  // Cancelled in the store without any payment. 'paid' here was the old default for imports, unless someone confirmed it in the app.
  if (pay.status === 'unpaid' && (cur.payment_status === 'pending' || (cur.payment_status === 'paid' && !confirmedInApp(db, cur.id)))) {
    db.prepare("UPDATE orders SET payment_status = 'unpaid', updated_at = ? WHERE id = ?").run(at, cur.id);
    return true;
  }
  return changed;
}

const confirmedInApp = (db: Db, orderId: number) =>
  !!db.prepare("SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'payment_confirmed' AND source = 'app' LIMIT 1").get(orderId);

/** A store order the app created for one of its own orders (a WhatsApp order): link it, don't import a copy. */
function linkCrmOrder(db: Db, o: WooOrderFull, now: Date): { id: number } | undefined {
  const number = metaValue(o, '_kj_crm_order');
  if (!number) return undefined;
  const row = db.prepare("SELECT id FROM orders WHERE number = ? AND channel = 'whatsapp' AND external_id IS NULL").get(number) as { id: number } | undefined;
  if (!row) return undefined;
  linkStoreOrder(db, row.id, o.id, o.number != null ? String(o.number) : null, o.status, now);
  return row;
}

/** Upserts pipeline orders from WooCommerce orders. Returns how many orders changed. */
export function importWooOrders(db: Db, orders: WooOrderFull[], now = new Date()) {
  const live = new Date(goLive(db, now)).getTime();
  const firstImport = !getSetting(db, 'orders_first_import_done');
  const findByExternal = db.prepare("SELECT id FROM orders WHERE external_source = 'woocommerce' AND external_id = ?");
  const leadByEmail = db.prepare("SELECT id FROM leads WHERE external_source = 'woocommerce' AND external_id = ?");
  let changed = 0;

  for (const o of orders) {
    const existing = (findByExternal.get(o.id) as { id: number } | undefined) ?? linkCrmOrder(db, o, now);
    if (!existing && SKIP.has(o.status)) continue;
    const tracking = wooTracking(o);
    const target = wooStage(o, tracking);
    const placedAt = gmt(o.date_created_gmt) ?? now.toISOString();
    const b = o.billing ?? {};
    const s = o.shipping ?? {};
    const addr = clean(s.address_1) ? s : b;
    const email = clean(b.email)?.toLowerCase() ?? null;
    const leadId = email ? ((leadByEmail.get(email) as { id: number } | undefined)?.id ?? null) : null;
    const pay = wooPayment(o);

    try {
      transaction(db, () => {
        if (!existing) {
          // Before go-live, only recent unshipped orders enter the pipeline; the rest is history.
          const placedMs = new Date(placedAt).getTime();
          const beforeLive = placedMs < live;
          const unshipped = isUnshipped(target);
          const history = beforeLive && !(unshipped && placedMs >= live - HISTORY_DAYS * 86_400_000);
          // Someone erased since this order was placed stays anonymous.
          const erased = erasedSince(db, email, placedAt) || erasedSince(db, b.phone || s.phone, placedAt);
          const id = insertOrder(db, {
            channel: 'website',
            external_source: 'woocommerce',
            external_id: o.id,
            number: String(o.number ?? o.id),
            lead_id: leadId,
            customer_name: [clean(addr.first_name) ?? clean(b.first_name), clean(addr.last_name) ?? clean(b.last_name)].filter(Boolean).join(' ') || email || 'Customer',
            phone_raw: clean(b.phone) ?? clean(s.phone),
            email,
            address_1: clean(addr.address_1),
            address_2: clean(addr.address_2),
            city: clean(addr.city),
            state: clean(addr.state),
            postcode: clean(addr.postcode),
            stage: history ? (unshipped ? 'delivered' : target) : 'new',
            payment_status: pay.status,
            payment_method: clean(o.payment_method_title) ?? clean(o.payment_method),
            payment_ref: pay.ref,
            woo_status: o.status,
            total: Number(o.total) || 0,
            currency: o.currency || 'INR',
            history_only: history,
            notes: null,
            placed_at: placedAt,
            shipped_at: history && target !== 'cancelled' ? placedAt : null,
            delivered_at: history && (target === 'delivered' || unshipped) ? (gmt(o.date_completed_gmt) ?? placedAt) : null,
            delivered_by: history && (target === 'delivered' || unshipped) ? 'woocommerce' : null,
            cancelled_at: history && target === 'cancelled' ? (gmt(o.date_modified_gmt) ?? placedAt) : null,
            courier: tracking.courier,
            courier_name: tracking.courier_name,
            awb: tracking.awb,
            tracking_url: tracking.tracking_url,
            items: (o.line_items ?? []).map((l) => {
              const sku = clean(l.sku) ?? '';
              const item = sku ? getItemBySku(db, sku) : null;
              const qty = Number(l.quantity) || 0;
              return { item_id: item?.id ?? null, sku, name: clean(l.name) ?? sku, quantity: qty, unit_price: Number(l.price) || 0, line_total: Number(l.total) || 0 };
            }),
          });
          if (erased) db.prepare("UPDATE orders SET customer_name = 'Erased', phone = NULL, phone_raw = NULL, email = NULL, address_1 = NULL, address_2 = NULL, payment_ref = NULL, lead_id = NULL WHERE id = ?").run(id);
          saveAttribution(db, id, o.meta_data);
          saveCoupons(db, id, o.coupon_lines);
          saveShipping(db, id, o.shipping_total);
          saveRefunds(db, id, o.refunds);
          changed++;
          if (history) {
            logEvent(db, id, 'imported', `Imported from the store as history (${o.status})`, 'woocommerce');
            return;
          }
          logEvent(db, id, 'placed', `Website order (${o.status})`, 'woocommerce', placedAt);
          if (pay.status !== 'pending' && pay.status !== 'unpaid') queueNotification(db, id, 'order_confirmed');
          // An order that is already further along in the store follows it.
          if (target === 'shipped' || target === 'delivered') shipOrder(db, id, { source: 'woocommerce', ...tracking, quiet: target === 'delivered' });
          if (target === 'packing' && pay.status !== 'pending' && pay.status !== 'unpaid') startPacking(db, id, 'woocommerce');
          if (tracking.status && target !== 'delivered' && target !== 'cancelled') applyCourierUpdate(db, id, { ...tracking, at: gmt(o.date_modified_gmt) }, now, 'woocommerce');
          if (target === 'delivered') deliveredInStore(db, id, tracking);
          if (target === 'cancelled') cancelOrder(db, id, `Store status: ${o.status}`, 'woocommerce');
          return;
        }

        const cur = getOrderRow(db, existing.id)!;
        if (cur.woo_status !== o.status) {
          db.prepare('UPDATE orders SET woo_status = ?, updated_at = ? WHERE id = ?').run(o.status, now.toISOString(), cur.id);
          if (!cur.history_only) logEvent(db, cur.id, 'store_status', `Store status: ${o.status}`, 'woocommerce');
          changed++;
        }
        if (cur.lead_id == null && leadId) db.prepare('UPDATE orders SET lead_id = ? WHERE id = ?').run(leadId, cur.id);
        saveAttribution(db, cur.id, o.meta_data);
        saveCoupons(db, cur.id, o.coupon_lines);
        saveShipping(db, cur.id, o.shipping_total);
        saveRefunds(db, cur.id, o.refunds);
        if (syncPayment(db, cur, pay, now)) changed++;
        if (cur.history_only) return;
        // A bare "completed" with no AWB on an order the team is still packing proves nothing: it stays in Packing.
        const stillPacking = cur.stage === 'packing' && o.status === 'completed' && !cur.awb && !tracking.awb && courierStatus(tracking.status) !== 'delivered';
        if (isUnshipped(cur.stage) && (target === 'shipped' || target === 'delivered') && !stillPacking) {
          shipOrder(db, cur.id, { source: 'woocommerce', ...tracking, quiet: target === 'delivered' });
          changed++;
        }
        // Only when the store has just moved it, so an order the team sent back to New stays there.
        const paid = getOrderRow(db, cur.id)!.payment_status;
        if (cur.stage === 'new' && target === 'packing' && cur.woo_status !== o.status && paid !== 'pending' && paid !== 'unpaid') {
          startPacking(db, cur.id, 'woocommerce');
          changed++;
        }
        // The Shipment Tracker plugin's AWB and courier status: fills in tracking (which tells the
        // customer), and moves the order on for out for delivery, delivered, NDR and RTO.
        if ((tracking.awb || tracking.status) && trackingChanged(cur, tracking)) {
          applyCourierUpdate(db, cur.id, { ...tracking, at: gmt(o.date_modified_gmt) }, now, 'woocommerce');
          changed++;
        }
        const after = getOrderRow(db, cur.id)!;
        if (after.stage === 'shipped' && target === 'delivered') {
          deliveredInStore(db, cur.id, tracking);
          changed++;
        }
        if ((isUnshipped(after.stage) || after.stage === 'shipped') && target === 'cancelled') {
          cancelOrder(db, cur.id, `Store status: ${o.status}`, 'woocommerce');
          changed++;
        }
      });
    } catch (err) {
      console.error(`Order ${o.number ?? o.id} could not be imported:`, err instanceof Error ? err.message : err);
    }
  }
  if (firstImport && orders.length) setSetting(db, 'orders_first_import_done', now.toISOString());
  return changed;
}

// ---------- write-back ----------

export type WooWriter = (method: 'PUT' | 'POST', path: string, body: unknown) => Promise<{ status: number; body: unknown }>;

export function httpWriter(cfg: WooConfig): WooWriter {
  const auth = 'Basic ' + Buffer.from(`${cfg.key}:${cfg.secret}`).toString('base64');
  return async (method, path, body) => {
    const res = await fetch(`${cfg.url}/wp-json/wc/v3/${path}`, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

const WOO_STATUS = { shipped: 'shipped', completed: 'completed', processing: 'processing', cancelled: 'cancelled', note: null } as const;

/** Sends queued changes to WooCommerce. Stops early if the key can't write. */
export async function processWooOutbox(db: Db, write: WooWriter) {
  const pending = db
    .prepare(
      `SELECT w.id, w.action, w.note, w.attempts, o.external_id, o.number FROM woo_outbox w JOIN orders o ON o.id = w.order_id
       WHERE w.done_at IS NULL AND w.attempts < 20 ORDER BY w.id LIMIT 50`,
    )
    .all() as { id: number; action: keyof typeof WOO_STATUS; note: string | null; attempts: number; external_id: number; number: string }[];
  let sent = 0;
  for (const job of pending) {
    const fail = (msg: string) =>
      db.prepare('UPDATE woo_outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?').run(msg.slice(0, 300), job.id);
    try {
      if (job.note) {
        const n = await write('POST', `orders/${job.external_id}/notes`, { note: `Kochin Jerky CRM: ${job.note}`, customer_note: false });
        if (n.status === 401 || n.status === 403) {
          setSetting(db, 'woo_write_access', JSON.stringify({ state: 'denied', at: new Date().toISOString() }));
          fail('The WooCommerce key is read-only');
          return sent;
        }
      }
      // A note-only job (tracking added later) doesn't change the store's status.
      const r = WOO_STATUS[job.action] ? await write('PUT', `orders/${job.external_id}`, { status: WOO_STATUS[job.action] }) : { status: 200 };
      if (r.status === 401 || r.status === 403) {
        setSetting(db, 'woo_write_access', JSON.stringify({ state: 'denied', at: new Date().toISOString() }));
        fail('The WooCommerce key is read-only');
        return sent;
      }
      if (r.status >= 400) {
        fail(`Store answered HTTP ${r.status}`);
        continue;
      }
      setSetting(db, 'woo_write_access', JSON.stringify({ state: 'ok', at: new Date().toISOString() }));
      db.prepare('UPDATE woo_outbox SET done_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?').run(new Date().toISOString(), job.id);
      sent++;
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
    }
  }
  return sent;
}

export function wooWriteState(db: Db): { state: 'unknown' | 'ok' | 'denied'; at: string | null } {
  const raw = getSetting(db, 'woo_write_access');
  if (!raw) return { state: 'unknown', at: null };
  try {
    return JSON.parse(raw);
  } catch {
    return { state: 'unknown', at: null };
  }
}

// ---------- frequent order job ----------


/**
 * Once: re-reads store orders whose payment was worked out the old way (on-hold = pending,
 * everything else = paid), so UPI orders the customer paid show as paid, cancelled unpaid ones as
 * not paid, and recent orders get their Razorpay / UPI reference.
 */
export async function recheckPayments(db: Db, fetcher: Fetcher, now = new Date()) {
  if (getSetting(db, 'woo_payment_recheck_v1')) return 0;
  const ids = (
    db
      .prepare(
        `SELECT external_id FROM orders WHERE external_source = 'woocommerce' AND external_id IS NOT NULL AND (
           payment_status = 'pending' OR (stage = 'cancelled' AND payment_status = 'paid')
           OR (payment_ref IS NULL AND payment_status = 'paid' AND placed_at >= ?))
         ORDER BY placed_at DESC LIMIT 1000`,
      )
      .all(new Date(now.getTime() - 90 * 86_400_000).toISOString()) as { external_id: number }[]
  ).map((r) => r.external_id);
  let changed = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const batch = await fetchAll<WooOrderFull>(fetcher, `orders?include=${ids.slice(i, i + 100).join(',')}`);
    changed += importWooOrders(db, batch, now);
  }
  setSetting(db, 'woo_payment_recheck_v1', now.toISOString());
  if (ids.length) console.log(`Payment recheck: ${ids.length} store orders re-read, ${changed} updated`);
  return changed;
}

let jobRunning = false;

/** Every few minutes: pull recently changed store orders, send queued updates back, auto-deliver. */
export async function runOrderJob(db: Db, cfg: WooConfig | null, fetcher?: Fetcher, writer?: WooWriter, now = new Date()) {
  if (jobRunning) return;
  jobRunning = true;
  try {
    if (cfg) {
      const since = getSetting(db, 'woo_orders_since');
      // Before the first full sync there is nothing to compare against; the hourly sync does the import.
      if (since) {
        const from = new Date(new Date(since).getTime() - 5 * 60_000).toISOString().slice(0, 19);
        const recent = await fetchAll<WooOrderFull>(
          fetcher ?? httpFetcher(cfg),
          `orders?status=any&modified_after=${encodeURIComponent(from)}&dates_are_gmt=true&orderby=modified&order=asc`,
        );
        importWooOrders(db, recent, now);
        setSetting(db, 'woo_orders_since', now.toISOString());
        // Tracking plugins can save an AWB without changing the order's modified date, so shipped
        // orders from the last 3 weeks are re-read until they have an AWB and are delivered.
        const open = (
          db
            .prepare(
              `SELECT external_id FROM orders WHERE external_source = 'woocommerce' AND history_only = 0 AND external_id IS NOT NULL
               AND ((stage = 'shipped' AND shipped_at >= ?) OR stage = 'packing' OR (stage = 'new' AND payment_status = 'pending'))
               ORDER BY placed_at DESC LIMIT 100`,
            )
            .all(new Date(now.getTime() - 21 * 86_400_000).toISOString()) as { external_id: number }[]
        )
          .map((r) => r.external_id)
          .filter((id) => !recent.some((o) => o.id === id));
        if (open.length) {
          const again = await fetchAll<WooOrderFull>(fetcher ?? httpFetcher(cfg), `orders?include=${open.join(',')}`);
          importWooOrders(db, again, now);
        }
        await recheckPayments(db, fetcher ?? httpFetcher(cfg), now);
      }
      await processWooOutbox(db, writer ?? httpWriter(cfg));
      // Paid WhatsApp orders go to the store, where they're packed and shipped.
      await pushWhatsAppOrders(db, writer ?? httpWriter(cfg), fetcher ?? httpFetcher(cfg), now);
      // Orders placed in the WhatsApp chat: a pending website order and its "Pay now" link.
      await sendPayLinks(db, writer ?? httpWriter(cfg), cfg.url, now);
      // AWBs that Shiprocket (or another shipping tool) wrote onto store orders when they were booked.
      await awbsFromStoreNotes(db, fetcher ?? httpFetcher(cfg), now);
    }
    autoDeliver(db, now);
    jobOk(db, 'Store orders and tracking');
  } catch (err) {
    jobFailed(db, 'Store orders and tracking', err);
    console.error('Order job failed:', err instanceof Error ? err.message : err);
  } finally {
    jobRunning = false;
  }
}

export function scheduleOrderJob(db: Db, cfg: WooConfig | null, minutes = 10) {
  jobScheduled(db, 'Store orders and tracking', minutes);
  setTimeout(() => void runOrderJob(db, cfg), 60_000).unref();
  // A WhatsApp payment runs the job within seconds, so the order reaches the store straight away.
  const soon = () => void setTimeout(() => (jobRunning ? soon() : void runOrderJob(db, cfg)), 5_000).unref();
  setStorePushHook(soon);
  setInterval(() => void runOrderJob(db, cfg), minutes * 60_000).unref();
}

// The order pipeline: New → Packing → Shipped → Delivered (or Cancelled), for website and offline orders.
//
//  - New: paid/confirmed orders waiting to be packed. Stock is not taken yet, but each unshipped
//    order is matched (packing first, then oldest first) against stock on record,
//    first-expiry-first-out, so the screen shows which batches it will ship from.
//  - Packing: being packed; the customer is told the order is received and being packed. Set from
//    the app, the store's "packed" statuses, or a shipment booked but not yet collected.
//  - Shipped: set from the app, from WooCommerce (shipped status) or from the courier. Shipping
//    takes the pouches (combos split into their pouches) and packing supplies out of stock. If
//    stock on record is short the order still ships and is flagged.
//  - Delivered: from WooCommerce, a courier webhook, the app, or automatically 96 hours after
//    shipping for orders with an AWB that aren't flagged NDR / RTO.
// No customer message says a parcel has moved unless the order has a valid AWB, and "delivered" is
// sent only when the courier reports it or someone on the team marks it.
// Orders imported from before go-live are history only: no stock, no messages.
import crypto from 'node:crypto';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { bundleComponents, consume, getItem, getItemBySku } from './inventory.ts';
import { addActivity } from './repository.ts';
import { automationOn, enqueue, firstName as waFirstName, rupees, templatePayload, waConfigFromEnv } from './whatsapp.ts';
import { ORDER_EVENT_TEMPLATES } from '../shared/whatsapp.ts';
import { queueOrderEmail, type OrderEmailEvent } from './order-email.ts';
import { emailConfigFromEnv } from './email.ts';
import { courierLabel, trackingPageUrl } from './tracking.ts';
import {
  AUTO_DELIVER_HOURS,
  CHANNEL_LABELS,
  COURIER_LABELS,
  isUnshipped,
  normalizeIndianPhone,
  validAwb,
  type Courier,
  type NotificationEvent,
  type OfflineOrderInput,
  type OrderAllocation,
  type OrderBoard,
  type OrderCard,
  type OrderChannel,
  type OrderDetail,
  type OrderEmailRecord,
  type OrderException,
  type OrderItem,
  type OrderStage,
  type PaymentStatus,
  type ShipInput,
  type ShipPlan,
  type ShipPlanLine,
} from '../shared/orders.ts';
import { safeLink } from '../shared/shipping.ts';
import type { StockLot } from '../shared/erp.ts';

export type EventSource = 'app' | 'woocommerce' | 'courier' | 'auto' | 'zoho';
const iso = (d = new Date()) => d.toISOString();
const EPS = 1e-9;

/** Order WhatsApp messages go out when the Order updates switch is on and WhatsApp is connected. */
export const whatsappEnabled = (db: Db) => automationOn(db, 'order_updates') && !!waConfigFromEnv().cfg;

/** When the pipeline was switched on. Orders before this are imported as history. */
export function goLive(db: Db, now = new Date()) {
  let v = getSetting(db, 'orders_go_live');
  if (!v) {
    v = iso(now);
    setSetting(db, 'orders_go_live', v);
  }
  return v;
}

// ---------- reading ----------

export interface OrderRow {
  id: number;
  channel: OrderChannel;
  external_source: string | null;
  external_id: number | null;
  external_ref: string | null;
  external_modified: string | null;
  auto_deliver_off: number;
  number: string;
  lead_id: number | null;
  customer_name: string;
  phone: string | null;
  phone_raw: string | null;
  email: string | null;
  address_1: string | null;
  address_2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  stage: OrderStage;
  exception: OrderException | null;
  payment_status: PaymentStatus;
  payment_method: string | null;
  payment_ref: string | null;
  woo_status: string | null;
  total: number;
  currency: string;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  tracking_photo: string | null;
  carrier_status: string | null;
  carrier_status_at: string | null;
  carrier_checked_at: string | null;
  track_code: string | null;
  history_only: number;
  stock_status: 'ok' | 'short' | null;
  notes: string | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
  delivered_by: string | null;
  cancelled_at: string | null;
  packed_at: string | null;
  packed_items: string | null;
  manual_dispatch: number;
}

export const getOrderRow = (db: Db, id: number) =>
  (db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined) ?? null;

const itemsOf = (db: Db, orderId: number) =>
  db.prepare('SELECT id, item_id, sku, name, quantity, unit_price, line_total FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as unknown as OrderItem[];

/** Order lines as single stocked products: combos become their pouches. Unknown SKUs are listed separately. */
export function stockNeeds(db: Db, items: Pick<OrderItem, 'item_id' | 'sku' | 'name' | 'quantity'>[]) {
  const needs = new Map<number, number>();
  const untracked: string[] = [];
  for (const it of items) {
    const item = it.item_id ? getItem(db, it.item_id) : getItemBySku(db, it.sku);
    if (!item) {
      untracked.push(it.sku || it.name);
      continue;
    }
    if (item.is_bundle) {
      const comps = bundleComponents(db, item.id);
      if (!comps.length) untracked.push(item.sku);
      for (const c of comps) needs.set(c.component_id, (needs.get(c.component_id) ?? 0) + c.quantity * it.quantity);
    } else needs.set(item.id, (needs.get(item.id) ?? 0) + it.quantity);
  }
  return { needs, untracked };
}

/** Default packing for a dispatch: one courier cover sized by pouch count and one shipping label. */
function defaultPacking(db: Db, pouches: number) {
  const cover = pouches <= 2 ? 'COURIER-S' : pouches <= 6 ? 'COURIER-M' : 'COURIER-L';
  const out: { item_id: number; quantity: number }[] = [];
  for (const sku of [cover, 'SHIP-LABEL']) {
    const it = getItemBySku(db, sku);
    if (it && it.active) out.push({ item_id: it.id, quantity: 1 });
  }
  return out;
}

const openLots = (db: Db, itemId: number) =>
  db
    .prepare(
      `SELECT id, lot_code, quantity_remaining FROM stock_lots WHERE item_id = ? AND quantity_remaining > 0
       ORDER BY expires_at IS NULL, expires_at, received_at, id`,
    )
    .all(itemId) as Pick<StockLot, 'id' | 'lot_code' | 'quantity_remaining'>[];

/**
 * Soft reservation: walk orders being packed, then New ones, oldest first, allocating stock on record first-expiry-first-out,
 * so each order knows the batches it would ship from and whether it is covered.
 */
function reserveForNewOrders(db: Db, orders: OrderCard[]) {
  const remaining = new Map<number, { lot_code: string; left: number }[]>();
  const lotsFor = (itemId: number) => {
    if (!remaining.has(itemId)) remaining.set(itemId, openLots(db, itemId).map((l) => ({ lot_code: l.lot_code, left: l.quantity_remaining })));
    return remaining.get(itemId)!;
  };
  const queue = orders.filter((x) => isUnshipped(x.stage) && !x.history_only);
  for (const o of queue.sort((a, b) => Number(b.stage === 'packing') - Number(a.stage === 'packing') || a.placed_at.localeCompare(b.placed_at))) {
    const { needs, untracked } = stockNeeds(db, o.items);
    let ok = untracked.length === 0 && needs.size > 0;
    const codes = new Set<string>();
    for (const [itemId, qty] of needs) {
      let left = qty;
      for (const lot of lotsFor(itemId)) {
        if (left <= EPS) break;
        if (lot.left <= EPS) continue;
        const take = Math.min(left, lot.left);
        lot.left -= take;
        left -= take;
        codes.add(lot.lot_code);
      }
      if (left > EPS) ok = false;
    }
    o.batches = [...codes];
    o.stock_ready = ok;
  }
}

/** What was in the order when it was packed; a different answer later means it has to be packed again. */
export const packedSignature = (lines: Pick<OrderItem, 'sku' | 'name' | 'quantity'>[]) => {
  const sums = new Map<string, number>();
  for (const l of lines) {
    const k = (l.sku || l.name).trim().toLowerCase();
    sums.set(k, (sums.get(k) ?? 0) + l.quantity);
  }
  return JSON.stringify([...sums].sort(([a], [b]) => (a < b ? -1 : 1)));
};

function toCard(db: Db, r: OrderRow): OrderCard {
  const items = itemsOf(db, r.id);
  const shippedCodes =
    isUnshipped(r.stage)
      ? []
      : (
          db
            .prepare(
              `SELECT l.lot_code FROM stock_movements m JOIN stock_lots l ON l.id = m.lot_id JOIN items i ON i.id = m.item_id
               WHERE m.ref_type = 'order' AND m.ref_id = ? AND i.stage = 'finished'
               GROUP BY l.id HAVING SUM(m.change) < -1e-9 ORDER BY MIN(m.id)`,
            )
            .all(r.id) as { lot_code: string }[]
        ).map((x) => x.lot_code);
  return {
    id: r.id,
    channel: r.channel,
    number: r.number,
    lead_id: r.lead_id,
    customer_name: r.customer_name,
    phone: r.phone,
    city: r.city,
    stage: r.stage,
    exception: r.exception,
    payment_status: r.payment_status,
    payment_method: r.payment_method,
    payment_ref: r.payment_ref ?? null,
    woo_status: r.woo_status,
    total: r.total,
    currency: r.currency,
    courier: r.courier,
    courier_name: r.courier_name,
    awb: r.awb,
    tracking_url: r.tracking_url,
    has_slip: !!r.tracking_photo,
    manual_dispatch: !!r.manual_dispatch,
    carrier_status: r.carrier_status,
    carrier_status_at: r.carrier_status_at,
    history_only: !!r.history_only,
    stock_status: r.stock_status,
    placed_at: r.placed_at,
    shipped_at: r.shipped_at,
    delivered_at: r.delivered_at,
    delivered_by: r.delivered_by,
    items,
    batches: shippedCodes,
    stock_ready: null,
    external_source: r.external_source,
    external_ref: r.external_ref,
    auto_deliver_off: !!r.auto_deliver_off,
    packed: r.packed_at != null && r.packed_items === packedSignature(items),
  };
}

export function listOrders(db: Db, opts: { channel?: OrderChannel; search?: string; deliveredDays?: number; now?: Date } = {}): OrderBoard {
  const now = opts.now ?? new Date();
  const where = ["(stage IN ('new', 'packing', 'shipped') OR (stage = 'delivered' AND delivered_at >= ?))"];
  const params: (string | number)[] = [iso(new Date(now.getTime() - (opts.deliveredDays ?? 30) * 86_400_000))];
  if (opts.channel) {
    where.push('channel = ?');
    params.push(opts.channel);
  }
  const q = opts.search?.trim();
  if (q) {
    where.push('(number LIKE ? OR customer_name LIKE ? OR phone LIKE ? OR awb LIKE ? OR city LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like, like);
  }
  const rows = db
    .prepare(`SELECT * FROM orders WHERE ${where.join(' AND ')} ORDER BY placed_at DESC LIMIT 600`)
    .all(...params) as unknown as OrderRow[];
  const orders = rows.map((r) => toCard(db, r));
  reserveForNewOrders(db, orders);
  const cancelled = (
    db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE stage = 'cancelled' AND cancelled_at >= ?`).get(params[0]) as { n: number }
  ).n;
  return { orders, cancelled };
}

export function getOrder(db: Db, id: number): OrderDetail | null {
  const r = getOrderRow(db, id);
  if (!r) return null;
  const card = toCard(db, r);
  if (isUnshipped(r.stage)) {
    // Reserve against all unshipped orders so the plan matches the board.
    const all = (db.prepare("SELECT * FROM orders WHERE stage IN ('new', 'packing') AND history_only = 0").all() as unknown as OrderRow[]).map((x) =>
      x.id === r.id ? card : toCard(db, x),
    );
    reserveForNewOrders(db, all);
  }
  const allocations = db
    .prepare(
      `SELECT i.sku, i.name, l.lot_code, -SUM(m.change) AS quantity, i.unit, MIN(m.reason) AS reason
       FROM stock_movements m JOIN items i ON i.id = m.item_id LEFT JOIN stock_lots l ON l.id = m.lot_id
       WHERE m.ref_type = 'order' AND m.ref_id = ?
       GROUP BY m.item_id, m.lot_id HAVING SUM(m.change) < -1e-9 ORDER BY MIN(m.id)`,
    )
    .all(id) as unknown as OrderAllocation[];
  const notifications = (
    db.prepare('SELECT id, event, phone, status, payload, error, created_at FROM notifications WHERE order_id = ? ORDER BY id').all(id) as {
      payload: string;
    }[]
  ).map((n) => ({ ...n, payload: JSON.parse(n.payload) })) as OrderDetail['notifications'];
  return {
    ...card,
    email: r.email,
    phone_raw: r.phone_raw,
    address_1: r.address_1,
    address_2: r.address_2,
    state: r.state,
    postcode: r.postcode,
    notes: r.notes,
    cancelled_at: r.cancelled_at,
    events: db.prepare('SELECT id, kind, note, source, created_at FROM order_events WHERE order_id = ? ORDER BY id').all(id) as never,
    notifications,
    allocations,
    woo_pending: (db.prepare('SELECT COUNT(*) AS n FROM woo_outbox WHERE order_id = ? AND done_at IS NULL').get(id) as { n: number }).n,
    tracking_page: r.history_only || isUnshipped(r.stage) || r.stage === 'cancelled' ? null : trackingPageUrl(db, id),
    emails: db
      .prepare('SELECT id, event, to_email, status, error, created_at, sent_at FROM order_emails WHERE order_id = ? ORDER BY id')
      .all(id) as unknown as OrderEmailRecord[],
  };
}

/** What shipping this order would take from stock right now. */
export function shipPlan(db: Db, id: number): ShipPlan {
  const r = getOrderRow(db, id);
  if (!r) throw new HttpError(404, 'Order not found');
  const { needs, untracked } = stockNeeds(db, itemsOf(db, id));
  const line = (itemId: number, quantity: number): ShipPlanLine => {
    const it = getItem(db, itemId)!;
    const lots = openLots(db, itemId);
    const codes: string[] = [];
    let left = quantity;
    for (const l of lots) {
      if (left <= EPS) break;
      codes.push(l.lot_code);
      left -= l.quantity_remaining;
    }
    return { item_id: it.id, sku: it.sku, name: it.name, quantity, unit: it.unit, on_hand: lots.reduce((s, l) => s + l.quantity_remaining, 0), lots: codes };
  };
  const pouches = [...needs.values()].reduce((s, q) => s + q, 0);
  return {
    goods: [...needs].map(([itemId, q]) => line(itemId, q)),
    packing: defaultPacking(db, pouches).map((p) => line(p.item_id, p.quantity)),
    untracked,
  };
}

// ---------- events, WhatsApp queue, WooCommerce outbox ----------

export function logEvent(db: Db, orderId: number, kind: string, note: string | null, source: EventSource, at = iso()) {
  db.prepare('INSERT INTO order_events (order_id, kind, note, source, created_at) VALUES (?, ?, ?, ?, ?)').run(orderId, kind, note, source, at);
}

/** WhatsApp Cloud API template payload for an order event; variables in the order the template expects. */
export function notificationPayload(o: OrderRow, items: OrderItem[], event: NotificationEvent, trackingLink: string | null = o.tracking_url) {
  const summary = items.map((i) => `${i.quantity}× ${i.name}`).join(', ') || 'your items';
  const courier = o.courier === 'other' ? o.courier_name : o.courier ? COURIER_LABELS[o.courier] : null;
  const name = waFirstName(o.customer_name);
  const params: Record<NotificationEvent, string[]> = {
    order_confirmed: [name, o.number, summary, rupees(o.total)],
    order_packing: [name, o.number, summary],
    order_shipped: [name, o.number, courier ?? 'our courier', o.awb ?? '-', trackingLink ?? '-'],
    out_for_delivery: [name, o.number],
    order_delivered: [name, o.number],
    ndr_alert: [name, o.number, courier ?? 'the courier'],
  };
  return templatePayload(o.phone, ORDER_EVENT_TEMPLATES[event], params[event]);
}

/** Messages that say the parcel has moved: never sent for an order without a valid AWB. */
export const PARCEL_EVENTS: readonly string[] = ['order_shipped', 'out_for_delivery', 'order_delivered', 'ndr_alert'];
export const hasAwb = (o: { awb: string | null; phone: string | null }) => validAwb(o.awb, o.phone);

/** Records a WhatsApp message for an order event, once per order and event. */
export function queueNotification(db: Db, orderId: number, event: NotificationEvent) {
  const o = getOrderRow(db, orderId);
  if (!o || o.history_only || (PARCEL_EVENTS.includes(event) && !hasAwb(o))) return;
  enqueue(db, {
    event,
    phone: o.phone,
    name: o.customer_name,
    idem: `${orderId}:${event}`,
    automation: 'order_updates',
    payload: notificationPayload(o, itemsOf(db, orderId), event, o.tracking_url || trackingPageUrl(db, orderId)),
    order_id: orderId,
  });
}

/** WhatsApp and email to the customer for an order event. */
function notifyCustomer(db: Db, orderId: number, event: NotificationEvent & OrderEmailEvent) {
  const o = getOrderRow(db, orderId);
  if (!o || (PARCEL_EVENTS.includes(event) && !hasAwb(o))) return;
  queueNotification(db, orderId, event);
  queueOrderEmail(db, orderId, event, !!emailConfigFromEnv());
}

/**
 * Shipping details go to the customer once the order is shipped AND has a valid AWB: straight away when
 * shipped with one, or as soon as the AWB is added later (from the app, the courier, Shiprocket or Nimbuspost).
 */
let quietShipping = false;

export function announceShipping(db: Db, orderId: number, now = new Date()) {
  const o = getOrderRow(db, orderId);
  if (quietShipping || !o || o.history_only || o.stage !== 'shipped' || !hasAwb(o)) return;
  // An AWB found days after shipping (say, by the first sync) is old news to the customer.
  if (o.shipped_at && now.getTime() - new Date(o.shipped_at).getTime() > AUTO_DELIVER_HOURS * 3_600_000) return;
  notifyCustomer(db, orderId, 'order_shipped');
}

function queueWoo(db: Db, o: OrderRow, action: 'shipped' | 'completed' | 'processing' | 'cancelled' | 'note', note: string | null = null) {
  if (o.external_source !== 'woocommerce' || o.history_only) return;
  db.prepare('INSERT INTO woo_outbox (order_id, action, note, created_at) VALUES (?, ?, ?, ?)').run(o.id, action, note, iso());
}

const touch = (db: Db, id: number) => db.prepare('UPDATE orders SET updated_at = ? WHERE id = ?').run(iso(), id);

// ---------- transitions ----------

export interface TrackingPatch {
  courier?: Courier | null;
  courier_name?: string | null;
  awb?: string | null;
  tracking_url?: string | null;
}

export interface ShipOptions extends TrackingPatch {
  source: EventSource;
  at?: string;
  packing?: ShipInput['packing'];
  /** Already delivered by the time we hear of it: no "on its way" message. */
  quiet?: boolean;
}

const badAwb = () => new HttpError(400, "That doesn't look like an AWB or reference number: 8 to 25 letters and digits. Leave it empty if you don't have it yet.");

/** New → Packing: the customer is told the order is received and being packed. */
export function startPacking(db: Db, id: number, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'packing') return getOrder(db, id)!;
  if (o.stage !== 'new') throw new HttpError(409, `This order is already ${o.stage}`);
  if (source === 'app' && (o.payment_status === 'pending' || o.payment_status === 'unpaid'))
    throw new HttpError(409, 'Payment is still pending. Confirm the payment before packing.');
  transaction(db, () => {
    db.prepare("UPDATE orders SET stage = 'packing', updated_at = ? WHERE id = ?").run(iso(), id);
    logEvent(db, id, 'packing', null, source);
    notifyCustomer(db, id, 'order_packing');
  });
  return getOrder(db, id)!;
}

export function shipOrder(db: Db, id: number, opts: ShipOptions) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (!isUnshipped(o.stage)) throw new HttpError(409, `This order is already ${o.stage}`);
  if (opts.source === 'app' && (o.payment_status === 'pending' || o.payment_status === 'unpaid'))
    throw new HttpError(409, 'Payment is still pending. Confirm the payment before shipping.');
  if (opts.source === 'app' && opts.awb?.trim() && !validAwb(opts.awb, o.phone)) throw badAwb();
  if (opts.source === 'app' && opts.courier === 'other' && !opts.courier_name?.trim())
    throw new HttpError(400, 'Enter the courier name');
  const at = opts.at ?? iso();
  transaction(db, () => {
    let short = false;
    const notes: string[] = [];
    if (!o.history_only) {
      const { needs, untracked } = stockNeeds(db, itemsOf(db, id));
      if (untracked.length) notes.push(`Not stock-tracked: ${untracked.join(', ')}`);
      for (const [itemId, qty] of needs) {
        const r = consume(db, itemId, qty, 'order', { refType: 'order', refId: id, note: `Order ${o.number}`, allowShort: true });
        if (r.shortfall > EPS) {
          short = true;
          notes.push(`Short ${r.shortfall} ${getItem(db, itemId)!.sku}`);
        }
      }
      const pouches = [...needs.values()].reduce((s, q) => s + q, 0);
      for (const p of opts.packing ?? defaultPacking(db, pouches)) {
        if (!(p.quantity > 0)) continue;
        const r = consume(db, p.item_id, p.quantity, 'dispatch', { refType: 'order', refId: id, note: `Order ${o.number}`, allowShort: true });
        if (r.shortfall > EPS) {
          short = true;
          notes.push(`Short ${r.shortfall} ${getItem(db, p.item_id)!.sku}`);
        }
      }
    }
    db.prepare(
      `UPDATE orders SET stage = 'shipped', shipped_at = ?, courier = COALESCE(?, courier), courier_name = COALESCE(?, courier_name),
         awb = COALESCE(?, awb), tracking_url = COALESCE(?, tracking_url), stock_status = ?, auto_deliver_off = 0, updated_at = ? WHERE id = ?`,
    ).run(
      at,
      opts.courier ?? null,
      opts.courier_name?.trim() || null,
      opts.awb?.trim() || null,
      safeLink(opts.tracking_url),
      o.history_only ? null : short ? 'short' : 'ok',
      iso(),
      id,
    );
    const after = getOrderRow(db, id)!;
    const via = after.courier === 'other' ? after.courier_name : after.courier ? COURIER_LABELS[after.courier] : null;
    logEvent(db, id, 'shipped', [via, after.awb && `AWB ${after.awb}`, ...notes].filter(Boolean).join(' · ') || null, opts.source, at);
    if (!opts.quiet) announceShipping(db, id, new Date(at));
    // The store emails its customer on "shipped", so it hears of it only once there is an AWB.
    if (opts.source !== 'woocommerce' && hasAwb(after)) queueWoo(db, after, 'shipped', [via, after.awb && `AWB ${after.awb}`, after.tracking_url].filter(Boolean).join(' · ') || null);
  });
  return getOrder(db, id)!;
}

/**
 * Shipped → Delivered. `tell` sends the "delivered" message (which also needs a valid AWB): only when
 * the courier reports the delivery or someone marks it, never on the 96-hour guess or a store status.
 */
export function deliverOrder(db: Db, id: number, source: EventSource, at = iso(), tell = source === 'app' || source === 'courier') {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'delivered') return getOrder(db, id)!;
  if (o.stage !== 'shipped') throw new HttpError(409, isUnshipped(o.stage) ? 'Ship the order first' : 'This order was cancelled');
  transaction(db, () => {
    db.prepare("UPDATE orders SET stage = 'delivered', delivered_at = ?, delivered_by = ?, exception = NULL, updated_at = ? WHERE id = ?").run(
      at,
      source,
      iso(),
      id,
    );
    logEvent(db, id, 'delivered', source === 'auto' ? `No update ${AUTO_DELIVER_HOURS} hours after shipping` : null, source, at);
    if (tell) queueNotification(db, id, 'order_delivered');
    if (source !== 'woocommerce') queueWoo(db, o, 'completed');
  });
  return getOrder(db, id)!;
}

export function setException(db: Db, id: number, exception: OrderException | null, note: string | null, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage !== 'shipped') throw new HttpError(409, 'Only shipped orders can be flagged');
  if (o.exception === exception) return getOrder(db, id)!;
  transaction(db, () => {
    db.prepare('UPDATE orders SET exception = ?, updated_at = ? WHERE id = ?').run(exception, iso(), id);
    logEvent(db, id, exception ?? 'exception_cleared', note, source);
    if (exception === 'ndr') notifyCustomer(db, id, 'ndr_alert');
  });
  return getOrder(db, id)!;
}

export function outForDelivery(db: Db, id: number, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o || o.stage !== 'shipped') return;
  if (db.prepare("SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'out_for_delivery'").get(id)) return;
  logEvent(db, id, 'out_for_delivery', null, source);
  notifyCustomer(db, id, 'out_for_delivery');
  touch(db, id);
}

export function confirmPayment(db: Db, id: number, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.payment_status !== 'pending' && o.payment_status !== 'unpaid') return getOrder(db, id)!;
  transaction(db, () => {
    db.prepare("UPDATE orders SET payment_status = 'paid', updated_at = ? WHERE id = ?").run(iso(), id);
    logEvent(db, id, 'payment_confirmed', null, source);
    if (o.stage === 'new') queueNotification(db, id, 'order_confirmed');
    if (source === 'app') queueWoo(db, o, 'processing');
  });
  return getOrder(db, id)!;
}

export function cancelOrder(db: Db, id: number, note: string | null, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'cancelled') return getOrder(db, id)!;
  if (o.stage === 'delivered' && source === 'app') throw new HttpError(409, 'Delivered orders can’t be cancelled. Record a return in Inventory instead.');
  transaction(db, () => {
    db.prepare("UPDATE orders SET stage = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ?").run(iso(), iso(), id);
    const extra = o.stage === 'shipped' && !o.history_only ? 'Stock taken at shipping stays out; record a return in Inventory if it comes back.' : null;
    logEvent(db, id, 'cancelled', [note, extra].filter(Boolean).join(' ') || null, source);
    if (source === 'app') queueWoo(db, o, 'cancelled');
  });
  return getOrder(db, id)!;
}

export function updateTracking(db: Db, id: number, t: TrackingPatch, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (source === 'app' && t.awb?.trim() && !validAwb(t.awb, o.phone)) throw badAwb();
  db.prepare(
    `UPDATE orders SET courier = COALESCE(?, courier), courier_name = COALESCE(?, courier_name), awb = COALESCE(?, awb),
       tracking_url = COALESCE(?, tracking_url), updated_at = ? WHERE id = ?`,
  ).run(t.courier ?? null, t.courier_name?.trim() || null, t.awb?.trim() || null, safeLink(t.tracking_url), iso(), id);
  logEvent(db, id, 'tracking', [t.awb && `AWB ${t.awb}`, t.tracking_url].filter(Boolean).join(' · ') || null, source);
  const after = getOrderRow(db, id)!;
  if (hasAwb(after) && !hasAwb(o)) {
    announceShipping(db, id);
    // Not shipped yet: the store gets it with the "shipped" status.
    if (source !== 'woocommerce' && !isUnshipped(after.stage))
      queueWoo(db, after, after.stage === 'shipped' ? 'shipped' : 'note', ['Tracking added', courierLabel(after), `AWB ${after.awb}`, after.tracking_url].filter(Boolean).join(' · '));
  }
  return getOrder(db, id)!;
}

/**
 * Shipped orders with a valid AWB and no exception count as delivered 96 hours after shipping, unless
 * the courier has reported on them in the last 48 hours: those wait for the courier to say delivered.
 * The customer isn't told: nobody has seen the parcel arrive. Without an AWB an order stays in Shipped.
 */
export function autoDeliver(db: Db, now = new Date()) {
  const cutoff = iso(new Date(now.getTime() - AUTO_DELIVER_HOURS * 3_600_000));
  const live = iso(new Date(now.getTime() - 48 * 3_600_000));
  const due = (db
    .prepare(
      `SELECT id, shipped_at, awb, phone FROM orders WHERE stage = 'shipped' AND exception IS NULL AND auto_deliver_off = 0 AND shipped_at <= ?
         AND (carrier_status_at IS NULL OR carrier_status_at < ?)`,
    )
    .all(cutoff, live) as { id: number; shipped_at: string; awb: string | null; phone: string | null }[]).filter(hasAwb);
  for (const o of due) deliverOrder(db, o.id, 'auto', iso(new Date(new Date(o.shipped_at).getTime() + AUTO_DELIVER_HOURS * 3_600_000)));
  return due.length;
}

// ---------- moving between stages ----------

/** Puts everything this order still has out of stock back into the lots it came from. Returns lines returned. */
function returnOrderStock(db: Db, o: OrderRow) {
  const out = db
    .prepare(
      `SELECT item_id, lot_id, -SUM(change) AS qty, MAX(unit_cost) AS unit_cost FROM stock_movements
       WHERE ref_type = 'order' AND ref_id = ? AND lot_id IS NOT NULL GROUP BY item_id, lot_id HAVING SUM(change) < -1e-9`,
    )
    .all(o.id) as { item_id: number; lot_id: number; qty: number; unit_cost: number | null }[];
  const put = db.prepare('UPDATE stock_lots SET quantity_remaining = quantity_remaining + ? WHERE id = ?');
  const log = db.prepare(
    `INSERT INTO stock_movements (item_id, lot_id, change, reason, ref_type, ref_id, unit_cost, note, created_at)
     VALUES (?, ?, ?, 'return', 'order', ?, ?, ?, ?)`,
  );
  for (const m of out) {
    put.run(m.qty, m.lot_id);
    log.run(m.item_id, m.lot_id, m.qty, o.id, m.unit_cost, `Order ${o.number} moved back to New`, iso());
  }
  return out.length;
}

/**
 * Moves an order to another board stage by hand.
 *  - New → Packing tells the customer it is being packed. Shipped → Delivered marks it delivered.
 *    New or Packing → Shipped / Delivered needs the ship form (courier, stock), so it is refused here.
 *  - Back to New or Packing returns the stock taken at shipping to its lots. New clears the courier details; Packing keeps them.
 *  - Delivered → Shipped turns off automatic delivery for the order, or it would be re-delivered at once.
 */
export function moveOrder(db: Db, id: number, target: 'new' | 'packing' | 'shipped' | 'delivered', source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'cancelled') throw new HttpError(409, 'This order was cancelled');
  if (o.stage === target) return getOrder(db, id)!;
  if (o.stage === 'new' && target === 'packing') return startPacking(db, id, source);
  if (o.stage === 'packing' && target === 'new') {
    transaction(db, () => {
      db.prepare("UPDATE orders SET stage = 'new', packed_at = NULL, packed_items = NULL, updated_at = ? WHERE id = ?").run(iso(), id);
      logEvent(db, id, 'moved_back', 'Back to New.', source);
    });
    return getOrder(db, id)!;
  }
  if (isUnshipped(o.stage)) throw new HttpError(409, 'Ship the order first: choose the courier in the ship form.');
  if (target === 'delivered') return deliverOrder(db, id, source);
  transaction(db, () => {
    if (o.stage === 'delivered') {
      db.prepare('UPDATE orders SET stage = ?, delivered_at = NULL, delivered_by = NULL, auto_deliver_off = 1, updated_at = ? WHERE id = ?').run(
        'shipped',
        iso(),
        id,
      );
      if (target === 'shipped') {
        logEvent(db, id, 'moved_back', 'Back to Shipped. Automatic delivery is off for this order.', source);
        queueWoo(db, o, 'shipped');
      }
    }
    if (target === 'new' || target === 'packing') {
      const lines = o.history_only ? 0 : returnOrderStock(db, o);
      const clear = target === 'new' ? 'courier = NULL, courier_name = NULL, awb = NULL, tracking_url = NULL, packed_at = NULL, packed_items = NULL,' : '';
      db.prepare(
        `UPDATE orders SET stage = ?, shipped_at = NULL, delivered_at = NULL, delivered_by = NULL, ${clear}
           stock_status = NULL, exception = NULL, auto_deliver_off = 0, manual_dispatch = 0, updated_at = ? WHERE id = ?`,
      ).run(target, iso(), id);
      const label = target === 'new' ? 'Back to New.' : 'Back to Packing.';
      logEvent(db, id, 'moved_back', lines ? `${label} Stock taken at shipping was returned to its lots.` : label, source);
      queueWoo(db, o, 'processing');
    }
  });
  return getOrder(db, id)!;
}

// ---------- offline orders ----------

const PREFIX: Record<Exclude<OrderChannel, 'website'>, string> = { whatsapp: 'WA', offline_retail: 'B2B', direct: 'DIR' };

export function nextNumber(db: Db, channel: Exclude<OrderChannel, 'website'>) {
  const prefix = PREFIX[channel];
  const rows = db.prepare('SELECT number FROM orders WHERE channel = ?').all(channel) as { number: string }[];
  const max = rows.reduce((m, r) => Math.max(m, Number(/-(\d+)$/.exec(r.number)?.[1] ?? 0)), 0);
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}

export interface NewOrderRow {
  channel: OrderChannel;
  external_source?: string | null;
  external_id?: number | string | null;
  external_ref?: string | null;
  external_modified?: string | null;
  number: string;
  lead_id: number | null;
  customer_name: string;
  phone_raw: string | null;
  email: string | null;
  address_1: string | null;
  address_2: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  stage: OrderStage;
  payment_status: PaymentStatus;
  payment_method: string | null;
  payment_ref?: string | null;
  woo_status?: string | null;
  total: number;
  currency: string;
  history_only: boolean;
  notes: string | null;
  placed_at: string;
  shipped_at?: string | null;
  delivered_at?: string | null;
  delivered_by?: string | null;
  cancelled_at?: string | null;
  courier?: Courier | null;
  courier_name?: string | null;
  awb?: string | null;
  tracking_url?: string | null;
  items: { item_id: number | null; sku: string; name: string; quantity: number; unit_price: number; line_total: number }[];
}

/** Inserts an order and its lines. Call inside a transaction. */
export function insertOrder(db: Db, o: NewOrderRow) {
  const now = iso();
  const r = db
    .prepare(
      `INSERT INTO orders (channel, external_source, external_id, external_ref, external_modified, number, lead_id, customer_name, phone, phone_raw, email,
         address_1, address_2, city, state, postcode, stage, payment_status, payment_method, payment_ref, woo_status, total, currency,
         courier, courier_name, awb, tracking_url, history_only, notes, placed_at, shipped_at, delivered_at, delivered_by,
         cancelled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.channel, o.external_source ?? null, o.external_id ?? null, o.external_ref ?? null, o.external_modified ?? null, o.number, o.lead_id, o.customer_name,
      normalizeIndianPhone(o.phone_raw), o.phone_raw, o.email, o.address_1, o.address_2, o.city, o.state, o.postcode,
      o.stage, o.payment_status, o.payment_method, o.payment_ref ?? null, o.woo_status ?? null, o.total, o.currency,
      o.courier ?? null, o.courier_name ?? null, o.awb ?? null, safeLink(o.tracking_url), o.history_only ? 1 : 0, o.notes,
      o.placed_at, o.shipped_at ?? null, o.delivered_at ?? null, o.delivered_by ?? null, o.cancelled_at ?? null, now, now,
    );
  const id = Number(r.lastInsertRowid);
  const ins = db.prepare('INSERT INTO order_items (order_id, item_id, sku, name, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const it of o.items) ins.run(id, it.item_id, it.sku, it.name, it.quantity, it.unit_price, it.line_total);
  return id;
}

/** An existing customer with this email or mobile number, if any. */
export function findLeadId(db: Db, email: string | null, phoneRaw: string | null): number | null {
  const phone = normalizeIndianPhone(phoneRaw);
  return (
    (email && (db.prepare('SELECT id FROM leads WHERE lower(email) = lower(?)').get(email) as { id: number } | undefined)?.id) ||
    (phone &&
      (
        db
          .prepare("SELECT id FROM leads WHERE replace(replace(replace(phone, ' ', ''), '-', ''), '+91', '') = ?")
          .get(phone.slice(3)) as { id: number } | undefined
      )?.id) ||
    null
  );
}

export function createOfflineOrder(db: Db, input: OfflineOrderInput) {
  if (!input.items.length) throw new HttpError(400, 'Add at least one product');
  const lines = input.items.map((l) => {
    const it = getItem(db, l.item_id);
    if (!it || it.stage !== 'finished') throw new HttpError(400, 'Orders can only contain finished products');
    return { item_id: it.id, sku: it.sku, name: it.name, quantity: l.quantity, unit_price: l.unit_price, line_total: l.quantity * l.unit_price };
  });
  const leadId = input.lead_id ?? findLeadId(db, input.email, input.phone);
  const id = transaction(db, () => {
    const orderId = insertOrder(db, {
      channel: input.channel,
      number: nextNumber(db, input.channel),
      lead_id: leadId,
      customer_name: input.customer_name,
      phone_raw: input.phone,
      email: input.email,
      address_1: input.address_1,
      address_2: input.address_2,
      city: input.city,
      state: input.state,
      postcode: input.postcode,
      stage: 'new',
      payment_status: input.payment_status,
      payment_method: null,
      total: lines.reduce((s, l) => s + l.line_total, 0),
      currency: 'INR',
      history_only: false,
      notes: input.notes,
      placed_at: iso(),
      items: lines,
    });
    logEvent(db, orderId, 'placed', `${CHANNEL_LABELS[input.channel]} order entered in the app`, 'app');
    if (input.payment_status !== 'pending') queueNotification(db, orderId, 'order_confirmed');
    if (leadId) {
      const o = getOrderRow(db, orderId)!;
      addActivity(db, leadId, 'order', `Order #${o.number}: ₹${o.total.toFixed(0)} (${CHANNEL_LABELS[input.channel]})`);
    }
    return orderId;
  });
  return getOrder(db, id)!;
}

// ---------- logistics webhook ----------

export const webhookToken = (secret: string) =>
  crypto.createHmac('sha256', secret).update('logistics-webhook').digest('base64url').slice(0, 32);

const pick = (body: Record<string, unknown>, keys: string[]) => {
  for (const k of keys) {
    const v = body[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
};

/** Maps a courier status text to what it means for the pipeline. */
export function courierStatus(text: string | null): 'shipped' | 'out_for_delivery' | 'delivered' | 'ndr' | 'rto' | null {
  const s = (text ?? '').toUpperCase().replace(/[_-]+/g, ' ');
  if (!s) return null;
  if (/\bRTO\b|RETURN(ED)? TO ORIGIN/.test(s)) return 'rto';
  if (/UNDELIVERED|\bNDR\b|DELIVERY FAILED|FAILED DELIVERY|NOT DELIVERED/.test(s)) return 'ndr';
  if (/OUT FOR DELIVERY/.test(s)) return 'out_for_delivery';
  // Booked, not yet collected: the parcel is still with us.
  if (/OUT FOR PICK ?UP|PICK ?UP (SCHEDULED|GENERATED|PENDING|QUEUED|ERROR|EXCEPTION|RESCHEDULED|REQUESTED|BOOKED)|NOT (YET )?(PICKED|SHIPPED|DISPATCHED)|TO BE |YET TO |PENDING|SCHEDULED|READY TO |AWB ASSIGNED|MANIFEST|BOOKED|LABEL/.test(s))
    return null;
  if (/DELIVERED/.test(s)) return 'delivered';
  if (/PICKED ?UP|PICK ?UP (DONE|COMPLETE)|IN TRANSIT|SHIPPED|DISPATCH|REACHED|ARRIVED/.test(s)) return 'shipped';
  return null;
}

const CANCELLED_SHIPMENT = /CANCEL/i;

export interface CourierUpdate {
  awb?: string | null;
  courier?: Courier | null;
  /** The delivery company, e.g. "Delhivery Surface". */
  courier_name?: string | null;
  tracking_url?: string | null;
  /** The courier's own status text. */
  status?: string | null;
  /** When the courier reported it. */
  at?: string | null;
}

/**
 * Applies what a courier, Shiprocket or Nimbuspost reports for an order: a booking (an AWB but no news of
 * the parcel moving) goes to Packing, a collected parcel ships; it fills in missing tracking details (never
 * overwriting what the team typed), and moves it
 * on for out-for-delivery, delivered, failed delivery and return. Returns what happened.
 */
export function applyCourierUpdate(db: Db, orderId: number, u: CourierUpdate, now = new Date(), source: EventSource = 'courier'): string {
  const o = getOrderRow(db, orderId);
  if (!o) return 'no matching order';
  const status = u.status?.trim().slice(0, 120) || null;
  const meaning = courierStatus(status);
  const awb = u.awb?.trim() || null;
  if (status) {
    db.prepare('UPDATE orders SET carrier_status = ?, carrier_status_at = ? WHERE id = ? AND (carrier_status IS NOT ? OR carrier_status_at IS NULL)').run(
      status,
      u.at ?? iso(now),
      orderId,
      status,
    );
  }
  if (o.stage === 'cancelled' || o.stage === 'delivered') return `order already ${o.stage}`;
  if (status && CANCELLED_SHIPMENT.test(status) && !meaning) return 'shipment cancelled at the courier';
  if (o.history_only) return 'old order, not changed';
  const patch: TrackingPatch = {
    courier: o.courier ? undefined : (u.courier ?? undefined),
    courier_name: o.courier_name ? undefined : u.courier_name?.trim() || undefined,
    awb: o.awb ? undefined : (awb ?? undefined),
    tracking_url: o.tracking_url ? undefined : safeLink(u.tracking_url) || undefined,
  };
  const done: string[] = [];
  if (isUnshipped(o.stage) && (meaning === 'rto' || (!awb && !meaning))) return `not shipped yet: ${status ?? 'no status'}`;
  if (isUnshipped(o.stage) && !meaning) {
    if (Object.values(patch).some(Boolean)) {
      updateTracking(db, orderId, patch, source);
      done.push('tracking');
    }
    if (o.stage === 'new' && o.payment_status !== 'pending' && o.payment_status !== 'unpaid') {
      startPacking(db, orderId, source);
      done.push('packing');
    }
    return done.join(', ') || (status ? `no change: ${status}` : 'no change');
  }
  // Already delivered by the time we hear of it: the delivered message is enough.
  quietShipping = meaning === 'delivered';
  try {
    if (isUnshipped(o.stage)) {
      shipOrder(db, orderId, { ...patch, source });
      done.push('shipped');
    } else if (Object.values(patch).some(Boolean)) {
      updateTracking(db, orderId, patch, source);
      done.push('tracking');
    }
  } finally {
    quietShipping = false;
  }
  if (meaning === 'out_for_delivery') outForDelivery(db, orderId, source);
  if (meaning === 'delivered') deliverOrder(db, orderId, source, iso(), true);
  if (meaning === 'ndr' || meaning === 'rto') {
    if (getOrderRow(db, orderId)!.stage === 'shipped') setException(db, orderId, meaning, status, source);
  }
  if (meaning && meaning !== 'shipped') done.push(meaning);
  return done.join(', ') || (status ? `no change: ${status}` : 'no change');
}

/** The order an AWB, an order reference or (failing those) a mobile number points to. */
export function findShipmentOrder(db: Db, m: { awb?: string | null; ref?: string | null; phone?: string | null }, now = new Date()): number | null {
  const one = (sql: string, ...p: (string | number)[]) => (db.prepare(sql).get(...p) as { id: number } | undefined)?.id ?? null;
  const awb = m.awb?.trim();
  if (awb) {
    const id = one('SELECT id FROM orders WHERE awb = ? ORDER BY id DESC LIMIT 1', awb);
    if (id) return id;
  }
  const ref = m.ref?.trim().replace(/^#/, '');
  if (ref) {
    const id =
      one('SELECT id FROM orders WHERE number = ? ORDER BY id DESC LIMIT 1', ref) ??
      one("SELECT id FROM orders WHERE external_source = 'woocommerce' AND CAST(external_id AS TEXT) = ? LIMIT 1", ref) ??
      // A WhatsApp order copied to the store: Shiprocket knows it by the store's number, not WA-….
      one('SELECT order_id AS id FROM wa_woo_push WHERE woo_number = ? ORDER BY order_id DESC LIMIT 1', ref);
    if (id) return id;
  }
  const phone = normalizeIndianPhone(m.phone ?? null);
  if (phone && awb) {
    // Only when exactly one recent order from this number is still waiting for its AWB.
    const rows = db
      .prepare("SELECT id FROM orders WHERE phone = ? AND awb IS NULL AND history_only = 0 AND stage IN ('new', 'packing', 'shipped') AND placed_at >= ? LIMIT 2")
      .all(phone, iso(new Date(now.getTime() - 21 * 86_400_000))) as { id: number }[];
    if (rows.length === 1) return rows[0].id;
  }
  return null;
}

/** Recent courier webhooks without their contents: field names only, to check formats without customer details. */
export function recentWebhooks(db: Db, limit = 20) {
  const keysOf = (v: unknown): string[] =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.entries(v as Record<string, unknown>).flatMap(([k, x]) => (x && typeof x === 'object' && !Array.isArray(x) ? [k, ...keysOf(x).map((c) => `${k}.${c}`)] : [k]))
      : [];
  return (db.prepare('SELECT received_at, body, order_id, result FROM logistics_webhooks ORDER BY id DESC LIMIT ?').all(limit) as {
    received_at: string;
    body: string;
    order_id: number | null;
    result: string;
  }[]).map((w) => {
    let parsed: { headers?: Record<string, string>; body?: unknown } = {};
    try {
      parsed = JSON.parse(w.body);
    } catch {
      parsed = {};
    }
    const legacy = !parsed || typeof parsed !== 'object' || !('headers' in parsed);
    return {
      received_at: w.received_at,
      matched: w.order_id != null,
      result: w.result,
      header_names: legacy ? [] : Object.keys(parsed.headers ?? {}),
      fields: keysOf(legacy ? parsed : parsed.body).slice(0, 60),
      // Non-personal values, and the shape of references (digits shown as 9).
      safe: (() => {
        const b = (legacy ? parsed : parsed.body) as Record<string, unknown> | null;
        const shape = (v: unknown) => (v == null ? null : String(v).replace(/[0-9]/g, '9').replace(/[a-z]/g, 'a').replace(/[A-Z]/g, 'A').slice(0, 30));
        const h = parsed.headers ?? {};
        return {
          event: h['x-nimbus-event'] ?? null,
          signature: h['x-app-signature-check'] ?? null,
          status: b && typeof b === 'object' ? (b.status ?? null) : null,
          status_code: b && typeof b === 'object' ? (b.status_code ?? null) : null,
          order_number: b && typeof b === 'object' ? shape(b.order_number) : null,
          order_id: b && typeof b === 'object' ? shape(b.order_id) : null,
          awb: b && typeof b === 'object' ? shape(b.awb_number ?? b.awb) : null,
        };
      })(),
    };
  });
}

/** Handles a courier status update (Shiprocket, Nimbuspost or similar JSON). Never throws for bad payloads. */
export function handleLogisticsWebhook(db: Db, raw: unknown, headers: Record<string, string> = {}) {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const awb = pick(data, ['awb', 'awb_code', 'awb_number', 'awbno', 'waybill', 'tracking_number', 'AWB']);
  const ref = pick(data, ['channel_order_id', 'order_number', 'order_id', 'reference', 'order_ref']);
  const status = pick(data, ['current_status', 'shipment_status', 'status', 'current_status_body', 'event']);
  const provider: Courier | null = 'sr_order_id' in data || 'shipment_status_id' in data ? 'shiprocket' : 'awb_number' in data ? 'nimbuspost' : null;

  const orderId = findShipmentOrder(db, { awb, ref, phone: pick(data, ['customer_phone', 'phone']) });
  let result: string;
  try {
    result = orderId
      ? applyCourierUpdate(db, orderId, {
          awb,
          courier: provider,
          courier_name: pick(data, ['courier_name', 'courier']),
          tracking_url: pick(data, ['tracking_url', 'track_url']),
          status,
          at: null,
        })
      : 'no matching order';
  } catch (err) {
    result = `error: ${err instanceof Error ? err.message : String(err)}`;
  }
  db.prepare('INSERT INTO logistics_webhooks (received_at, body, order_id, result) VALUES (?, ?, ?, ?)').run(
    iso(),
    JSON.stringify({ headers, body: raw ?? null }).slice(0, 6000),
    orderId,
    result,
  );
  db.prepare('DELETE FROM logistics_webhooks WHERE id NOT IN (SELECT id FROM logistics_webhooks ORDER BY id DESC LIMIT 300)').run();
  return { matched: !!orderId, result };
}

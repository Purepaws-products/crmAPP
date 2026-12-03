// The order pipeline: New → Shipped → Delivered (or Cancelled), for website and offline orders.
//
//  - New: paid/confirmed orders waiting to ship. Stock is not taken yet, but each New order is
//    matched (oldest first) against stock on record, first-expiry-first-out, so the screen shows
//    which batches it will ship from and whether stock covers it.
//  - Shipped: set from the app, from WooCommerce (shipped status or tracking added) or from a
//    courier webhook. Shipping takes the pouches (combos split into their pouches) and packing
//    supplies out of stock. If stock on record is short the order still ships and is flagged.
//  - Delivered: from WooCommerce, a courier webhook, the app, or automatically 96 hours after
//    shipping unless the order is flagged NDR / RTO.
// Orders imported from before go-live are history only: no stock, no messages.
import crypto from 'node:crypto';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { bundleComponents, consume, getItem, getItemBySku } from './inventory.ts';
import { addActivity } from './repository.ts';
import {
  AUTO_DELIVER_HOURS,
  CHANNEL_LABELS,
  COURIER_LABELS,
  normalizeIndianPhone,
  type Courier,
  type NotificationEvent,
  type OfflineOrderInput,
  type OrderAllocation,
  type OrderBoard,
  type OrderCard,
  type OrderChannel,
  type OrderDetail,
  type OrderException,
  type OrderItem,
  type OrderStage,
  type PaymentStatus,
  type ShipInput,
  type ShipPlan,
  type ShipPlanLine,
} from '../shared/orders.ts';
import type { StockLot } from '../shared/erp.ts';

export type EventSource = 'app' | 'woocommerce' | 'courier' | 'auto' | 'zoho';
const iso = (d = new Date()) => d.toISOString();
const EPS = 1e-9;

export const whatsappEnabled = () => process.env.WHATSAPP_AUTOMATION_ENABLED === 'true';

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

interface OrderRow {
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
  woo_status: string | null;
  total: number;
  currency: string;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  history_only: number;
  stock_status: 'ok' | 'short' | null;
  notes: string | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
  delivered_by: string | null;
  cancelled_at: string | null;
}

export const getOrderRow = (db: Db, id: number) =>
  (db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined) ?? null;

const itemsOf = (db: Db, orderId: number) =>
  db.prepare('SELECT id, item_id, sku, name, quantity, unit_price, line_total FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as unknown as OrderItem[];

/** Order lines as single stocked products: combos become their pouches. Unknown SKUs are listed separately. */
function stockNeeds(db: Db, items: OrderItem[]) {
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
 * Soft reservation: walk New orders oldest first, allocating stock on record first-expiry-first-out,
 * so each order knows the batches it would ship from and whether it is covered.
 */
function reserveForNewOrders(db: Db, orders: OrderCard[]) {
  const remaining = new Map<number, { lot_code: string; left: number }[]>();
  const lotsFor = (itemId: number) => {
    if (!remaining.has(itemId)) remaining.set(itemId, openLots(db, itemId).map((l) => ({ lot_code: l.lot_code, left: l.quantity_remaining })));
    return remaining.get(itemId)!;
  };
  for (const o of [...orders].filter((x) => x.stage === 'new' && !x.history_only).sort((a, b) => a.placed_at.localeCompare(b.placed_at))) {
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

function toCard(db: Db, r: OrderRow): OrderCard {
  const items = itemsOf(db, r.id);
  const shippedCodes =
    r.stage === 'new'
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
    woo_status: r.woo_status,
    total: r.total,
    currency: r.currency,
    courier: r.courier,
    courier_name: r.courier_name,
    awb: r.awb,
    tracking_url: r.tracking_url,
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
  };
}

export function listOrders(db: Db, opts: { channel?: OrderChannel; search?: string; deliveredDays?: number; now?: Date } = {}): OrderBoard {
  const now = opts.now ?? new Date();
  const where = ["(stage IN ('new', 'shipped') OR (stage = 'delivered' AND delivered_at >= ?))"];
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
  if (r.stage === 'new') {
    // Reserve against all New orders so the plan matches the board.
    const all = (db.prepare("SELECT * FROM orders WHERE stage = 'new' AND history_only = 0").all() as unknown as OrderRow[]).map((x) =>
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

const firstName = (name: string) => name.trim().split(/\s+/)[0] || 'there';

/** WhatsApp Cloud API template payload, ready for when sending is switched on. */
export function notificationPayload(o: OrderRow, items: OrderItem[], event: NotificationEvent) {
  const summary = items.map((i) => `${i.quantity}× ${i.name}`).join(', ');
  const courier = o.courier === 'other' ? o.courier_name : o.courier ? COURIER_LABELS[o.courier] : null;
  const params: Record<NotificationEvent, string[]> = {
    order_confirmed: [firstName(o.customer_name), o.number, summary, `₹${o.total.toFixed(0)}`],
    order_shipped: [firstName(o.customer_name), o.number, courier ?? 'our courier', o.awb ?? '-', o.tracking_url ?? '-'],
    out_for_delivery: [firstName(o.customer_name), o.number],
    order_delivered: [firstName(o.customer_name), o.number],
    ndr_alert: [firstName(o.customer_name), o.number, courier ?? 'the courier'],
  };
  return {
    messaging_product: 'whatsapp',
    to: o.phone ? o.phone.replace('+', '') : null,
    type: 'template',
    template: {
      name: `kj_${event}`,
      language: { code: 'en' },
      components: [{ type: 'body', parameters: params[event].map((text) => ({ type: 'text', text })) }],
    },
  };
}

/** Records a WhatsApp message for an order event, once per order and event. */
export function queueNotification(db: Db, orderId: number, event: NotificationEvent) {
  const o = getOrderRow(db, orderId);
  if (!o || o.history_only) return;
  const key = `${orderId}:${event}`;
  if (db.prepare('SELECT 1 FROM notifications WHERE idem_key = ?').get(key)) return;
  const payload = notificationPayload(o, itemsOf(db, orderId), event);
  const status = !o.phone ? 'skipped' : whatsappEnabled() ? 'queued' : 'logged';
  db.prepare(
    'INSERT INTO notifications (order_id, event, phone, payload, idem_key, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(orderId, event, o.phone, JSON.stringify(payload), key, status, o.phone ? null : 'No valid +91 mobile number', iso());
}

function queueWoo(db: Db, o: OrderRow, action: 'shipped' | 'completed' | 'processing' | 'cancelled', note: string | null = null) {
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
}

export function shipOrder(db: Db, id: number, opts: ShipOptions) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage !== 'new') throw new HttpError(409, `This order is already ${o.stage}`);
  if (opts.source === 'app' && o.payment_status === 'pending')
    throw new HttpError(409, 'Payment is still pending. Confirm the payment before shipping.');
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
      opts.tracking_url?.trim() || null,
      o.history_only ? null : short ? 'short' : 'ok',
      iso(),
      id,
    );
    const after = getOrderRow(db, id)!;
    const via = after.courier === 'other' ? after.courier_name : after.courier ? COURIER_LABELS[after.courier] : null;
    logEvent(db, id, 'shipped', [via, after.awb && `AWB ${after.awb}`, ...notes].filter(Boolean).join(' · ') || null, opts.source, at);
    queueNotification(db, id, 'order_shipped');
    if (opts.source !== 'woocommerce') queueWoo(db, after, 'shipped', [via, after.awb && `AWB ${after.awb}`, after.tracking_url].filter(Boolean).join(' · ') || null);
  });
  return getOrder(db, id)!;
}

export function deliverOrder(db: Db, id: number, source: EventSource, at = iso()) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'delivered') return getOrder(db, id)!;
  if (o.stage !== 'shipped') throw new HttpError(409, o.stage === 'new' ? 'Ship the order first' : 'This order was cancelled');
  transaction(db, () => {
    db.prepare("UPDATE orders SET stage = 'delivered', delivered_at = ?, delivered_by = ?, exception = NULL, updated_at = ? WHERE id = ?").run(
      at,
      source,
      iso(),
      id,
    );
    logEvent(db, id, 'delivered', source === 'auto' ? `No update ${AUTO_DELIVER_HOURS} hours after shipping` : null, source, at);
    queueNotification(db, id, 'order_delivered');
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
    if (exception === 'ndr') queueNotification(db, id, 'ndr_alert');
  });
  return getOrder(db, id)!;
}

export function outForDelivery(db: Db, id: number, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o || o.stage !== 'shipped') return;
  if (db.prepare("SELECT 1 FROM order_events WHERE order_id = ? AND kind = 'out_for_delivery'").get(id)) return;
  logEvent(db, id, 'out_for_delivery', null, source);
  queueNotification(db, id, 'out_for_delivery');
  touch(db, id);
}

export function confirmPayment(db: Db, id: number, source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.payment_status !== 'pending') return getOrder(db, id)!;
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
  db.prepare(
    `UPDATE orders SET courier = COALESCE(?, courier), courier_name = COALESCE(?, courier_name), awb = COALESCE(?, awb),
       tracking_url = COALESCE(?, tracking_url), updated_at = ? WHERE id = ?`,
  ).run(t.courier ?? null, t.courier_name?.trim() || null, t.awb?.trim() || null, t.tracking_url?.trim() || null, iso(), id);
  logEvent(db, id, 'tracking', [t.awb && `AWB ${t.awb}`, t.tracking_url].filter(Boolean).join(' · ') || null, source);
  return getOrder(db, id)!;
}

/** Shipped orders with no exception count as delivered 96 hours after shipping. */
export function autoDeliver(db: Db, now = new Date()) {
  const cutoff = iso(new Date(now.getTime() - AUTO_DELIVER_HOURS * 3_600_000));
  const due = db
    .prepare("SELECT id, shipped_at FROM orders WHERE stage = 'shipped' AND exception IS NULL AND auto_deliver_off = 0 AND shipped_at <= ?")
    .all(cutoff) as { id: number; shipped_at: string }[];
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
 *  - Shipped → Delivered marks it delivered. New → Shipped / Delivered needs the ship form (courier, stock), so it is refused here.
 *  - Back to New returns the stock taken at shipping to its lots and clears the courier details.
 *  - Delivered → Shipped turns off automatic delivery for the order, or it would be re-delivered at once.
 */
export function moveOrder(db: Db, id: number, target: 'new' | 'shipped' | 'delivered', source: EventSource) {
  const o = getOrderRow(db, id);
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.stage === 'cancelled') throw new HttpError(409, 'This order was cancelled');
  if (o.stage === target) return getOrder(db, id)!;
  if (o.stage === 'new') throw new HttpError(409, 'Ship the order first: choose the courier in the ship form.');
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
    if (target === 'new') {
      const lines = o.history_only ? 0 : returnOrderStock(db, o);
      db.prepare(
        `UPDATE orders SET stage = 'new', shipped_at = NULL, delivered_at = NULL, delivered_by = NULL, courier = NULL, courier_name = NULL,
           awb = NULL, tracking_url = NULL, stock_status = NULL, exception = NULL, auto_deliver_off = 0, updated_at = ? WHERE id = ?`,
      ).run(iso(), id);
      logEvent(db, id, 'moved_back', lines ? 'Back to New. Stock taken at shipping was returned to its lots.' : 'Back to New.', source);
      queueWoo(db, o, 'processing');
    }
  });
  return getOrder(db, id)!;
}

// ---------- offline orders ----------

const PREFIX: Record<Exclude<OrderChannel, 'website'>, string> = { whatsapp: 'WA', offline_retail: 'B2B', direct: 'DIR' };

function nextNumber(db: Db, channel: Exclude<OrderChannel, 'website'>) {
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
         address_1, address_2, city, state, postcode, stage, payment_status, payment_method, woo_status, total, currency,
         courier, courier_name, awb, tracking_url, history_only, notes, placed_at, shipped_at, delivered_at, delivered_by,
         cancelled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      o.channel, o.external_source ?? null, o.external_id ?? null, o.external_ref ?? null, o.external_modified ?? null, o.number, o.lead_id, o.customer_name,
      normalizeIndianPhone(o.phone_raw), o.phone_raw, o.email, o.address_1, o.address_2, o.city, o.state, o.postcode,
      o.stage, o.payment_status, o.payment_method, o.woo_status ?? null, o.total, o.currency,
      o.courier ?? null, o.courier_name ?? null, o.awb ?? null, o.tracking_url ?? null, o.history_only ? 1 : 0, o.notes,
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
  if (/DELIVERED/.test(s)) return 'delivered';
  if (/PICK(ED)? ?UP|IN TRANSIT|SHIPPED|MANIFEST|DISPATCH|REACHED|ARRIVED/.test(s)) return 'shipped';
  return null;
}

/** Handles a courier status update (Shiprocket, Nimbuspost or similar JSON). Never throws for bad payloads. */
export function handleLogisticsWebhook(db: Db, raw: unknown) {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const data = (body.data && typeof body.data === 'object' ? body.data : body) as Record<string, unknown>;
  const awb = pick(data, ['awb', 'awb_code', 'awb_number', 'awbno', 'waybill', 'tracking_number', 'AWB']);
  const ref = pick(data, ['order_id', 'channel_order_id', 'order_number', 'reference', 'order_ref']);
  const statusText = pick(data, ['current_status', 'shipment_status', 'status', 'current_status_body', 'event']);
  const meaning = courierStatus(statusText);
  const trackingUrl = pick(data, ['tracking_url', 'track_url']);

  let order: OrderRow | null = null;
  if (awb) order = (db.prepare('SELECT * FROM orders WHERE awb = ? ORDER BY id DESC LIMIT 1').get(awb) as OrderRow | undefined) ?? null;
  if (!order && ref) {
    const clean = ref.replace(/^#/, '');
    order = (db.prepare('SELECT * FROM orders WHERE number = ? ORDER BY id DESC LIMIT 1').get(clean) as OrderRow | undefined) ?? null;
  }
  let result = 'ignored';
  try {
    if (!order) result = 'no matching order';
    else if (!meaning) result = `status not used: ${statusText ?? 'none'}`;
    else if (order.stage === 'cancelled' || order.stage === 'delivered') result = `order already ${order.stage}`;
    else {
      if (order.stage === 'new' && meaning !== 'rto') {
        shipOrder(db, order.id, { source: 'courier', courier: order.courier ?? undefined, awb: awb ?? undefined, tracking_url: trackingUrl ?? undefined });
      } else if (awb && !order.awb) updateTracking(db, order.id, { awb, tracking_url: trackingUrl ?? undefined }, 'courier');
      if (meaning === 'out_for_delivery') outForDelivery(db, order.id, 'courier');
      if (meaning === 'delivered') deliverOrder(db, order.id, 'courier');
      if (meaning === 'ndr' || meaning === 'rto') {
        if (getOrderRow(db, order.id)!.stage === 'shipped') setException(db, order.id, meaning, statusText, 'courier');
      }
      result = meaning;
    }
  } catch (err) {
    result = `error: ${err instanceof Error ? err.message : String(err)}`;
  }
  db.prepare('INSERT INTO logistics_webhooks (received_at, body, order_id, result) VALUES (?, ?, ?, ?)').run(
    iso(),
    JSON.stringify(raw ?? null).slice(0, 4000),
    order?.id ?? null,
    result,
  );
  db.prepare('DELETE FROM logistics_webhooks WHERE id NOT IN (SELECT id FROM logistics_webhooks ORDER BY id DESC LIMIT 300)').run();
  return { matched: !!order, result };
}

// WhatsApp orders, copied to the WooCommerce store once paid.
//
// The website is where orders are packed and shipped from (the shipping plugins read its orders),
// so a paid WhatsApp order is created there too. The CRM order is then linked to the store order
// (external_source = woocommerce), and from then on it is synced like any website order: status,
// AWB and tracking come back from the store, and changes made in the app are written to it.
//
// Each store order carries the CRM number in its meta (_kj_crm_order). If a create timed out after
// reaching the store, the next import finds that meta and links the order instead of adding a copy.

import { getSetting, setSetting, type Db } from './db.ts';
import { getOrderRow, logEvent } from './orders.ts';
import { fetchAll, type Fetcher } from './woocommerce.ts';
import { importWooOrders, type WooOrderFull, type WooWriter } from './order-sync.ts';
import { stateCode } from './wa-shop.ts';

const MAX_ATTEMPTS = 8;
const iso = (d = new Date()) => d.toISOString();

/** Runs the push soon (set by the order job; a no-op in tests). */
let hook: () => void = () => undefined;
export const setStorePushHook = (fn: () => void) => (hook = fn);
export const pushToStoreSoon = () => hook();

/** Only orders placed after the feature started are copied: older WhatsApp orders were handled by hand. */
function since(db: Db, now: Date) {
  let s = getSetting(db, 'wa_woo_push_since');
  if (!s) {
    s = iso(new Date(now.getTime() - 3 * 86_400_000));
    setSetting(db, 'wa_woo_push_since', s);
  }
  return s;
}

export const storePushOn = (db: Db) => getSetting(db, 'wa_woo_push') !== '0';

interface PushRow {
  id: number;
  attempts: number | null;
  uncertain: number | null;
  last_try: string | null;
}

/** Paid WhatsApp orders not yet in the store. */
function due(db: Db, now: Date) {
  return db
    .prepare(
      `SELECT o.id, p.attempts, p.uncertain, p.last_try FROM orders o LEFT JOIN wa_woo_push p ON p.order_id = o.id
       WHERE o.channel = 'whatsapp' AND o.external_id IS NULL AND o.history_only = 0 AND o.payment_status = 'paid'
         AND o.stage IN ('new', 'packing') AND o.placed_at >= ? AND COALESCE(p.attempts, 0) < ?
       ORDER BY o.id LIMIT 20`,
    )
    .all(since(db, now), MAX_ATTEMPTS) as unknown as PushRow[];
}

const digits10 = (p: string | null) => (p ?? '').replace(/\D/g, '').slice(-10);

/** The store order for a CRM order. Prices are given, so the store doesn't reprice it. */
export function storeOrderBody(db: Db, orderId: number, withProductIds = true) {
  const o = getOrderRow(db, orderId)!;
  const items = db.prepare('SELECT sku, name, quantity, unit_price, line_total FROM order_items WHERE order_id = ? ORDER BY id').all(orderId) as {
    sku: string;
    name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }[];
  const cart = db.prepare('SELECT shipping FROM wa_carts WHERE order_id = ? ORDER BY id DESC LIMIT 1').get(orderId) as { shipping: number | null } | undefined;
  // Woo product ids by SKU, from the store's product list (kept by the WhatsApp shop).
  const bySku = new Map(Object.entries(JSON.parse(getSetting(db, 'wa_woo_ids') || '{}') as Record<string, string>).map(([id, sku]) => [sku, Number(id)]));
  const [first, ...rest] = o.customer_name.trim().split(/\s+/);
  const address = {
    first_name: first ?? '',
    last_name: rest.join(' '),
    address_1: o.address_1 ?? '',
    address_2: o.address_2 ?? '',
    city: o.city ?? '',
    // The store wants the state code (KL); orders typed in the app may have the name.
    state: stateCode(o.state) ?? o.state ?? '',
    postcode: o.postcode ?? '',
    country: 'IN',
    phone: digits10(o.phone),
  };
  const shipping = Number(cart?.shipping ?? 0);
  const txn = /Razorpay\s+(\S+)/.exec(o.payment_ref ?? '')?.[1] ?? '';
  return {
    status: 'processing',
    set_paid: true,
    currency: o.currency || 'INR',
    payment_method: 'whatsapp_pay',
    payment_method_title: o.payment_method || 'WhatsApp Pay',
    ...(txn ? { transaction_id: txn } : {}),
    billing: { ...address, ...(o.email ? { email: o.email } : {}) },
    shipping: address,
    line_items: items.map((i) => ({
      ...(withProductIds && bySku.get(i.sku) ? { product_id: bySku.get(i.sku) } : { name: `${i.name} (${i.sku})` }),
      quantity: i.quantity,
      subtotal: i.line_total.toFixed(2),
      total: i.line_total.toFixed(2),
    })),
    shipping_lines: [{ method_id: 'flat_rate', method_title: shipping ? 'Delivery' : 'Free delivery', total: shipping.toFixed(2) }],
    customer_note: `WhatsApp order ${o.number}`,
    meta_data: [
      { key: '_kj_crm_order', value: o.number },
      { key: '_kj_channel', value: 'whatsapp' },
    ],
  };
}

/** Links a CRM order to the store order created for it. */
export function linkStoreOrder(db: Db, orderId: number, wooId: number, wooNumber: string | null, status = 'processing', now = new Date()) {
  db.prepare("UPDATE orders SET external_source = 'woocommerce', external_id = ?, woo_status = ?, updated_at = ? WHERE id = ? AND external_id IS NULL").run(
    wooId,
    status,
    iso(now),
    orderId,
  );
  db.prepare(
    `INSERT INTO wa_woo_push (order_id, woo_id, woo_number, done_at, uncertain) VALUES (?, ?, ?, ?, 0)
     ON CONFLICT(order_id) DO UPDATE SET woo_id = excluded.woo_id, woo_number = excluded.woo_number, done_at = excluded.done_at, uncertain = 0, last_error = NULL`,
  ).run(orderId, wooId, wooNumber ?? String(wooId), iso(now));
  logEvent(db, orderId, 'store_created', `Added to the website as order #${wooNumber ?? wooId}`, 'auto');
}

function failed(db: Db, orderId: number, error: string, uncertain: boolean, now: Date) {
  db.prepare(
    `INSERT INTO wa_woo_push (order_id, attempts, uncertain, last_error, last_try) VALUES (?, 1, ?, ?, ?)
     ON CONFLICT(order_id) DO UPDATE SET attempts = attempts + 1, uncertain = excluded.uncertain, last_error = excluded.last_error, last_try = excluded.last_try`,
  ).run(orderId, uncertain ? 1 : 0, error.slice(0, 300), iso(now));
}

/** Creates paid WhatsApp orders in the store. Returns how many were added. */
export async function pushWhatsAppOrders(db: Db, write: WooWriter, fetcher: Fetcher | null, now = new Date()) {
  if (!storePushOn(db)) return 0;
  let pushed = 0;
  for (const row of due(db, now)) {
    // Exponential wait between tries: 2, 4, 8 … minutes.
    if (row.attempts && row.last_try && now.getTime() - new Date(row.last_try).getTime() < 2 ** row.attempts * 60_000) continue;
    // A try that may have reached the store: read recent store orders first, which links it if it did.
    if (row.uncertain && fetcher && row.last_try) {
      try {
        const from = new Date(new Date(row.last_try).getTime() - 10 * 60_000).toISOString().slice(0, 19);
        importWooOrders(db, await fetchAll<WooOrderFull>(fetcher, `orders?status=any&after=${encodeURIComponent(from)}&dates_are_gmt=true`), now);
      } catch (err) {
        failed(db, row.id, `Couldn't check the store first: ${err instanceof Error ? err.message : String(err)}`, true, now);
        continue;
      }
      if (getOrderRow(db, row.id)?.external_id != null) continue;
    }
    try {
      // Every other try goes without product ids (a product deleted in the store is the usual cause of a 400).
      let r = await write('POST', 'orders', storeOrderBody(db, row.id, !((row.attempts ?? 0) % 2)));
      if (r.status === 401 || r.status === 403) {
        setSetting(db, 'woo_write_access', JSON.stringify({ state: 'denied', at: iso(now) }));
        failed(db, row.id, 'The WooCommerce key is read-only: create a Read/Write key in WooCommerce → Settings → Advanced → REST API', false, now);
        return pushed;
      }
      if (r.status === 400 && (row.attempts ?? 0) === 0) r = await write('POST', 'orders', storeOrderBody(db, row.id, false));
      const body = r.body as { id?: number; number?: string; message?: string } | null;
      if (r.status >= 300 || !body?.id) {
        failed(db, row.id, `Store answered HTTP ${r.status}${body?.message ? `: ${body.message}` : ''}`, r.status >= 500, now);
        continue;
      }
      setSetting(db, 'woo_write_access', JSON.stringify({ state: 'ok', at: iso(now) }));
      linkStoreOrder(db, row.id, body.id, body.number ?? null, 'processing', now);
      pushed++;
    } catch (err) {
      // A timeout or dropped connection: the order may exist in the store already.
      failed(db, row.id, err instanceof Error ? err.message : String(err), true, now);
    }
  }
  return pushed;
}

/** For the shop screen: WhatsApp orders waiting to reach the store, and the last problem. */
export function storePushStatus(db: Db, now = new Date()) {
  const rows = due(db, now);
  const err = db
    .prepare(
      `SELECT p.last_error FROM wa_woo_push p JOIN orders o ON o.id = p.order_id
       WHERE p.done_at IS NULL AND p.last_error IS NOT NULL AND o.external_id IS NULL ORDER BY p.last_try DESC LIMIT 1`,
    )
    .get() as { last_error: string } | undefined;
  const stuck = (db.prepare(`SELECT COUNT(*) AS n FROM wa_woo_push p JOIN orders o ON o.id = p.order_id WHERE p.done_at IS NULL AND o.external_id IS NULL AND p.attempts >= ?`).get(MAX_ATTEMPTS) as { n: number }).n;
  return { on: storePushOn(db), waiting: rows.length, stuck, error: err?.last_error ?? null };
}

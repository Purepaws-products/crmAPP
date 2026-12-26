// Ordering inside the WhatsApp chat, without the Meta catalog or WhatsApp Payments.
//
// The menu bot walks the customer through it: pick a product from a list, a quantity, add more or
// check out, confirm the delivery address (the last one is offered), see the total with delivery,
// confirm. The order is then made in the app (waiting for payment) and on the website as a pending
// order, and the customer gets the website's own "pay for this order" link: Razorpay or UPI, the
// same as the website checkout. The store sync sees the payment and confirms the order. No COD.
//
// Switched on in WhatsApp → Settings ("Order in the chat"). Needs the website connected with a
// Read/Write key, and the products' website ids (read daily by the WhatsApp shop job).

import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { addActivity } from './repository.ts';
import { findLeadId, getOrderRow, insertOrder, logEvent, nextNumber } from './orders.ts';
import { enqueue, rupees } from './whatsapp.ts';
import { deliveryCharge, IN_STATES, shippingRules, stateCode } from './wa-shop.ts';
import { linkStoreOrder, storeOrderBody } from './wa-woo.ts';
import { pincodePlace } from './pincodes.ts';
import type { WooWriter } from './order-sync.ts';

const iso = (d = new Date()) => d.toISOString();
const HOUR = 3_600_000;
export const MAX_QTY = 20;

export const chatOrderOn = (db: Db) => getSetting(db, 'chat_order_on') === '1';
export const setChatOrderOn = (db: Db, on: boolean) => setSetting(db, 'chat_order_on', on ? '1' : '0');

export interface Orderable {
  item_id: number;
  sku: string;
  name: string;
  price: number;
  grams: number | null;
}

/** Products that can be ordered in the chat: on sale in the app and on the website. */
export function orderableProducts(db: Db): Orderable[] {
  const onSite = new Set(Object.values(JSON.parse(getSetting(db, 'wa_woo_ids') || '{}') as Record<string, string>));
  const rows = db
    .prepare("SELECT id, sku, name, sale_price, pack_grams FROM items WHERE stage = 'finished' AND active = 1 AND sale_price > 0 AND sku IS NOT NULL ORDER BY name")
    .all() as { id: number; sku: string; name: string; sale_price: number; pack_grams: number | null }[];
  return rows.filter((r) => onSite.has(r.sku)).map((r) => ({ item_id: r.id, sku: r.sku, name: r.name, price: r.sale_price, grams: r.pack_grams }));
}

/** Why chat ordering can't run yet, or null when it can. */
export function chatOrderProblem(db: Db): string | null {
  if (!process.env.WOO_URL?.trim()) return 'Connect the website first.';
  const access = JSON.parse(getSetting(db, 'woo_write_access') || '{}') as { state?: string };
  if (access.state === 'denied') return 'The website key is read-only. Make a Read/Write key in WooCommerce → Settings → Advanced → REST API.';
  if (!orderableProducts(db).length) return "No products matched with the website yet. They're read once a day; check back tomorrow.";
  if (!shippingRules(db).zones.length) return "The website's delivery charges haven't been read yet.";
  return null;
}

export const chatOrderReady = (db: Db) => chatOrderOn(db) && !chatOrderProblem(db);

// ---------- the state from a pincode ----------

/** The postal circle's state for a PIN code (first digits). Shown to the customer to confirm. */
export function pinState(pin: string): string | null {
  if (!/^[1-9]\d{5}$/.test(pin)) return null;
  const p3 = Number(pin.slice(0, 3));
  const p2 = Number(pin.slice(0, 2));
  const exact: [number, number, string][] = [
    [403, 403, 'GA'], [605, 605, 'PY'], [607, 607, 'PY'], [609, 609, 'PY'], [682, 682, 'KL'], [737, 737, 'SK'], [744, 744, 'AN'],
    [790, 792, 'AR'], [793, 794, 'ML'], [795, 795, 'MN'], [796, 796, 'MZ'], [797, 798, 'NL'], [799, 799, 'TR'], [160, 160, 'CH'],
    [194, 194, 'LA'], [396, 396, 'DH'], [490, 497, 'CT'], [244, 249, 'UK'], [262, 263, 'UK'], [814, 835, 'JH'],
  ];
  for (const [a, b, s] of exact) if (p3 >= a && p3 <= b) return s;
  const two: [number, number, string][] = [
    [11, 11, 'DL'], [12, 13, 'HR'], [14, 16, 'PB'], [17, 17, 'HP'], [18, 19, 'JK'], [20, 28, 'UP'], [30, 34, 'RJ'], [36, 39, 'GJ'],
    [40, 44, 'MH'], [45, 48, 'MP'], [49, 49, 'CT'], [50, 50, 'TS'], [51, 53, 'AP'], [56, 59, 'KA'], [60, 66, 'TN'], [67, 69, 'KL'],
    [70, 74, 'WB'], [75, 77, 'OD'], [78, 78, 'AS'], [79, 79, 'AS'], [80, 85, 'BR'],
  ];
  for (const [a, b, s] of two) if (p2 >= a && p2 <= b) return s;
  return null;
}

export interface ChatAddress {
  name: string;
  line: string;
  city: string | null;
  state: string;
  pin: string;
}

/** Reads "name, house, street, area, city, PIN" typed in one message. Needs a 6-digit PIN. */
export function parseAddress(text: string, fallbackName: string | null): ChatAddress | null {
  const pin = /\b([1-9]\d{2})\s?(\d{3})\b/.exec(text);
  if (!pin) return null;
  const code = pin[1] + pin[2];
  const typedState = Object.entries(IN_STATES).find(([, n]) => new RegExp(`\\b${n}\\b`, 'i').test(text))?.[0] ?? null;
  const state = typedState ?? pinState(code);
  if (!state) return null;
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  // A first line with no digits and a few words is the name, when there are other lines.
  const nameLine = lines.length > 1 && !/\d/.test(lines[0]) && lines[0].length <= 40 && lines[0].split(/\s+/).length <= 4 ? lines[0] : null;
  const rest = (nameLine ? lines.slice(1) : lines).join(', ').replace(pin[0], '').replace(/\s*,\s*,+/g, ',').replace(/[,\s-]+$/, '').trim();
  if (rest.length < 8) return null;
  const name = (nameLine ?? fallbackName ?? '').trim();
  if (!name) return null;
  return { name, line: rest.slice(0, 200), city: pincodePlace(code)?.district ?? null, state, pin: code };
}

/** The address of this phone's last order, to offer again. */
export function lastAddress(db: Db, phone: string | null): ChatAddress | null {
  if (!phone) return null;
  const o = db
    .prepare("SELECT customer_name, address_1, address_2, city, state, postcode FROM orders WHERE phone = ? AND address_1 IS NOT NULL AND postcode IS NOT NULL ORDER BY placed_at DESC LIMIT 1")
    .get(phone) as { customer_name: string; address_1: string; address_2: string | null; city: string | null; state: string | null; postcode: string } | undefined;
  const state = o && (stateCode(o.state) ?? pinState(o.postcode));
  if (!o || !state) return null;
  return { name: o.customer_name, line: [o.address_1, o.address_2].filter(Boolean).join(', '), city: o.city, state, pin: o.postcode };
}

export const addressText = (a: ChatAddress) => `${a.name}\n${a.line}${a.city && !a.line.toLowerCase().includes(a.city.toLowerCase()) ? `, ${a.city}` : ''}\n${IN_STATES[a.state] ?? a.state} ${a.pin}`;

// ---------- the cart ----------

export interface ChatLine {
  sku: string;
  qty: number;
}

export function priceCart(db: Db, lines: ChatLine[], state: string | null) {
  const products = new Map(orderableProducts(db).map((p) => [p.sku, p]));
  const priced = lines.map((l) => ({ ...l, p: products.get(l.sku) })).filter((l) => l.p) as (ChatLine & { p: Orderable })[];
  const subtotal = priced.reduce((s, l) => s + l.p.price * l.qty, 0);
  const shipping = state ? deliveryCharge(shippingRules(db).zones, state, subtotal) : null;
  return { priced, subtotal, shipping, total: subtotal + (shipping ?? 0) };
}

export function cartText(db: Db, lines: ChatLine[], state: string | null = null) {
  const c = priceCart(db, lines, state);
  const rows = c.priced.map((l) => `• ${l.qty} × ${l.p.name}: ${rupees(l.p.price * l.qty)}`);
  const tail = state
    ? [`Items: ${rupees(c.subtotal)}`, `Delivery: ${c.shipping == null ? 'not available here' : c.shipping ? rupees(c.shipping) : 'Free'}`, `*Total: ${rupees(c.total)}*`]
    : [`*Items: ${rupees(c.subtotal)}*`];
  return [...rows, '', ...tail].join('\n');
}

/** Makes the order in the app, waiting for payment; the pay link follows from the order job. */
export function placeChatOrder(db: Db, phone: string, lines: ChatLine[], a: ChatAddress, now = new Date()) {
  const c = priceCart(db, lines, a.state);
  if (!c.priced.length) throw new Error('The cart is empty');
  if (c.shipping == null) throw new Error("The website doesn't deliver to that state");
  const id = transaction(db, () => {
    const leadId = findLeadId(db, null, phone);
    const orderId = insertOrder(db, {
      channel: 'whatsapp',
      number: nextNumber(db, 'whatsapp'),
      lead_id: leadId,
      customer_name: a.name,
      phone_raw: phone,
      email: null,
      address_1: a.line,
      address_2: null,
      city: a.city,
      state: a.state,
      postcode: a.pin,
      stage: 'new',
      payment_status: 'pending',
      payment_method: 'Website pay link',
      total: c.total,
      currency: 'INR',
      history_only: false,
      notes: 'Ordered in the WhatsApp chat',
      placed_at: iso(now),
      items: c.priced.map((l) => ({ item_id: l.p.item_id, sku: l.sku, name: l.p.name, quantity: l.qty, unit_price: l.p.price, line_total: l.p.price * l.qty })),
    });
    db.prepare("INSERT INTO chat_pay_links (order_id, phone, shipping, status, attempts, created_at) VALUES (?, ?, ?, 'pending', 0, ?)").run(orderId, phone, c.shipping, iso(now));
    logEvent(db, orderId, 'placed', 'Ordered in the WhatsApp chat; the pay link goes out next', 'auto');
    if (leadId) addActivity(db, leadId, 'order', `Order #${getOrderRow(db, orderId)!.number}: ${rupees(c.total)} (WhatsApp chat)`);
    return orderId;
  });
  return getOrderRow(db, id)!;
}

// ---------- the pay link, from the order job ----------

const send = (db: Db, phone: string, idem: string, payload: Record<string, unknown>, orderId: number) =>
  enqueue(db, { event: 'chat_order', phone, idem, automation: null, payload, order_id: orderId });

const linkMessage = (phone: string, text: string, url: string) => ({
  messaging_product: 'whatsapp',
  recipient_type: 'individual',
  to: phone.replace('+', ''),
  type: 'interactive',
  interactive: { type: 'cta_url', body: { text }, action: { name: 'cta_url', parameters: { display_text: 'Pay now', url } } },
});
const textMessage = (phone: string, body: string) => ({ messaging_product: 'whatsapp', recipient_type: 'individual', to: phone.replace('+', ''), type: 'text', text: { body, preview_url: false } });

/**
 * Creates the pending website order for each new chat order and sends its pay link; reminds once
 * after 3 hours. Called by the order job (and soon after an order is placed).
 */
export async function sendPayLinks(db: Db, write: WooWriter, storeUrl: string, now = new Date()) {
  const rows = db.prepare("SELECT order_id, phone, shipping, attempts FROM chat_pay_links WHERE status = 'pending' ORDER BY order_id LIMIT 10").all() as {
    order_id: number;
    phone: string;
    shipping: number;
    attempts: number;
  }[];
  let sent = 0;
  for (const r of rows) {
    const o = getOrderRow(db, r.order_id);
    if (!o || o.stage !== 'new' || o.payment_status !== 'pending') {
      db.prepare("UPDATE chat_pay_links SET status = 'closed' WHERE order_id = ?").run(r.order_id);
      continue;
    }
    try {
      const body = { ...storeOrderBody(db, r.order_id, r.attempts % 2 === 0), status: 'pending', set_paid: false, payment_method: '', payment_method_title: '' } as Record<string, unknown>;
      body.shipping_lines = [{ method_id: 'flat_rate', method_title: r.shipping ? 'Delivery' : 'Free delivery', total: Number(r.shipping).toFixed(2) }];
      body.customer_note = `WhatsApp chat order ${o.number}`;
      const res = await write('POST', 'orders', body);
      const b = res.body as { id?: number; number?: string; order_key?: string; message?: string } | null;
      if (res.status >= 300 || !b?.id || !b.order_key) throw new Error(`Store answered HTTP ${res.status}${b?.message ? `: ${b.message}` : ''}`);
      const url = `${storeUrl.replace(/\/+$/, '')}/checkout/order-pay/${b.id}/?pay_for_order=true&key=${encodeURIComponent(b.order_key)}`;
      linkStoreOrder(db, r.order_id, b.id, b.number ?? null, 'pending', now);
      db.prepare("UPDATE chat_pay_links SET status = 'sent', url = ?, sent_at = ?, error = NULL WHERE order_id = ?").run(url, iso(now), r.order_id);
      send(db, r.phone, `paylink:${r.order_id}`, linkMessage(r.phone, `Your order ${o.number} is ready: ${rupees(o.total)}.\n\nTap Pay now to pay securely by UPI or card on our website. We pack it as soon as the payment is in.`, url), r.order_id);
      logEvent(db, r.order_id, 'pay_link', 'Pay link sent in WhatsApp', 'auto');
      sent++;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const attempts = r.attempts + 1;
      const giveUp = attempts >= 3;
      db.prepare('UPDATE chat_pay_links SET attempts = ?, error = ?, status = ? WHERE order_id = ?').run(attempts, msg.slice(0, 300), giveUp ? 'failed' : 'pending', r.order_id);
      if (giveUp) {
        console.error(`WhatsApp chat order ${o.number}: the pay link couldn't be made: ${msg}`);
        logEvent(db, r.order_id, 'pay_link_failed', `The pay link couldn't be made: ${msg}. Send one by hand.`, 'auto');
        send(db, r.phone, `paylink-fail:${r.order_id}`, textMessage(r.phone, `Thanks! Your order ${o.number} is placed. Our team will send you the payment link here shortly.`), r.order_id);
      }
    }
  }
  // One reminder, 3 hours after the link, while the chat window is still open.
  const due = db
    .prepare("SELECT order_id, phone, url FROM chat_pay_links WHERE status = 'sent' AND reminded_at IS NULL AND sent_at <= ? AND sent_at >= ?")
    .all(iso(new Date(now.getTime() - 3 * HOUR)), iso(new Date(now.getTime() - 20 * HOUR))) as { order_id: number; phone: string; url: string }[];
  for (const d of due) {
    const o = getOrderRow(db, d.order_id);
    db.prepare('UPDATE chat_pay_links SET reminded_at = ? WHERE order_id = ?').run(iso(now), d.order_id);
    if (!o || o.payment_status !== 'pending' || o.stage !== 'new') continue;
    send(db, d.phone, `payremind:${d.order_id}`, linkMessage(d.phone, `A reminder: your order ${o.number} (${rupees(o.total)}) is waiting for payment. Tap below to pay and we'll pack it.`, d.url), d.order_id);
  }
  return sent;
}

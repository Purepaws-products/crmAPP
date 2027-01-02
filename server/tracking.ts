// The customer's tracking page: a private link per order (/t/<code>) with the order's progress,
// courier, AWB, a photo of the slip when there is one, and a link to the courier's own tracking.
// Shows no address, phone or email, so a forwarded link reveals nothing personal.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Db } from './db.ts';
import { DEFAULT_BRAND } from './email.ts';
import { HttpError } from './http.ts';
import { MAX_BILL_BYTES, sniffBill } from './bills.ts';
import { courierByName, safeLink } from '../shared/shipping.ts';
import { BOT_WHATSAPP, ESCALATION_PHONE, ESCALATION_DISPLAY } from '../shared/contact.ts';
import { COURIER_LABELS, isUnshipped, validAwb, type Courier } from '../shared/orders.ts';

export const awbDir = (uploadsRoot: string) => path.join(uploadsRoot, 'awb');

const PHOTO_KINDS = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Saves a photo of the courier slip for an order, replacing any earlier one. */
export function saveTrackingPhoto(db: Db, uploadsRoot: string, orderId: number, buf: Buffer) {
  const o = db.prepare('SELECT id, tracking_photo FROM orders WHERE id = ?').get(orderId) as { id: number; tracking_photo: string | null } | undefined;
  if (!o) throw new HttpError(404, 'Order not found');
  if (!buf.length) throw new HttpError(400, 'The photo is empty');
  if (buf.length > MAX_BILL_BYTES) throw new HttpError(413, 'The photo is too large (12 MB at most)');
  const kind = sniffBill(buf);
  if (!kind || !PHOTO_KINDS.has(kind.mime)) throw new HttpError(400, 'Add a JPG, PNG or WebP photo');
  const dir = awbDir(uploadsRoot);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${orderId}-${crypto.randomBytes(8).toString('hex')}.${kind.ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  db.prepare('UPDATE orders SET tracking_photo = ?, updated_at = ? WHERE id = ?').run(name, new Date().toISOString(), orderId);
  if (o.tracking_photo) fs.rmSync(path.join(dir, path.basename(o.tracking_photo)), { force: true });
  trackCode(db, orderId);
}

export function removeTrackingPhoto(db: Db, uploadsRoot: string, orderId: number) {
  const o = db.prepare('SELECT tracking_photo FROM orders WHERE id = ?').get(orderId) as { tracking_photo: string | null } | undefined;
  if (!o) throw new HttpError(404, 'Order not found');
  if (o.tracking_photo) fs.rmSync(path.join(awbDir(uploadsRoot), path.basename(o.tracking_photo)), { force: true });
  db.prepare('UPDATE orders SET tracking_photo = NULL WHERE id = ?').run(orderId);
}

export function trackingPhotoFile(db: Db, uploadsRoot: string, orderId: number) {
  const o = db.prepare('SELECT tracking_photo FROM orders WHERE id = ?').get(orderId) as { tracking_photo: string | null } | undefined;
  const file = o?.tracking_photo ? path.join(awbDir(uploadsRoot), path.basename(o.tracking_photo)) : null;
  return file && fs.existsSync(file) ? file : null;
}

/** The order's tracking code, made on first use. */
export function trackCode(db: Db, orderId: number): string {
  const row = db.prepare('SELECT track_code FROM orders WHERE id = ?').get(orderId) as { track_code: string | null } | undefined;
  if (row?.track_code) return row.track_code;
  const code = crypto.randomBytes(9).toString('base64url');
  db.prepare('UPDATE orders SET track_code = ? WHERE id = ?').run(code, orderId);
  return code;
}

const publicUrl = () => (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

export const trackingPageUrl = (db: Db, orderId: number) => (publicUrl() ? `${publicUrl()}/t/${trackCode(db, orderId)}` : null);

export interface ShippingInfo {
  courier: string | null;
  awb: string | null;
  /** The courier's or aggregator's tracking link, else our tracking page. */
  link: string | null;
  page: string | null;
}

export function courierLabel(o: { courier: Courier | null; courier_name: string | null }) {
  if (o.courier_name) return o.courier_name;
  return o.courier && o.courier !== 'other' ? COURIER_LABELS[o.courier] : null;
}

export function shippingInfo(db: Db, o: { id: number; courier: Courier | null; courier_name: string | null; awb: string | null; tracking_url: string | null }): ShippingInfo {
  const page = trackingPageUrl(db, o.id);
  const courier = courierLabel(o);
  // The courier's own tracking page (customers paste the number there), else our page.
  const site = o.awb ? courierByName(courier)?.site : null;
  return { courier, awb: o.awb, link: safeLink(o.tracking_url) || site || page, page };
}

// ---------- answering "where is my order?" ----------

/** A customer message asking about their order or its delivery (English and Malayalam in Latin script). */
export const TRACKING_QUESTION =
  /\b(track(ing)?|awb|courier|parcel|package|dispatch(ed)?|shipp?(ed|ing)?|deliver(y|ed)?|status|where\s+is\s+my|when\s+will|not\s+(yet\s+)?(received|reached|got)|evide|eppo|ethiyilla|kittiyilla)\b/i;

const day = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' }).format(new Date(iso)) : '';

/**
 * A WhatsApp reply with the status of this customer's recent orders, or null when they have none
 * in the last 60 days (someone from the team answers those).
 */
export function trackingReplyText(db: Db, phone: string, now = new Date()): string | null {
  const since = new Date(now.getTime() - 60 * 86_400_000).toISOString();
  const recent = new Date(now.getTime() - 7 * 86_400_000).toISOString();
  const orders = db
    .prepare(
      `SELECT id, number, customer_name, phone, stage, exception, courier, courier_name, awb, tracking_url, shipped_at, delivered_at FROM orders
       WHERE phone = ? AND history_only = 0 AND placed_at >= ?
         AND (stage IN ('new', 'packing', 'shipped') OR (stage = 'delivered' AND delivered_at >= ?))
       ORDER BY placed_at DESC LIMIT 3`,
    )
    .all(phone, since, recent) as {
    id: number;
    number: string;
    customer_name: string;
    phone: string | null;
    stage: string;
    exception: string | null;
    courier: Courier | null;
    courier_name: string | null;
    awb: string | null;
    tracking_url: string | null;
    shipped_at: string | null;
    delivered_at: string | null;
  }[];
  if (!orders.length) return null;
  const first = orders[0].customer_name.trim().split(/\s+/)[0] || 'there';
  const blocks = orders.map((o) => {
    const info = shippingInfo(db, o);
    const stage = o.stage === 'shipped' && !o.exception && !validAwb(o.awb, o.phone) ? 'packing' : o.stage;
    const unsent = isUnshipped(stage);
    const status =
      stage === 'delivered'
        ? `Delivered on ${day(o.delivered_at)}`
        : unsent
          ? `${stage === 'packing' ? 'Being packed' : 'Received'}. We'll send the tracking details as soon as it ships`
          : o.exception === 'ndr'
            ? "The courier couldn't deliver it. Reply here with a good time or the corrected address"
            : o.exception === 'rto'
              ? 'On its way back to us. We will contact you'
              : `Shipped on ${day(o.shipped_at)}`;
    return [
      `Order ${o.number}: ${status}`,
      !unsent && info.courier ? `Courier: ${info.courier}` : null,
      !unsent && info.awb ? `Tracking number: ${info.awb}` : null,
      stage === 'shipped' && info.link ? `Track it: ${info.link}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  });
  return [`Hi ${first}, here's the latest on your order${orders.length > 1 ? 's' : ''}:`, ...blocks, 'Reply here if you need anything else.'].join('\n\n');
}

// ---------- the page ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmt = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }).format(new Date(iso)) : '';

interface PageOrder {
  id: number;
  track_code: string;
  number: string;
  customer_name: string;
  stage: string;
  exception: string | null;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  tracking_photo: string | null;
  carrier_status: string | null;
  carrier_status_at: string | null;
  placed_at: string;
  shipped_at: string | null;
  delivered_at: string | null;
}

export function trackingPage(db: Db, o: PageOrder) {
  const brand = esc(process.env.EMAIL_BRAND || DEFAULT_BRAND);
  const items = db.prepare('SELECT name, quantity FROM order_items WHERE order_id = ?').all(o.id) as { name: string; quantity: number }[];
  const ofd = db.prepare("SELECT created_at FROM order_events WHERE order_id = ? AND kind = 'out_for_delivery' ORDER BY id DESC LIMIT 1").get(o.id) as
    | { created_at: string }
    | undefined;
  const cancelled = o.stage === 'cancelled';
  const left = !!o.shipped_at && (o.stage !== 'shipped' || !!o.exception || validAwb(o.awb));
  const steps = [
    { label: 'Order placed', at: o.placed_at, done: true },
    { label: 'Packing', at: null, done: o.stage !== 'new' },
    { label: 'Shipped', at: o.shipped_at, done: left },
    { label: 'Out for delivery', at: ofd?.created_at ?? null, done: !!ofd || o.stage === 'delivered' },
    { label: 'Delivered', at: o.delivered_at, done: o.stage === 'delivered' },
  ];
  const courier = courierLabel(o);
  const site = !o.tracking_url && courier ? courierByName(courier)?.site : null;
  const first = esc(o.customer_name.trim().split(/\s+/)[0] || 'there');
  const help = BOT_WHATSAPP;
  const headline = cancelled
    ? 'This order was cancelled'
    : o.stage === 'delivered'
      ? 'Delivered'
      : o.exception === 'ndr'
        ? 'The courier couldn’t deliver this order'
        : o.exception === 'rto'
          ? 'This order is on its way back to us'
          : o.stage === 'shipped' && left
            ? ofd
              ? 'Out for delivery'
              : 'On its way'
            : o.stage === 'new'
              ? 'Order received'
              : 'Being packed';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Order ${esc(o.number)} · ${brand}</title>
<style>
  body{margin:0;background:#fafafa;color:#171717;font:400 16px/24px 'Helvetica Neue',Helvetica,Arial,sans-serif}
  header{background:#141414;color:#fff;padding:20px 24px;font-weight:600;font-size:20px;letter-spacing:.02em}
  main{max-width:520px;margin:32px auto 48px;padding:0 20px}
  .sub{color:#737373;font-size:14px;margin:0 0 4px}
  h1{font-size:28px;line-height:34px;font-weight:600;margin:0 0 24px}
  .card{background:#fff;border:1px solid rgb(23 23 23/8%);border-radius:12px;padding:20px;margin-bottom:16px}
  ol{list-style:none;margin:0;padding:0}
  li{display:flex;gap:12px;align-items:flex-start;padding:8px 0;color:#a3a3a3}
  li.done{color:#171717}
  li .dot{width:12px;height:12px;border-radius:50%;border:2px solid #d4d4d4;margin-top:6px;flex-shrink:0}
  li.done .dot{background:#171717;border-color:#171717}
  li.now .dot{background:#b9121b;border-color:#b9121b}
  li .when{margin-left:auto;font-size:13px;color:#737373;white-space:nowrap}
  dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px;margin:0}
  dt{color:#737373;font-size:14px} dd{margin:0;font-weight:500;overflow-wrap:anywhere}
  .btn{display:block;text-align:center;height:48px;line-height:48px;border-radius:8px;background:#b9121b;color:#fff;font-weight:600;text-decoration:none;margin-top:16px}
  .copy{display:block;width:100%;height:48px;border-radius:8px;border:1px solid #171717;background:#fff;color:#171717;font:600 16px 'Helvetica Neue',Helvetica,Arial,sans-serif;margin-top:16px;cursor:pointer}
  .note{color:#737373;font-size:14px;margin:12px 0 0}
  img{display:block;width:100%;border-radius:8px;margin-top:12px}
  .items{color:#525252;font-size:14px;margin:0}
  a{color:#171717}
</style></head><body><header>${brand}</header><main>
<p class="sub">Hi ${first}, here’s your order ${esc(o.number)}</p>
<h1>${headline}</h1>
${
  cancelled
    ? ''
    : `<div class="card"><ol>${steps
        .map((s, i) => {
          const now = s.done && !steps[i + 1]?.done;
          return `<li class="${s.done ? 'done' : ''}${now ? ' now' : ''}"><span class="dot"></span><span>${s.label}</span><span class="when">${s.done ? fmt(s.at) : ''}</span></li>`;
        })
        .join('')}</ol>${
        o.carrier_status && o.stage === 'shipped'
          ? `<p class="note">Latest from the courier: ${esc(o.carrier_status)}${o.carrier_status_at ? ` · ${fmt(o.carrier_status_at)}` : ''}</p>`
          : ''
      }</div>`
}
${
  left && (o.awb || courier)
    ? `<div class="card"><dl>${courier ? `<dt>Courier</dt><dd>${esc(courier)}</dd>` : ''}${o.awb ? `<dt>Tracking number</dt><dd id="awb">${esc(o.awb)}</dd>` : ''}</dl>
${o.awb ? `<button type="button" class="copy" onclick="var b=this;navigator.clipboard.writeText(document.getElementById('awb').textContent).then(function(){b.textContent='Copied'})">Copy tracking number</button>` : ''}
${
  safeLink(o.tracking_url)
    ? `<a class="btn" href="${esc(safeLink(o.tracking_url)!)}" rel="noopener">Track with ${esc(courier ?? 'the courier')}</a>`
    : site
      ? `<a class="btn" href="${esc(site)}" rel="noopener">Open ${esc(courier!)}’s tracking page</a><p class="note">Enter the tracking number above on their tracking page.</p>`
      : ''
}
${o.tracking_photo ? `<img src="/t/${encodeURIComponent(o.track_code)}/slip" alt="The courier slip for this order">` : ''}</div>`
    : ''
}
${items.length ? `<div class="card"><p class="items">${items.map((i) => `${i.quantity}× ${esc(i.name)}`).join('<br>')}</p></div>` : ''}
<p class="note">Questions? <a href="https://wa.me/${help}">Message us on WhatsApp</a>. Still not solved? Call or WhatsApp <a href="tel:+${ESCALATION_PHONE}">${ESCALATION_DISPLAY}</a>.</p>
</main></body></html>`;
}

const notFound = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Order not found</title></head>
<body style="font:16px/24px Helvetica,Arial,sans-serif;max-width:480px;margin:64px auto;padding:0 20px"><h1 style="font-size:24px">This link doesn’t work</h1><p>It may have been copied only in part. Message us on WhatsApp with your order number and we’ll help.</p></body></html>`;

export function trackingRouter(db: Db, uploadsRoot: string) {
  const r = express.Router();
  const find = (code: string) =>
    /^[\w-]{8,20}$/.test(code)
      ? (db.prepare('SELECT * FROM orders WHERE track_code = ?').get(code) as PageOrder | undefined)
      : undefined;
  r.get('/:code', (req, res) => {
    const o = find(String(req.params.code));
    res.set('cache-control', 'no-store').set('x-robots-tag', 'noindex');
    if (!o) {
      res.status(404).type('html').send(notFound);
      return;
    }
    res.type('html').send(trackingPage(db, o));
  });
  r.get('/:code/slip', (req, res) => {
    const o = find(String(req.params.code));
    const file = o?.tracking_photo ? path.join(awbDir(uploadsRoot), path.basename(o.tracking_photo)) : null;
    if (!file || !fs.existsSync(file)) {
      res.status(404).end();
      return;
    }
    res.set('cache-control', 'private, max-age=3600').sendFile(file);
  });
  return r;
}

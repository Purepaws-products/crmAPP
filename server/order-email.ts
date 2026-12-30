// Order emails to customers: a note when packing starts, shipping details when an order ships (with the AWB, the tracking link
// and a photo of the slip if there is one), out for delivery, and failed delivery. One per order
// and event; prepared when the event happens and sent by a job every minute. The store already
// emails order confirmations and completions, so those aren't repeated here.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import fs from 'node:fs';
import path from 'node:path';
import { getSetting, setSetting, type Db } from './db.ts';
import { DEFAULT_BRAND, SendError, type EmailConfig, type Sender } from './email.ts';
import { awbDir, shippingInfo } from './tracking.ts';
import { isUnshipped, validAwb, type Courier } from '../shared/orders.ts';

export const ORDER_EMAIL_EVENTS = ['order_packing', 'order_shipped', 'out_for_delivery', 'ndr_alert'] as const;
export type OrderEmailEvent = (typeof ORDER_EMAIL_EVENTS)[number];

export const ORDER_EMAIL_LABELS: Record<OrderEmailEvent, string> = {
  order_packing: 'Being packed',
  order_shipped: 'Shipping details',
  out_for_delivery: 'Out for delivery',
  ndr_alert: 'Delivery failed',
};

const iso = (d = new Date()) => d.toISOString();
const HOUR = 3_600_000;
const MAX_ATTEMPTS = 5;
/** Resend's free plan allows 100 emails a day, shared with workflow emails. */
const dailyCap = () => Math.max(1, Number(process.env.EMAIL_DAILY_CAP) || 100);

export const orderEmailsOn = (db: Db) => getSetting(db, 'email_order_updates') === '1';
export const setOrderEmails = (db: Db, on: boolean) => setSetting(db, 'email_order_updates', on ? '1' : '0');

const VALID_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Prepare an order email once per order and event. */
export function queueOrderEmail(db: Db, orderId: number, event: OrderEmailEvent, configured: boolean) {
  const key = `${orderId}:${event}`;
  if (db.prepare('SELECT 1 FROM order_emails WHERE idem_key = ?').get(key)) return;
  const o = db.prepare('SELECT email, history_only FROM orders WHERE id = ?').get(orderId) as { email: string | null; history_only: number } | undefined;
  if (!o || o.history_only) return;
  const to = o.email?.trim().toLowerCase() || null;
  const skipped = !to || !VALID_EMAIL.test(to);
  const status = skipped ? 'skipped' : orderEmailsOn(db) && configured ? 'queued' : 'logged';
  db.prepare('INSERT INTO order_emails (order_id, event, to_email, idem_key, status, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    orderId,
    event,
    to,
    key,
    status,
    skipped ? 'No email address on the order' : null,
    iso(),
  );
}

// ---------- the email ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

interface EmailOrder {
  id: number;
  number: string;
  customer_name: string;
  stage: string;
  courier: Courier | null;
  courier_name: string | null;
  awb: string | null;
  tracking_url: string | null;
  tracking_photo: string | null;
  city: string | null;
}

export function renderOrderEmail(db: Db, o: EmailOrder, event: OrderEmailEvent, brand = DEFAULT_BRAND) {
  const first = o.customer_name.trim().split(/\s+/)[0] || 'there';
  const info = shippingInfo(db, o);
  const items = db.prepare('SELECT name, quantity FROM order_items WHERE order_id = ?').all(o.id) as { name: string; quantity: number }[];
  const via = info.courier ? ` with ${info.courier}` : '';
  const copy: Record<OrderEmailEvent, { subject: string; heading: string; lines: string[] }> = {
    order_packing: {
      subject: `We're packing your order ${o.number}`,
      heading: "We've got your order and we're packing it",
      lines: [`Hi ${first}, thank you for your order ${o.number}. We've received it and our team is packing it now.`, "We'll send you the tracking details as soon as it ships."],
    },
    order_shipped: {
      subject: `Your order ${o.number} is on its way`,
      heading: 'Your order is on its way',
      lines: [`Hi ${first}, we've shipped your order ${o.number}${via}. Here are the details to follow it.`],
    },
    out_for_delivery: {
      subject: `Your order ${o.number} is out for delivery`,
      heading: 'Out for delivery today',
      lines: [`Hi ${first}, your order ${o.number} is out for delivery. Please keep your phone close for the courier.`],
    },
    ndr_alert: {
      subject: `We couldn't deliver your order ${o.number}`,
      heading: "The courier couldn't deliver your order",
      lines: [
        `Hi ${first}, ${info.courier ?? 'the courier'} tried to deliver your order ${o.number} but couldn't.`,
        "Reply to this email with a good time or a corrected address and we'll arrange another attempt.",
      ],
    },
  };
  const c = copy[event];
  const rows = [info.courier && ['Courier', info.courier], info.awb && ['Tracking number', info.awb]].filter(Boolean) as [string, string][];
  const html = `<!doctype html><html><body style="margin:0;background:#f5f5f5;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;color:#171717">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden">
<tr><td style="background:#141414;color:#ffffff;padding:20px 24px;font-size:20px;font-weight:600;letter-spacing:.02em">${esc(brand)}</td></tr>
<tr><td style="padding:28px 24px 8px"><h1 style="margin:0 0 12px;font-size:24px;line-height:30px;font-weight:600">${esc(c.heading)}</h1>
${c.lines.map((l) => `<p style="margin:0 0 12px;font-size:16px;line-height:24px;color:#404040">${esc(l)}</p>`).join('')}</td></tr>
${
  rows.length
    ? `<tr><td style="padding:8px 24px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fafafa;border-radius:8px">${rows
        .map(
          ([k, v]) =>
            `<tr><td style="padding:10px 16px;font-size:14px;color:#737373;width:40%">${esc(k)}</td><td style="padding:10px 16px;font-size:16px;font-weight:600">${esc(v)}</td></tr>`,
        )
        .join('')}</table></td></tr>`
    : ''
}
${
  info.link
    ? `<tr><td style="padding:16px 24px 8px"><a href="${esc(info.link)}" style="display:inline-block;background:#b9121b;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;line-height:48px;height:48px;padding:0 24px;border-radius:8px">Track your order</a></td></tr>`
    : ''
}
${o.tracking_photo && event === 'order_shipped' ? `<tr><td style="padding:8px 24px;font-size:14px;color:#737373">A photo of the courier slip is attached.</td></tr>` : ''}
${
  items.length
    ? `<tr><td style="padding:16px 24px 0;font-size:14px;line-height:22px;color:#525252"><strong style="color:#171717">In this order</strong><br>${items
        .map((i) => `${i.quantity}× ${esc(i.name)}`)
        .join('<br>')}</td></tr>`
    : ''
}
<tr><td style="padding:24px;font-size:14px;line-height:22px;color:#737373">Questions? Just reply to this email.<br>The Kochin Jerky team</td></tr>
</table></td></tr></table></body></html>`;
  const text = [
    c.heading,
    '',
    ...c.lines,
    '',
    ...rows.map(([k, v]) => `${k}: ${v}`),
    info.link ? `Track your order: ${info.link}` : '',
    '',
    items.length ? `In this order:\n${items.map((i) => `${i.quantity}× ${i.name}`).join('\n')}` : '',
    '',
    'Questions? Just reply to this email.',
    'The Kochin Jerky team',
  ]
    .filter((l, i, a) => !(l === '' && a[i - 1] === ''))
    .join('\n');
  return { subject: c.subject, html, text };
}

// ---------- sending ----------

let running = false;

export async function sendOrderEmails(db: Db, cfg: EmailConfig, send: Sender, uploadsRoot: string, now = new Date()) {
  if (running) return { sent: 0, failed: 0 };
  running = true;
  const out = { sent: 0, failed: 0 };
  try {
    const since = iso(new Date(now.getTime() - 24 * HOUR));
    const used =
      (db.prepare("SELECT COUNT(*) AS n FROM order_emails WHERE status = 'sent' AND sent_at >= ?").get(since) as { n: number }).n +
      (db.prepare("SELECT COUNT(*) AS n FROM email_sends WHERE status = 'sent' AND sent_at >= ?").get(since) as { n: number }).n;
    const room = dailyCap() - used;
    if (room <= 0) return out;
    const due = db
      .prepare(
        `SELECT e.id, e.event, e.to_email, e.attempts, e.created_at, o.id AS order_id, o.number, o.customer_name, o.stage, o.courier, o.courier_name,
                o.awb, o.tracking_url, o.tracking_photo, o.city
         FROM order_emails e JOIN orders o ON o.id = e.order_id
         WHERE e.status = 'queued' AND (e.send_after IS NULL OR e.send_after <= ?) ORDER BY e.id LIMIT ?`,
      )
      .all(iso(now), Math.min(room, 20)) as unknown as (EmailOrder & { id: number; order_id: number; event: OrderEmailEvent; to_email: string; attempts: number; created_at: string })[];
    for (const e of due) {
      const order = { ...e, id: e.order_id };
      // Don't send news that is out of date.
      const stale =
        now.getTime() - new Date(e.created_at).getTime() > 48 * HOUR
          ? 'Too old to send'
          : e.stage === 'cancelled'
            ? 'The order was cancelled'
            : e.event === 'order_packing'
              ? e.stage === 'packing' ? null : 'No longer being packed'
              : isUnshipped(e.stage) || !validAwb(e.awb)
                ? 'Not shipped with a valid AWB'
                : e.event !== 'order_shipped' && e.stage === 'delivered'
                  ? 'Already delivered'
                  : null;
      if (stale) {
        db.prepare("UPDATE order_emails SET status = 'skipped', error = ? WHERE id = ?").run(stale, e.id);
        continue;
      }
      const msg = renderOrderEmail(db, order, e.event, cfg.brand);
      let attachments: { filename: string; content: string }[] | undefined;
      if (e.event === 'order_shipped' && e.tracking_photo) {
        const file = path.join(awbDir(uploadsRoot), path.basename(e.tracking_photo));
        if (fs.existsSync(file)) attachments = [{ filename: `courier-slip-${e.number.replace(/[^\w-]/g, '')}${path.extname(file) || '.jpg'}`, content: fs.readFileSync(file).toString('base64') }];
      }
      try {
        const r = await send({ to: e.to_email, ...msg, attachments, idempotencyKey: `order-email-${e.id}` });
        db.prepare("UPDATE order_emails SET status = 'sent', provider_id = ?, sent_at = ?, attempts = attempts + 1, error = NULL WHERE id = ?").run(r.id, iso(now), e.id);
        out.sent++;
      } catch (err) {
        const se = err instanceof SendError ? err : new SendError(err instanceof Error ? err.message : String(err), true);
        if (se.retryable && e.attempts + 1 < MAX_ATTEMPTS) {
          db.prepare('UPDATE order_emails SET attempts = attempts + 1, error = ?, send_after = ? WHERE id = ?').run(
            se.message,
            iso(new Date(now.getTime() + 5 * 2 ** e.attempts * 60_000)),
            e.id,
          );
        } else {
          db.prepare("UPDATE order_emails SET status = 'failed', attempts = attempts + 1, error = ? WHERE id = ?").run(se.message, e.id);
          out.failed++;
        }
        if (se.config || se.retryable) break; // the account or Resend itself: try again next run
      }
      if (cfg.pauseMs) await new Promise((r) => setTimeout(r, cfg.pauseMs));
    }
  } finally {
    running = false;
  }
  return out;
}

export function scheduleOrderEmails(db: Db, cfg: EmailConfig, send: Sender, uploadsRoot: string) {
  jobScheduled(db, 'Shipping emails', 1);
  setInterval(() => {
    sendOrderEmails(db, cfg, send, uploadsRoot)
      .then(() => jobOk(db, 'Shipping emails'))
      .catch((err) => (jobFailed(db, 'Shipping emails', err), console.error('Order emails failed:', err instanceof Error ? err.message : err)));
  }, 60_000).unref();
}

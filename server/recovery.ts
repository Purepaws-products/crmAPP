// Following up what didn't complete: failed payments, and checkouts left unfinished (reported by the
// CRM's WordPress plugin). Once per order or visit, only with the buyer's consent for carts, and
// never to someone who has ordered in the meantime. WhatsApp and email each have their own switch.
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { getSetting, setSetting, type Db } from './db.ts';
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { automationOn, enqueue } from './whatsapp.ts';
import { renderEmail, type EmailConfig, type Sender } from './email.ts';
import { guardSender, isSuppressed, suppress } from './suppression.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import type { RecoveryReport } from '../shared/funnel.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const istHour = (now: Date) => new Date(now.getTime() + 330 * MIN).getUTCHours();
const firstName = (name: string | null) => name?.trim().split(/\s+/)[0] || 'there';

export const recoverySettings = (db: Db) => ({
  email_on: getSetting(db, 'recovery_email') === '1',
  cart_hours: Math.min(24, Math.max(1, Number(getSetting(db, 'recovery_cart_hours')) || 1)),
});
export function saveRecoverySettings(db: Db, s: { email_on?: boolean; cart_hours?: number }) {
  if (s.email_on != null) setSetting(db, 'recovery_email', s.email_on ? '1' : '0');
  if (s.cart_hours != null) setSetting(db, 'recovery_cart_hours', String(s.cart_hours));
}

// ---------- what needs following up ----------

export interface Unfinished {
  kind: 'failed_payment' | 'cart';
  ref: string;
  order_id: number | null;
  number: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  value: number;
  since: string;
}

/** Has this person placed an order (other than a failed or cancelled one) since `since`? */
function orderedSince(db: Db, phone: string | null, email: string | null, since: string) {
  return !!db
    .prepare(
      `SELECT 1 FROM orders WHERE stage != 'cancelled' AND payment_status NOT IN ('unpaid', 'refunded') AND placed_at >= ?
       AND ((? IS NOT NULL AND phone = ?) OR (? IS NOT NULL AND lower(email) = lower(?))) LIMIT 1`,
    )
    .get(since, phone, phone, email, email);
}

/** Store orders whose payment failed, 30 minutes to 3 days ago. */
export function failedPayments(db: Db, now = new Date()): Unfinished[] {
  const rows = db
    .prepare(
      `SELECT id, number, customer_name, phone, email, total, placed_at FROM orders
       WHERE channel = 'website' AND woo_status = 'failed' AND payment_status = 'unpaid' AND history_only = 0 AND placed_at BETWEEN ? AND ?`,
    )
    .all(iso(now.getTime() - 3 * DAY), iso(now.getTime() - 30 * MIN)) as {
    id: number;
    number: string;
    customer_name: string;
    phone: string | null;
    email: string | null;
    total: number;
    placed_at: string;
  }[];
  return rows
    .filter((o) => !orderedSince(db, o.phone, o.email, iso(Date.parse(o.placed_at) - HOUR)))
    .map((o) => ({ kind: 'failed_payment', ref: String(o.id), order_id: o.id, number: o.number, name: o.customer_name, phone: o.phone, email: o.email, value: o.total, since: o.placed_at }));
}

/** Visits where the buyer left their contact (with the box ticked) and no order followed. */
export function abandonedCarts(db: Db, now = new Date()): Unfinished[] {
  const wait = recoverySettings(db).cart_hours * HOUR;
  const rows = db
    .prepare(
      `SELECT session, MAX(at) last, MIN(at) first, MAX(value) value, MAX(name) name, MAX(phone) phone, MAX(email) email
       FROM checkout_events WHERE at >= ?
       GROUP BY session HAVING SUM(kind = 'purchase') = 0 AND COALESCE(MAX(phone), MAX(email)) IS NOT NULL AND last <= ?`,
    )
    .all(iso(now.getTime() - 2 * DAY), iso(now.getTime() - wait)) as {
    session: string;
    last: string;
    first: string;
    value: number | null;
    name: string | null;
    phone: string | null;
    email: string | null;
  }[];
  return rows
    .filter((r) => !orderedSince(db, r.phone, r.email, r.first))
    .map((r) => ({ kind: 'cart', ref: r.session, order_id: null, number: null, name: r.name, phone: r.phone, email: r.email, value: r.value ?? 0, since: r.last }));
}

/** One reminder a week to the same person, whatever the visit. */
const remindedLately = (db: Db, u: Unfinished, channel: string, now: Date) =>
  !!db
    .prepare('SELECT 1 FROM recovery_sends WHERE channel = ? AND at >= ? AND ((kind = ? AND ref = ?) OR (kind = ? AND (phone = ? OR email = ?)))')
    .get(channel, iso(now.getTime() - 7 * DAY), u.kind, u.ref, u.kind, u.phone, u.email);

const record = (db: Db, u: Unfinished, channel: 'whatsapp' | 'email', now: Date) =>
  db
    .prepare('INSERT OR IGNORE INTO recovery_sends (kind, ref, channel, phone, email, value, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(u.kind, u.ref, channel, u.phone, u.email, u.value, now.toISOString());

/** Queues the WhatsApp reminders. Daytime only. */
export function queueRecoveryMessages(db: Db, now = new Date()) {
  const hour = istHour(now);
  if (hour < 9 || hour >= 21) return 0;
  const todo = [
    ...(automationOn(db, 'payment_failed') ? failedPayments(db, now) : []),
    ...(automationOn(db, 'cart_reminder') ? abandonedCarts(db, now) : []),
  ];
  let queued = 0;
  for (const u of todo) {
    if (!u.phone || remindedLately(db, u, 'whatsapp', now)) continue;
    const failed = u.kind === 'failed_payment';
    const id = enqueue(db, {
      event: failed ? 'payment_failed' : 'cart_reminder',
      phone: u.phone,
      name: u.name,
      idem: failed ? `${u.ref}:payment_failed` : `cart:${u.ref}`,
      automation: failed ? 'payment_failed' : 'cart_reminder',
      template: failed ? 'kj_payment_failed' : 'kj_cart_reminder',
      params: failed ? [firstName(u.name), u.number!, `₹${Math.round(u.value)}`] : [firstName(u.name)],
      order_id: u.order_id,
    });
    if (id) (record(db, u, 'whatsapp', now), queued++);
  }
  return queued;
}

// ---------- email ----------

const stopSig = (email: string, secret: string) => crypto.createHmac('sha256', secret).update(`stop-mail:${email}`).digest('base64url').slice(0, 32);
export const stopMailUrl = (publicUrl: string, email: string, secret: string) =>
  `${publicUrl}/stop-mail?e=${Buffer.from(email).toString('base64url')}&s=${stopSig(email, secret)}`;

/** The public page behind the "no more reminders" link: a button, so link scanners can't press it. */
export function stopMailRouter(db: Db, secret: string) {
  const r = express.Router();
  const page = (body: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email preferences</title><body style="font-family:Arial,sans-serif;max-width:420px;margin:64px auto;padding:0 16px">${body}`;
  const address = (q: Record<string, unknown>) => {
    const email = Buffer.from(String(q.e ?? ''), 'base64url').toString('utf8');
    const given = String(q.s ?? '');
    const want = stopSig(email, secret);
    return email.includes('@') && given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want)) ? email : null;
  };
  r.get('/', (req, res) => {
    if (!address(req.query)) return void res.status(400).type('html').send(page('<p>This link is not valid.</p>'));
    res.type('html').send(page('<p>Stop these emails from Kochin Jerky?</p><form method="post"><button style="padding:12px 20px">Stop emails</button></form>'));
  });
  r.post('/', (req, res) => {
    const email = address(req.query);
    if (!email) return void res.status(400).type('html').send(page('<p>This link is not valid.</p>'));
    suppress(db, email, 'unsubscribe');
    res.type('html').send(page('<p>Done. We will not email you again.</p>'));
  });
  return r;
}

export async function sendRecoveryEmails(db: Db, cfg: EmailConfig, sender: Sender, secret: string, now = new Date()) {
  if (!recoverySettings(db).email_on) return 0;
  const hour = istHour(now);
  if (hour < cfg.sendHours[0] || hour >= cfg.sendHours[1]) return 0;
  const send = guardSender(db, sender);
  let sent = 0;
  for (const u of [...failedPayments(db, now), ...abandonedCarts(db, now)].slice(0, 20)) {
    if (!u.email || isSuppressed(db, u.email) || remindedLately(db, u, 'email', now)) continue;
    const failed = u.kind === 'failed_payment';
    const stop = stopMailUrl(cfg.publicUrl, u.email, secret);
    const msg = renderEmail(cfg, {
      subject: failed ? `Your payment for order ${u.number} didn't go through` : 'You left something in your cart',
      body: failed
        ? `Hi {{first_name}},\n\nThe payment for your order ${u.number} didn't go through, so we haven't shipped it. You can place it again on our website, or reply to this email and we'll help.`
        : "Hi {{first_name}},\n\nYou started an order and didn't finish it. If something got in the way, reply to this email and we'll help.",
      buttonLabel: failed ? 'Order again' : 'Finish your order',
      firstName: firstName(u.name),
      buttonUrl: failed ? cfg.shopUrl : `${cfg.shopUrl.replace(/\/+$/, '')}/checkout/`,
      unsubscribeUrl: stop,
    });
    // Recorded first: a crash mid-send must not mean a second email.
    record(db, u, 'email', now);
    try {
      await send({ to: u.email, subject: msg.subject, html: msg.html, text: msg.text, headers: { 'List-Unsubscribe': `<${stop}>` }, idempotencyKey: `recovery:${u.kind}:${u.ref}` });
      sent++;
    } catch (err) {
      console.error('Recovery email failed:', err instanceof Error ? err.message : err);
    }
  }
  return sent;
}

/** What was sent and what came back: an order within 3 days of the reminder. */
export function recoveryReport(db: Db, now = new Date()): RecoveryReport {
  const sends = db.prepare('SELECT kind, phone, email, at FROM recovery_sends WHERE at >= ? ORDER BY at').all(iso(now.getTime() - 30 * DAY)) as {
    kind: string;
    phone: string | null;
    email: string | null;
    at: string;
  }[];
  const order = db.prepare(
    `SELECT id, total FROM orders WHERE stage != 'cancelled' AND payment_status IN ('paid', 'cod', 'credit') AND placed_at > ? AND placed_at <= ?
     AND (phone = ? OR lower(email) = lower(?)) ORDER BY placed_at LIMIT 1`,
  );
  const rows = (['failed_payment', 'cart'] as const).map((kind) => {
    const people = new Set<string>();
    const orders = new Map<number, number>();
    for (const s of sends.filter((x) => x.kind === kind)) {
      people.add(s.phone ?? s.email ?? '');
      const o = order.get(s.at, iso(Date.parse(s.at) + 3 * DAY), s.phone, s.email) as { id: number; total: number } | undefined;
      if (o) orders.set(o.id, o.total);
    }
    return { kind, reminded: people.size, ordered: orders.size, value: Math.round([...orders.values()].reduce((a, b) => a + b, 0)) };
  });
  return {
    rows,
    waiting: { failed_payment: failedPayments(db, now).length, cart: abandonedCarts(db, now).length },
    settings: recoverySettings(db),
  };
}

// ---------- events from the store ----------

export const shopToken = (secret: string) => crypto.createHmac('sha256', secret).update('shop-events').digest('base64url').slice(0, 32);

const Event = z.object({
  session: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  kind: z.enum(['view', 'cart', 'checkout', 'contact', 'purchase']),
  product: z.string().max(120).nullish(),
  value: z.number().min(0).max(1_000_000).nullish(),
  name: z.string().max(80).nullish(),
  phone: z.string().max(30).nullish(),
  email: z.string().max(200).nullish(),
  consent: z.boolean().nullish(),
  order_ref: z.union([z.string(), z.number()]).nullish(),
});

export function saveShopEvent(db: Db, raw: unknown, now = new Date()): boolean {
  const r = Event.safeParse(raw);
  if (!r.success) return false;
  const e = r.data;
  // Contact details are kept only with the box ticked.
  const phone = e.consent ? normalizeIndianPhone(e.phone ?? '') : null;
  const email = e.consent && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email ?? '') ? e.email!.trim().toLowerCase() : null;
  if (e.kind === 'contact' && !e.consent) {
    // Unticked: forget what this visit had given.
    db.prepare('UPDATE checkout_events SET name = NULL, phone = NULL, email = NULL WHERE session = ?').run(e.session);
    return true;
  }
  db.prepare('INSERT INTO checkout_events (session, kind, product, value, name, phone, email, order_ref, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    e.session,
    e.kind,
    e.product ?? null,
    e.value ?? null,
    phone || email ? (e.name?.trim() || null) : null,
    phone,
    email,
    e.order_ref != null ? String(e.order_ref).slice(0, 40) : null,
    now.toISOString(),
  );
  return true;
}

/** Wipes contact details after 30 days and the events after 180. */
export function pruneShopEvents(db: Db, now = new Date()) {
  db.prepare('UPDATE checkout_events SET name = NULL, phone = NULL, email = NULL WHERE at < ? AND COALESCE(phone, email, name) IS NOT NULL').run(iso(now.getTime() - 30 * DAY));
  db.prepare('DELETE FROM checkout_events WHERE at < ?').run(iso(now.getTime() - 180 * DAY));
}

/** POST /hooks/shop/<token>. A flood is dropped: at most 600 events a minute are kept. */
export function shopWebhook(db: Db, secret: string) {
  const r = express.Router();
  const token = shopToken(secret);
  let minute = 0;
  let count = 0;
  r.post('/:token', express.json({ limit: '10kb' }), (req, res) => {
    const given = String(req.params.token);
    if (given.length !== token.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token))) return void res.status(404).end();
    const now = Math.floor(Date.now() / MIN);
    if (now !== minute) (minute = now), (count = 0);
    if (++count > 600) return void res.status(429).end();
    res.status(saveShopEvent(db, req.body) ? 204 : 400).end();
  });
  return r;
}

export function scheduleRecovery(db: Db, deps: { email: EmailConfig | null; sender: Sender | null; secret: string }) {
  jobScheduled(db, 'Order recovery', 5);
  const run = async () => {
    try {
      queueRecoveryMessages(db);
      if (deps.email && deps.sender) await sendRecoveryEmails(db, deps.email, deps.sender, deps.secret);
      pruneShopEvents(db);
      jobOk(db, 'Order recovery');
    } catch (err) {
      jobFailed(db, 'Order recovery', err);
      console.error('Order recovery failed:', err instanceof Error ? err.message : err);
    }
  };
  setTimeout(() => void run(), 2 * MIN).unref();
  setInterval(() => void run(), 5 * MIN).unref();
}

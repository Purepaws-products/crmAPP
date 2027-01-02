// /api/orders/* (signed in) and the public courier webhook /hooks/logistics/:token.
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { getSetting, type Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import {
  cancelOrder,
  confirmPayment,
  startPacking,
  createOfflineOrder,
  deliverOrder,
  getOrder,
  goLive,
  handleLogisticsWebhook,
  recentWebhooks,
  listOrders,
  moveOrder,
  setException,
  shipOrder,
  shipPlan,
  updateTracking,
  webhookToken,
  whatsappEnabled,
} from './orders.ts';
import { orderLabels } from './labels.ts';
import { bulkOrders } from './order-bulk.ts';
import { packingList, setPacked } from './packing.ts';
import { runOrderJob, wooWriteState } from './order-sync.ts';
import { runShippingSync, shippingStatus, type ShippingProvider } from './shipping-sync.ts';
import { orderEmailsOn, setOrderEmails } from './order-email.ts';
import { removeTrackingPhoto, saveTrackingPhoto, trackingPhotoFile } from './tracking.ts';
import { MAX_BILL_BYTES } from './bills.ts';
import type { ShippingStatus } from '../shared/shipping.ts';
import { stockAlerts } from './stock.ts';
import { computeQuarter, computeSales, listAllOrders } from './sales.ts';
import type { WooConfig } from './woocommerce.ts';
import { applyAwbs, markManualDispatch, matchAwbs } from './manual-dispatch.ts';
import { attachInboxPhoto, keepPhoto, matchSlips, readSlipPhoto, requireReader } from './awb-vision.ts';
import type { ContentCaller } from './content-ai.ts';
import { httpZohoSource, requireZoho, runZohoSync, zohoStatus, type ZohoConfig, type ZohoSource } from './zoho.ts';
import { AUTO_DELIVER_HOURS, BULK_ACTIONS, COURIERS, OFFLINE_CHANNELS, ORDER_CHANNELS, ORDER_SCOPES, ORDER_STAGES, PAYMENT_STATUSES, type HomeStats, type OrderSettings } from '../shared/orders.ts';

const text = (max = 500) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null));

const trackingSchema = z.object({
  courier: z.enum(COURIERS),
  courier_name: text(80),
  awb: text(60),
  tracking_url: z
    .union([z.url({ protocol: /^https?$/, error: 'Enter a full link starting with https://' }).max(500), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
});

const shipSchema = trackingSchema.extend({
  packing: z.array(z.object({ item_id: z.number().int().positive(), quantity: z.coerce.number().min(0) })).max(20).optional(),
});

const offlineSchema = z.object({
  channel: z.enum(OFFLINE_CHANNELS),
  customer_name: z.string().trim().min(1, 'Enter the customer or store name').max(120),
  phone: text(30),
  email: z
    .union([z.email('Enter a valid email').trim().max(200), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v ? v : null)),
  address_1: text(200),
  address_2: text(200),
  city: text(80),
  state: text(80),
  postcode: text(12),
  payment_status: z.enum(PAYMENT_STATUSES).refine((p) => p !== 'refunded' && p !== 'unpaid', 'Pick a payment status'),
  notes: text(1000),
  lead_id: z.number().int().positive().nullish().transform((v) => v ?? null),
  items: z
    .array(z.object({ item_id: z.number().int().positive(), quantity: z.coerce.number().int('Whole packs only').positive(), unit_price: z.coerce.number().min(0) }))
    .min(1, 'Add at least one product')
    .max(40),
});

export interface OrderRouteOptions {
  woo: WooConfig | null;
  secret: string;
  publicUrl: string | null;
  /** Where slip photos are stored; null turns photo uploads off. */
  uploadsDir?: string | null;
  /** Claude, for reading AWBs off receipt photos; null falls back to reading in the browser. */
  reader?: ContentCaller | null;
  /** Shiprocket / Nimbuspost connections. */
  shipping?: ShippingProvider[];
  /** Whether Resend is set up and allowed to send (so order emails can go out). */
  emailReady?: boolean;
  zoho?: {
    cfg: ZohoConfig | null;
    missing: string[];
    /** Why imports are refused (no team password), or null. */
    blocked: string | null;
    /** Test hook: replaces the Zoho Books HTTP client. */
    source?: ZohoSource;
  };
}

export function ordersRouter(db: Db, opts: OrderRouteOptions) {
  const r = express.Router();
  goLive(db);
  const zoho = opts.zoho ?? { cfg: null, missing: ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_REFRESH_TOKEN'], blocked: null };
  const WEBHOOK_URL = opts.publicUrl ? `${opts.publicUrl.replace(/\/+$/, '')}/hooks/logistics/${webhookToken(opts.secret)}` : null;

  r.get('/', (req, res) => {
    const q = parse(z.object({ channel: z.enum(ORDER_CHANNELS).optional(), search: z.string().max(100).optional() }), req.query);
    res.json(listOrders(db, q));
  });

  r.post('/', (req, res) => {
    res.status(201).json(createOfflineOrder(db, parse(offlineSchema, req.body)));
  });

  r.get('/list', (req, res) => {
    const q = parse(
      z.object({
        scope: z.enum(ORDER_SCOPES).optional(),
        search: z.string().max(100).optional(),
        stage: z.enum(ORDER_STAGES).optional(),
        page: z.coerce.number().int().positive().optional(),
      }),
      req.query,
    );
    res.json(listAllOrders(db, q));
  });

  r.post('/labels', (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) }), req.body);
    res.json(orderLabels(db, ids));
  });

  // One action on the orders ticked on the board or the list.
  r.post('/bulk', (req, res) => {
    const { ids, action } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200), action: z.enum(BULK_ACTIONS) }), req.body);
    const out = bulkOrders(db, ids, action);
    if (out.done.length) void runOrderJob(db, opts.woo);
    res.json(out);
  });

  // Orders handed to a courier counter by hand: shipped now, AWB later from the receipt.
  r.post('/manual-dispatch', (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) }), req.body);
    const out = markManualDispatch(db, ids);
    if (out.shipped.length) void runOrderJob(db, opts.woo);
    res.json(out);
  });
  // Text read from photos of courier receipts or booking lists: sure matches are saved at once.
  r.post('/awbs/match', (req, res) => {
    const { texts } = parse(z.object({ texts: z.array(z.string().max(20000)).min(1).max(40) }), req.body);
    const out = matchAwbs(db, texts);
    if (out.saved.length) void runOrderJob(db, opts.woo);
    res.json(out);
  });
  // One receipt photo at a time, read by Claude: the slips on it (AWB, courier, receiver).
  r.get('/awbs/reader', (_req, res) => res.json({ ready: !!opts.reader }));
  r.post('/awbs/photo', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '8mb' }), async (req, res) => {
    const reader = requireReader(opts.reader);
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) throw new HttpError(400, 'Add a JPG or PNG photo');
    const mime = String(req.headers['content-type'] ?? 'image/jpeg').split(';')[0];
    const slips = await readSlipPhoto(reader, buf, mime);
    const photo = slips.length ? keepPhoto(buf) : null;
    res.json({ slips: slips.map((s) => ({ ...s, photo })) });
  });
  const slipSchema = z.object({
    awb: z.string().trim().min(6).max(30),
    awb_clear: z.boolean(),
    format_ok: z.boolean(),
    format_note: z.string().max(200).nullable(),
    courier: z.string().max(60).nullable(),
    name: z.string().max(120).nullable(),
    phone: z.string().max(20).nullable(),
    pincode: z.string().max(10).nullable(),
    city: z.string().max(80).nullable(),
    order_ref: z.string().max(40).nullable(),
    amount: z.number().min(0).max(100_000).nullable().optional(),
    photo: z.string().max(40).nullable(),
  });
  r.post('/awbs/match-slips', (req, res) => {
    const { slips, courier } = parse(z.object({ slips: z.array(slipSchema).min(1).max(200), courier: z.string().max(60).nullable().optional() }), req.body);
    const out = matchSlips(db, slips, { uploadsDir: opts.uploadsDir, courier });
    if (out.saved.length) void runOrderJob(db, opts.woo);
    res.json(out);
  });
  r.post('/awbs/apply', (req, res) => {
    const { picks } = parse(z.object({ picks: z.array(z.object({ order_id: z.number().int().positive(), awb: z.string().trim().min(6).max(30), courier: z.string().max(60).nullable(), photo: z.string().max(40).nullable().optional() })).min(1).max(200) }), req.body);
    for (const p of picks) if (p.photo) attachInboxPhoto(db, opts.uploadsDir ?? null, p.order_id, p.photo);
    const out = applyAwbs(db, picks.map((p) => ({ ...p, awb: p.awb.toUpperCase().replace(/[\s-]/g, '') })));
    void runOrderJob(db, opts.woo);
    res.json(out);
  });

  // Every paid New order given here moves to Packing at once; the rest are left and listed.
  r.post('/start-packing', (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(200) }), req.body);
    const moved: number[] = [];
    for (const id of new Set(ids)) {
      try {
        startPacking(db, id, 'app');
        moved.push(id);
      } catch (err) {
        if (!(err instanceof HttpError)) throw err;
      }
    }
    res.json({ moved: moved.length, skipped: new Set(ids).size - moved.length });
  });

  r.get('/packing', (_req, res) => {
    res.json(packingList(db));
  });
  r.post('/packed', (req, res) => {
    const { ids, packed } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), packed: z.boolean() }), req.body);
    res.json(setPacked(db, ids, packed));
  });

  r.get('/sales', (_req, res) => {
    res.json(computeSales(db));
  });

  r.get('/sales/quarter', (req, res) => {
    const { q } = parse(z.object({ q: z.string().regex(/^\d{4}-(01|04|07|10)$/).optional() }), req.query);
    res.json(computeQuarter(db, q));
  });

  r.get('/settings', (_req, res) => {
    const write = wooWriteState(db);
    const settings: OrderSettings = {
      webhook_url: WEBHOOK_URL,
      woo_connected: !!opts.woo,
      woo_write: write.state,
      woo_write_checked_at: write.at,
      woo_pending: (db.prepare('SELECT COUNT(*) AS n FROM woo_outbox WHERE done_at IS NULL').get() as { n: number }).n,
      whatsapp_enabled: whatsappEnabled(db),
      auto_deliver_hours: AUTO_DELIVER_HOURS,
      go_live: getSetting(db, 'orders_go_live') ?? null,
      zoho: zohoStatus(db, zoho.cfg, zoho.missing, zoho.blocked),
    };
    res.json(settings);
  });

  const shipping = opts.shipping ?? [];

  r.get('/shipping', (_req, res) => {
    const n = (sql: string, ...p: string[]) => (db.prepare(sql).get(...p) as { n: number }).n;
    const day = new Date(Date.now() - 86_400_000).toISOString();
    const status: ShippingStatus = {
      ...shippingStatus(db, shipping),
      emails: {
        on: orderEmailsOn(db),
        configured: !!opts.emailReady,
        sent_today:
          n("SELECT COUNT(*) AS n FROM order_emails WHERE status = 'sent' AND sent_at >= ?", day) +
          n("SELECT COUNT(*) AS n FROM email_sends WHERE status = 'sent' AND sent_at >= ?", day),
        daily_cap: Math.max(1, Number(process.env.EMAIL_DAILY_CAP) || 100),
        queued: n("SELECT COUNT(*) AS n FROM order_emails WHERE status = 'queued'"),
      },
      webhook_url: WEBHOOK_URL,
      awaiting_awb: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'shipped' AND awb IS NULL AND history_only = 0"),
      last_webhook: (() => {
        const w = db.prepare('SELECT received_at AS at, result, order_id FROM logistics_webhooks ORDER BY id DESC LIMIT 1').get() as
          | { at: string; result: string; order_id: number | null }
          | undefined;
        return w ? { at: w.at, result: w.result, matched: w.order_id != null } : null;
      })(),
      store_last_awb_at:
        (db.prepare("SELECT MAX(created_at) AS at FROM order_events WHERE source = 'woocommerce' AND kind IN ('shipped', 'tracking') AND note LIKE '%AWB%'").get() as { at: string | null }).at,
    };
    res.json(status);
  });

  r.get('/shipping/webhooks', (_req, res) => {
    res.json(recentWebhooks(db));
  });

  r.post('/shipping/sync', async (_req, res) => {
    if (!shipping.length) throw new HttpError(400, 'Connect Shiprocket or Nimbuspost first.');
    res.json(await runShippingSync(db, shipping));
  });

  r.put('/shipping/emails', (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    if (on && !opts.emailReady) throw new HttpError(400, 'Connect Resend first, so emails can be sent.');
    setOrderEmails(db, on);
    res.json({ on });
  });

  r.post('/sync', async (_req, res) => {
    await runOrderJob(db, opts.woo);
    res.json({ ok: true });
  });

  r.post('/zoho-sync', async (_req, res) => {
    const cfg = requireZoho(zoho.cfg, zoho.missing, zoho.blocked);
    const result = await runZohoSync(db, zoho.source ?? httpZohoSource(cfg), cfg);
    if (result.error) throw new HttpError(502, result.error);
    res.json(result);
  });

  r.get('/:id', (req, res) => {
    const o = getOrder(db, parseId(req));
    if (!o) throw new HttpError(404, 'Order not found');
    res.json(o);
  });

  r.get('/:id/ship-plan', (req, res) => {
    res.json(shipPlan(db, parseId(req)));
  });

  r.post('/:id/ship', (req, res) => {
    const id = parseId(req);
    const o = shipOrder(db, id, { ...parse(shipSchema, req.body), source: 'app' });
    void runOrderJob(db, opts.woo); // send it to the store straight away
    res.json(o);
  });

  r.patch('/:id/tracking', (req, res) => {
    res.json(updateTracking(db, parseId(req), parse(trackingSchema.partial(), req.body), 'app'));
  });

  const uploads = () => {
    if (!opts.uploadsDir) throw new HttpError(400, 'Photo uploads are not set up on this server');
    return opts.uploadsDir;
  };

  r.post('/:id/tracking-photo', express.raw({ type: () => true, limit: MAX_BILL_BYTES + 1024 }), (req, res) => {
    const id = parseId(req);
    saveTrackingPhoto(db, uploads(), id, Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    res.json(getOrder(db, id));
  });

  r.get('/:id/tracking-photo', (req, res) => {
    const file = trackingPhotoFile(db, uploads(), parseId(req));
    if (!file) throw new HttpError(404, 'No photo for this order');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(file);
  });

  r.delete('/:id/tracking-photo', (req, res) => {
    const id = parseId(req);
    removeTrackingPhoto(db, uploads(), id);
    res.json(getOrder(db, id));
  });

  r.post('/:id/deliver', (req, res) => {
    const o = deliverOrder(db, parseId(req), 'app');
    void runOrderJob(db, opts.woo);
    res.json(o);
  });

  r.post('/:id/exception', (req, res) => {
    const { exception, note } = parse(z.object({ exception: z.enum(['ndr', 'rto']).nullable(), note: text() }), req.body);
    res.json(setException(db, parseId(req), exception, note, 'app'));
  });

  r.post('/:id/confirm-payment', (req, res) => {
    const o = confirmPayment(db, parseId(req), 'app');
    void runOrderJob(db, opts.woo);
    res.json(o);
  });

  r.post('/:id/move', (req, res) => {
    const { stage } = parse(z.object({ stage: z.enum(['new', 'packing', 'shipped', 'delivered']) }), req.body);
    const o = moveOrder(db, parseId(req), stage, 'app');
    void runOrderJob(db, opts.woo);
    res.json(o);
  });

  r.post('/:id/cancel', (req, res) => {
    const { note } = parse(z.object({ note: text() }), req.body ?? {});
    const o = cancelOrder(db, parseId(req), note, 'app');
    void runOrderJob(db, opts.woo);
    res.json(o);
  });

  return r;
}

/** Numbers for the phone home screen. */
export function homeStats(db: Db): HomeStats {
  const n = (sql: string, ...p: string[]) => (db.prepare(sql).get(...p) as { n: number }).n;
  const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
  return {
    orders_new: n("SELECT COUNT(*) AS n FROM orders WHERE stage IN ('new', 'packing')"),
    orders_payment_pending: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'new' AND payment_status = 'pending'"),
    orders_shipped: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'shipped'"),
    orders_exceptions: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'shipped' AND exception IS NOT NULL"),
    inventory_alerts: stockAlerts(db).length,
    batches_open: n("SELECT COUNT(*) AS n FROM production_batches WHERE status NOT IN ('ready', 'cancelled')"),
    leads_new_week: n('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?', week),
    wa_unread: n('SELECT COUNT(DISTINCT phone) AS n FROM wa_inbound WHERE read_at IS NULL'),
  };
}

/** Public courier webhook. The token in the path is the only credential, so it is compared in constant time. */
export function logisticsWebhook(db: Db, secret: string) {
  const r = express.Router();
  const expected = Buffer.from(webhookToken(secret));
  const keepRaw = (req: express.Request, _res: unknown, buf: Buffer) => {
    (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
  };
  r.post('/:token', express.json({ limit: '100kb', verify: keepRaw }), express.urlencoded({ extended: false, limit: '100kb', verify: keepRaw }), (req, res) => {
    const got = Buffer.from(String(req.params.token));
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    // Kept with the update so a signature scheme can be checked later. Never cookies or credentials.
    const headers = Object.fromEntries(
      Object.entries(req.headers)
        .filter(([k]) => !/^(cookie|authorization|x-forwarded-|x-real-ip|cf-|true-client-ip)/i.test(k))
        .map(([k, v]) => [k, String(v).slice(0, 300)]),
    );
    const raw = (req as express.Request & { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0);
    headers['x-app-signature-check'] = nimbusSignature(raw, req.headers['x-nimbus-signature'], process.env.NIMBUSPOST_WEBHOOK_SECRET);
    const out = handleLogisticsWebhook(db, req.body, headers);
    // Couriers retry on errors, so always answer 200 once the token is right.
    res.json({ ok: true, ...out });
  });
  return r;
}

/**
 * Checks Nimbuspost's x-nimbus-signature against the webhook signing secret. Their format isn't
 * published, so the usual HMAC-SHA256 forms are tried and the one that matches is recorded.
 */
export function nimbusSignature(raw: Buffer, header: string | string[] | undefined, secret: string | undefined): string {
  const sig = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!sig) return 'none';
  if (!secret) return 'unchecked: no secret set';
  const mac = crypto.createHmac('sha256', secret).update(raw);
  const digest = mac.digest();
  const given = sig.replace(/^sha256=/i, '');
  const forms: [string, string][] = [
    ['hex', digest.toString('hex')],
    ['base64', digest.toString('base64')],
    ['base64url', digest.toString('base64url')],
  ];
  for (const [name, want] of forms) {
    const a = Buffer.from(given);
    const b = Buffer.from(want);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return `valid (${name})`;
  }
  return `no match (signature ${given.length} chars, ${/^[0-9a-f]+$/i.test(given) ? 'hex' : 'other'})`;
}

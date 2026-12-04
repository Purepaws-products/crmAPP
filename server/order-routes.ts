// /api/orders/* (signed in) and the public courier webhook /hooks/logistics/:token.
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { getSetting, type Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import {
  cancelOrder,
  confirmPayment,
  createOfflineOrder,
  deliverOrder,
  getOrder,
  goLive,
  handleLogisticsWebhook,
  listOrders,
  moveOrder,
  setException,
  shipOrder,
  shipPlan,
  updateTracking,
  webhookToken,
  whatsappEnabled,
} from './orders.ts';
import { runOrderJob, wooWriteState } from './order-sync.ts';
import { inventoryAlerts } from './inventory.ts';
import { computeSales, listAllOrders } from './sales.ts';
import type { WooConfig } from './woocommerce.ts';
import { httpZohoSource, requireZoho, runZohoSync, zohoStatus, type ZohoConfig, type ZohoSource } from './zoho.ts';
import { AUTO_DELIVER_HOURS, COURIERS, OFFLINE_CHANNELS, ORDER_CHANNELS, ORDER_SCOPES, ORDER_STAGES, PAYMENT_STATUSES, type HomeStats, type OrderSettings } from '../shared/orders.ts';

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
    .union([z.url('Enter a full link starting with https://').max(500), z.literal(''), z.null()])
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
  payment_status: z.enum(PAYMENT_STATUSES).refine((p) => p !== 'refunded', 'Pick a payment status'),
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

  r.get('/sales', (_req, res) => {
    res.json(computeSales(db));
  });

  r.get('/settings', (_req, res) => {
    const write = wooWriteState(db);
    const settings: OrderSettings = {
      webhook_url: opts.publicUrl ? `${opts.publicUrl.replace(/\/+$/, '')}/hooks/logistics/${webhookToken(opts.secret)}` : null,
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
    const { stage } = parse(z.object({ stage: z.enum(['new', 'shipped', 'delivered']) }), req.body);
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
    orders_new: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'new'"),
    orders_payment_pending: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'new' AND payment_status = 'pending'"),
    orders_shipped: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'shipped'"),
    orders_exceptions: n("SELECT COUNT(*) AS n FROM orders WHERE stage = 'shipped' AND exception IS NOT NULL"),
    inventory_alerts: inventoryAlerts(db).length,
    batches_open: n("SELECT COUNT(*) AS n FROM production_batches WHERE status NOT IN ('ready', 'cancelled')"),
    leads_new_week: n('SELECT COUNT(*) AS n FROM leads WHERE created_at >= ?', week),
    wa_unread: n('SELECT COUNT(DISTINCT phone) AS n FROM wa_inbound WHERE read_at IS NULL'),
  };
}

/** Public courier webhook. The token in the path is the only credential, so it is compared in constant time. */
export function logisticsWebhook(db: Db, secret: string) {
  const r = express.Router();
  const expected = Buffer.from(webhookToken(secret));
  r.post('/:token', express.json({ limit: '100kb' }), express.urlencoded({ extended: false, limit: '100kb' }), (req, res) => {
    const got = Buffer.from(String(req.params.token));
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const out = handleLogisticsWebhook(db, req.body);
    // Couriers retry on errors, so always answer 200 once the token is right.
    res.json({ ok: true, ...out });
  });
  return r;
}

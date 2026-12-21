import express from 'express';
import { z } from 'zod';
import { setSetting, type Db } from './db.ts';
import { assistantLog, tryAssistant, type AssistantCaller } from './wa-assistant.ts';
import { claudeProblem } from './claude-errors.ts';
import { HttpError, parse } from './http.ts';
import {
  audienceOf,
  createBroadcast,
  getContact,
  getThread,
  listChats,
  markChatRead,
  queueReply,
  submitTemplates,
  waWebhookToken,
  httpTransport,
  listBroadcasts,
  listContacts,
  listMessages,
  refreshTemplates,
  saveWaSettings,
  sendDue,
  setAutomation,
  setOptIn,
  templatePayload,
  waConfigFromEnv,
  waStatus,
  WaError,
  type WaTransport,
} from './whatsapp.ts';
import { REPLY_WINDOW_HOURS, WA_AUDIENCES, WA_AUTOMATIONS, WA_TEMPLATES } from '../shared/whatsapp.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import type { Fetcher } from './woocommerce.ts';
import {
  fetchStoreProducts,
  httpShopApi,
  refreshShipping,
  rememberStoreIds,
  requestPayment,
  saveShopSettings,
  sendCatalog,
  shopOn,
  shopStatus,
  syncCatalog,
  type ShopApi,
  type StoreProduct,
} from './wa-shop.ts';

export interface WaRouteOptions {
  publicUrl?: string | null;
  secret: string;
  /** Why automatic sending can't run (no app password), or null. */
  blocked: string | null;
  /** For tests. */
  transport?: WaTransport;
  shopApi?: ShopApi;
  storeProducts?: () => Promise<StoreProduct[]>;
  /** WooCommerce (read-only) for the store's delivery charges. */
  wooFetcher?: Fetcher | null;
  /** Claude for the reply assistant's "try it" box; null without an API key. */
  assistantCaller?: AssistantCaller | null;
}

export function whatsappRouter(db: Db, opts: WaRouteOptions) {
  const r = express.Router();
  const transport = () => {
    if (opts.transport) return opts.transport;
    const { cfg, missing } = waConfigFromEnv();
    if (!cfg) throw new HttpError(400, `Connect WhatsApp first. Missing on the server: ${missing.join(', ')}.`);
    return httpTransport(cfg);
  };
  const shopApi = () => {
    if (opts.shopApi) return opts.shopApi;
    const { cfg, missing } = waConfigFromEnv();
    if (!cfg) throw new HttpError(400, `Connect WhatsApp first. Missing on the server: ${missing.join(', ')}.`);
    return httpShopApi(cfg);
  };
  const status = () => waStatus(db, opts);
  const asHttp = (err: unknown) => (err instanceof WaError ? new HttpError(502, err.message) : err);

  // ---------- the WhatsApp shop ----------

  r.get('/shop', (_req, res) => {
    res.json(shopStatus(db));
  });

  r.put('/shop', (req, res) => {
    const b = parse(
      z.object({
        catalog_id: z.string().trim().regex(/^\d{5,30}$/, 'The catalog ID is a long number from Commerce Manager').nullish(),
        pay_config: z.string().trim().max(60).nullish(),
        on: z.boolean().optional(),
      }),
      req.body,
    );
    saveShopSettings(db, b);
    res.json(shopStatus(db));
  });

  r.post('/shop/sync', async (_req, res) => {
    const storeUrl = process.env.WOO_URL?.trim();
    if (!opts.storeProducts && !storeUrl) throw new HttpError(400, 'Set WOO_URL on the server so product photos can be read from the website.');
    try {
      const products = await (opts.storeProducts ? opts.storeProducts() : fetchStoreProducts(storeUrl!));
      await syncCatalog(db, shopApi(), products);
    } catch (err) {
      throw asHttp(err);
    }
    res.json(shopStatus(db));
  });

  r.post('/shop/shipping', async (_req, res) => {
    if (!opts.wooFetcher) throw new HttpError(400, 'Connect the online store first (WOO_URL and its key).');
    // Also the store's product ids, which the Facebook for WooCommerce catalog uses.
    const storeUrl = process.env.WOO_URL?.trim();
    if (opts.storeProducts || storeUrl)
      rememberStoreIds(db, await (opts.storeProducts ? opts.storeProducts() : fetchStoreProducts(storeUrl!)).catch(() => [] as StoreProduct[]));
    const rules = await refreshShipping(db, opts.wooFetcher);
    if (rules.error) throw new HttpError(502, rules.error);
    res.json(shopStatus(db));
  });

  r.post('/shop/show', async (_req, res) => {
    try {
      await shopApi().showShop();
    } catch (err) {
      throw asHttp(err);
    }
    res.json({ ok: true });
  });

  r.post('/chats/:phone/shop', async (req, res) => {
    const phone = normalizeIndianPhone(String(req.params.phone));
    if (!phone) throw new HttpError(400, 'That is not a valid Indian mobile number.');
    if (!shopOn(db)) throw new HttpError(400, 'Switch the WhatsApp shop on first, in WhatsApp settings.');
    const last = getContact(db, phone)?.last_inbound_at;
    if (!last || Date.now() - new Date(last).getTime() > REPLY_WINDOW_HOURS * 3_600_000)
      throw new HttpError(400, "It's been more than 24 hours since they last wrote, so WhatsApp won't deliver the shop link. Ask them to message you first.");
    sendCatalog(db, phone);
    await sendDue(db, transport()).catch(() => undefined);
    res.json(getThread(db, phone));
  });

  r.post('/carts/:id/pay', async (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    requestPayment(db, id);
    await sendDue(db, transport()).catch(() => undefined);
    res.json(shopStatus(db));
  });

  r.get('/status', (_req, res) => {
    res.json(status());
  });

  r.put('/automations/:name', (req, res) => {
    const name = parse(z.enum(WA_AUTOMATIONS), req.params.name);
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    setAutomation(db, name, on);
    res.json(status());
  });

  r.put('/settings', (req, res) => {
    saveWaSettings(
      db,
      parse(
        z.object({
          payment_reminder_hours: z.number().min(1).max(48).optional(),
          lead_followup_hours: z.number().min(0).max(48).optional(),
          reorder_days: z.number().int().min(7).max(365).optional(),
          assistant_notes: z.string().max(6000).optional(),
          contact_phone: z
            .string()
            .trim()
            .refine((v) => /^\+?[\d\s-]{10,16}$/.test(v) && v.replace(/\D/g, '').length >= 10, 'Enter a phone number, for example +91 99959 60088')
            .optional(),
          contact_email: z.string().trim().email('Enter an email address').optional(),
        }),
        req.body,
      ),
    );
    res.json(status());
  });

  r.post('/templates/refresh', async (_req, res) => {
    try {
      await refreshTemplates(db, transport());
    } catch (err) {
      throw asHttp(err);
    }
    res.json(status());
  });

  r.post('/webhook/register', async (_req, res) => {
    const url = status().webhook_url;
    if (!url) throw new HttpError(400, 'Set PUBLIC_URL on the server first, so the app knows its own address.');
    try {
      await transport().setWebhook(url, waWebhookToken(opts.secret));
    } catch (err) {
      throw asHttp(err);
    }
    res.json({ ok: true });
  });

  r.post('/templates/submit', async (_req, res) => {
    let results;
    try {
      results = await submitTemplates(db, transport());
    } catch (err) {
      throw asHttp(err);
    }
    res.json({ results, status: status() });
  });

  // ---------- inbox ----------

  /** What the assistant would answer, without sending: for trying it from settings. */
  r.post('/assistant/try', async (req, res) => {
    if (!opts.assistantCaller) throw new HttpError(400, 'The reply assistant needs a Claude API key (ANTHROPIC_API_KEY) on the server.');
    const { message, phone } = parse(z.object({ message: z.string().min(1).max(1000), phone: z.string().max(20).nullable().optional() }), req.body);
    const p = phone ? normalizeIndianPhone(phone) : null;
    if (phone && !p) throw new HttpError(400, 'That is not a valid Indian mobile number.');
    try {
      res.json(await tryAssistant(db, opts.assistantCaller, message, p));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `The assistant couldn't answer: ${claudeProblem(err) ?? (err instanceof Error ? err.message : String(err))}`);
    }
  });

  /** The reply assistant's latest answers. */
  r.get('/assistant', (_req, res) => {
    res.json(assistantLog(db));
  });

  /** Copying paid WhatsApp orders to the website: on unless switched off. */
  r.put('/shop/store-push', (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    setSetting(db, 'wa_woo_push', on ? '1' : '0');
    res.json(shopStatus(db));
  });

  r.get('/chats', (req, res) => {
    const { search } = parse(z.object({ search: z.string().max(100).optional() }), req.query);
    res.json(listChats(db, search));
  });

  r.get('/chats/:phone', (req, res) => {
    const t = getThread(db, String(req.params.phone));
    if (!t) throw new HttpError(404, 'Conversation not found');
    res.json(t);
  });

  r.post('/chats/:phone/read', (req, res) => {
    markChatRead(db, String(req.params.phone));
    res.json({ ok: true });
  });

  r.post('/chats/:phone/reply', async (req, res) => {
    const { text } = parse(z.object({ text: z.string().min(1).max(4096) }), req.body);
    queueReply(db, String(req.params.phone), text);
    // Send now rather than on the next 30-second run.
    await sendDue(db, transport()).catch(() => undefined);
    res.json(getThread(db, String(req.params.phone)));
  });

  r.get('/media/:id', async (req, res) => {
    const id = String(req.params.id);
    if (!db.prepare('SELECT 1 FROM wa_inbound WHERE media_id = ?').get(id)) throw new HttpError(404, 'File not found');
    try {
      const m = await transport().media(id);
      res.set('content-type', m.mime).set('cache-control', 'private, max-age=86400').send(Buffer.from(m.data));
    } catch (err) {
      throw asHttp(err);
    }
  });

  /** Send one template right now to a number, with sample values: to check the setup. */
  r.post('/test', async (req, res) => {
    const { phone, template } = parse(z.object({ phone: z.string().min(10).max(20), template: z.string().min(1).max(100) }), req.body);
    const c = getContact(db, phone);
    if (!c) throw new HttpError(400, 'That is not a valid Indian mobile number.');
    const spec = WA_TEMPLATES.find((t) => t.name === template);
    const cached = status().templates.find((t) => t.name === template && t.status === 'approved');
    if (!cached) throw new HttpError(400, `${template} isn't approved in WhatsApp yet.`);
    const params = spec?.sample ?? Array.from({ length: cached.variables }, (_, i) => `Sample ${i + 1}`);
    try {
      const { id } = await transport().send(templatePayload(c.phone, template, params, cached.language));
      res.json({ ok: true, id });
    } catch (err) {
      throw asHttp(err);
    }
  });

  /** Send whatever is due now instead of waiting for the next run. */
  r.post('/run', async (_req, res) => {
    res.json(await sendDue(db, transport()));
  });

  r.get('/messages', (req, res) => {
    const q = parse(z.object({ status: z.string().max(20).optional() }), req.query);
    res.json(listMessages(db, q));
  });

  r.get('/contacts', (req, res) => {
    const { filter } = parse(z.object({ filter: z.enum(['opted_in', 'opted_out']).default('opted_in') }), req.query);
    res.json(listContacts(db, filter));
  });

  r.get('/contact', (req, res) => {
    const { phone } = parse(z.object({ phone: z.string().max(30) }), req.query);
    res.json(getContact(db, phone));
  });

  r.put('/contact', (req, res) => {
    const b = parse(z.object({ phone: z.string().max(30), name: z.string().max(200).nullish(), opt_in: z.boolean() }), req.body);
    res.json(setOptIn(db, b.phone, b.opt_in, b.name ?? null));
  });

  r.get('/audience', (req, res) => {
    const q = parse(z.object({ audience: z.enum(WA_AUDIENCES), days: z.coerce.number().int().min(7).max(730).optional() }), req.query);
    res.json({ count: audienceOf(db, q.audience, q.days).length });
  });

  r.get('/broadcasts', (_req, res) => {
    res.json(listBroadcasts(db));
  });

  r.post('/broadcasts', (req, res) => {
    const input = parse(
      z.object({
        template: z.string().min(1).max(200),
        language: z.string().min(2).max(20),
        params: z.array(z.union([z.object({ type: z.literal('first_name') }), z.object({ type: z.literal('text'), value: z.string().max(500) })])).max(10),
        audience: z.enum(WA_AUDIENCES),
        days: z.number().int().min(7).max(730).optional(),
      }),
      req.body,
    );
    res.status(201).json(createBroadcast(db, input));
  });

  return r;
}

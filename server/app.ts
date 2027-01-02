import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { HttpError, parse, parseId } from './http.ts';
import { getSetting, type Db } from './db.ts';
import { authConfigFromEnv, authRoutes, requireAuth, type AuthConfig } from './auth.ts';
import { httpFetcher, runSync, syncStatus, type Fetcher, type WooConfig } from './woocommerce.ts';
import { handleShopWebhook, type ShopApi, type StoreProduct } from './wa-shop.ts';
import { computeAnalytics } from './analytics.ts';
import { emailConfigFromEnv, missingEmailSettings, resendSender, SendError, verifyUnsubscribeToken, type EmailConfig, type Sender } from './email.ts';
import {
  createWorkflow,
  deleteWorkflow,
  emailStatus,
  getWorkflow,
  getWorkflowDetail,
  isRunning,
  listWorkflows,
  removeEnrollment,
  renderStep,
  runWorkflows,
  sendTest,
  setWorkflowStatus,
  templateSettings,
  unsubscribeLead,
  updateWorkflow,
} from './workflows.ts';
import { unsubscribePage } from './unsubscribe-page.ts';
import { connectorRouter } from './connector.ts';
import { erpRouter } from './erp-routes.ts';
import { homeStats, logisticsWebhook, ordersRouter } from './order-routes.ts';
import { trackingRouter } from './tracking.ts';
import { shippingProvidersFromEnv, type ShippingProvider } from './shipping-sync.ts';
import { zohoConfigFromEnv, type ZohoConfig, type ZohoSource } from './zoho.ts';
import { queueLeadFollowup, waWebhook, type WaTransport } from './whatsapp.ts';
import { whatsappRouter } from './whatsapp-routes.ts';
import { claudeAssistantCaller, type AssistantCaller } from './wa-assistant.ts';
import { claudeSocialCaller, socialWebhook, type SocialCaller } from './social-chat.ts';
import { socialRouter } from './social-routes.ts';
import { botRouter } from './bot-routes.ts';
import { nudgeWhatsAppBot } from './chatbot.ts';
import { marketingRouter } from './marketing-routes.ts';
import { accountsRouter } from './acc-routes.ts';
import type { MetaGet, MetaPost } from './meta-ads.ts';
import type { GoogleMutate, GooglePost, GoogleSearch } from './google-ads.ts';
import type { AnalysisCaller } from './marketing-analysis.ts';
import { contentRouter } from './content-routes.ts';
import { runnerRouter } from './content-video-routes.ts';
import { claudeProblem } from './claude-errors.ts';
import { areaOf, clearResolved, listErrors, logError, openErrorCount, resolveError } from './error-log.ts';
import { imageServicesFromEnv, type ImageService } from './content-images.ts';
import { contentDir, mediaHandler } from './content.ts';
import { httpGraph, socialConfigFromEnv, type Graph } from './content-publish.ts';
import { claudeContentCaller, type ContentCaller } from './content-ai.ts';
import {
  SORT_COLUMNS,
  addActivity,
  createLead,
  deleteLead,
  getLead,
  getLeadWithActivities,
  listLeads,
  listOwners,
  updateLead,
} from './repository.ts';
import { MANUAL_ACTIVITY_TYPES, SOURCES, STAGES, WORKFLOW_AUDIENCES } from '../shared/domain.ts';

// ---------- validation ----------

const optionalText = z
  .string()
  .trim()
  .max(2000)
  .nullish()
  .transform((v) => (v ? v : null));

const leadSchema = z.object({
  first_name: z.string().trim().min(1, 'First name is required').max(100),
  last_name: z.string().trim().min(1, 'Last name is required').max(100),
  email: z.email('Enter a valid email address').trim().max(200),
  phone: optionalText,
  company: z.string().trim().min(1, 'Company is required').max(200),
  title: optionalText,
  source: z.enum(SOURCES),
  stage: z.enum(STAGES).default('new'),
  value: z.coerce.number().min(0, 'Value cannot be negative').max(1_000_000_000).default(0),
  owner: z.string().trim().min(1, 'Owner is required').max(100),
  notes: optionalText,
  expected_close_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
    .nullish()
    .or(z.literal(''))
    .transform((v) => (v ? v : null)),
});

const leadPatchSchema = leadSchema.partial().refine((p) => Object.keys(p).length > 0, 'No fields to update');

const listQuerySchema = z.object({
  search: z.string().trim().max(200).optional(),
  stage: z.enum(STAGES).optional(),
  source: z.enum(SOURCES).optional(),
  owner: z.string().max(100).optional(),
  sort: z.enum(SORT_COLUMNS).optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

const activitySchema = z.object({
  type: z.enum(MANUAL_ACTIVITY_TYPES),
  description: z.string().trim().min(1, 'Description is required').max(2000),
});


const workflowStepSchema = z.object({
  delay_days: z.coerce.number().int().min(0, "Can't be negative").max(365, 'At most 365 days'),
  subject: z.string().trim().min(1, 'Subject is required').max(200),
  body: z.string().trim().min(1, 'Write the email').max(10_000),
  button_label: z
    .string()
    .trim()
    .max(40)
    .nullish()
    .transform((v) => (v ? v : null)),
});

const workflowSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  description: optionalText,
  audience: z.enum(WORKFLOW_AUDIENCES),
  inactive_days: z.coerce.number().int().min(1, 'At least 1 day').max(3650),
  steps: z.array(workflowStepSchema).min(1, 'Add at least one email').max(10, 'At most 10 emails'),
});

const testEmailSchema = z.object({
  position: z.coerce.number().int().min(0),
  to: z.email('Enter a valid email address').trim(),
  first_name: z.string().trim().max(100).optional(),
});

const previewSchema = z.object({
  step: workflowStepSchema.pick({ subject: true, body: true, button_label: true }),
  first_name: z.string().trim().max(100).optional(),
  workflow_id: z.number().int().positive().nullish(),
});

// ---------- app ----------

import { businessRouter } from './business-routes.ts';
import { insightsRouter } from './insights-routes.ts';
import { shopWebhook, stopMailRouter } from './recovery.ts';
import { resendWebhook } from './resend-hook.ts';
import { guardSender } from './suppression.ts';
import { outreachRouter } from './prospect-routes.ts';
import { currentBalances } from './ad-balance.ts';

export interface AppOptions {
  staticDir?: string;
  auth?: AuthConfig;
  woo?: WooConfig | null;
  /** Test hook: replaces the HTTP client used to reach the store. */
  wooFetcher?: Fetcher;
  /** Require a team password before importing customer data. On unless ALLOW_SYNC_WITHOUT_PASSWORD=true. */
  requirePasswordForSync?: boolean;
  /** Resend settings for workflow emails; null turns sending off. Defaults to the environment. */
  email?: EmailConfig | null;
  /** Test hook: replaces the Resend client. */
  emailSender?: Sender;
  /** Database file, for backups. */
  dbFile?: string | null;
  /** Where uploaded bills are stored. Defaults to an uploads folder next to the database file. */
  uploadsDir?: string | null;
  /** Test hook: replaces the WhatsApp API client. */
  waTransport?: WaTransport;
  /** Test hooks for the WhatsApp shop. */
  waShopApi?: ShopApi;
  storeProducts?: () => Promise<StoreProduct[]>;
  /** Shiprocket / Nimbuspost connections; defaults to the environment. */
  shipping?: ShippingProvider[];
  /** Zoho Books settings; defaults to the environment. */
  zoho?: { cfg: ZohoConfig | null; missing: string[] } | null;
  /** Test hook: replaces the Zoho Books HTTP client. */
  zohoSource?: ZohoSource;
  /** Test hooks for the Meta ads connection. */
  metaGet?: MetaGet;
  metaEnv?: NodeJS.ProcessEnv;
  /** Test hook: replaces the call to Claude for written ad analysis. */
  analysisCaller?: AnalysisCaller;
  /** The WhatsApp reply assistant (for tests). */
  assistantCaller?: AssistantCaller | null;
  /** The Instagram and Facebook reply assistant (for tests). */
  socialCaller?: SocialCaller | null;
  /** Test hooks: Meta writes (customer lists) and the ads report's email sender. */
  metaPost?: MetaPost;
  /** Test hook: Google Ads queries. */
  googleSearch?: GoogleSearch;
  /** Test hook: Google Ads changes. */
  googleMutate?: GoogleMutate;
  googlePost?: GooglePost;
  adsReportSender?: Sender | null;
  /** Test hooks for the content studio: Meta Graph client, Claude, the store fetch and the public address. */
  contentGraph?: Graph | null;
  contentCaller?: ContentCaller | null;
  contentFetch?: typeof fetch;
  publicUrl?: string | null;
  /** For tests; otherwise CONNECTOR_PASSWORD. */
  connectorPassword?: string | null;
  /** Image services for the content studio (tests pass fakes). */
  contentImages?: ImageService[];
}

export function createApp(db: Db, opts: AppOptions = {}) {
  const auth = opts.auth ?? authConfigFromEnv();
  const woo = opts.woo ?? null;
  const syncBlocked =
    (opts.requirePasswordForSync ?? process.env.ALLOW_SYNC_WITHOUT_PASSWORD !== 'true') && !auth.password
      ? 'Set a team password (APP_PASSWORD) before importing customer data.'
      : null;

  const email = opts.email === undefined ? emailConfigFromEnv() : opts.email;
  const rawSender = opts.emailSender ?? (email ? resendSender(email) : null);
  const sender = rawSender && guardSender(db, rawSender); // never to bounced or erased addresses
  const emailBlocked = syncBlocked ? 'Set a team password (APP_PASSWORD) before emailing customers.' : null;
  const missingEmail = email ? [] : missingEmailSettings();
  const requireEmail = () => {
    if (!email || !sender)
      throw new HttpError(400, `Connect Resend first. Missing on the server: ${missingEmail.join(', ') || 'email settings'}.`);
    if (emailBlocked) throw new HttpError(403, emailBlocked);
    return { email, sender };
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Hostinger's proxy: needed for secure cookies and client IPs
  // Basic hardening for every response: no framing (clickjacking), no MIME sniffing, no full
  // URLs (with tracking codes) leaking to other sites, HTTPS only once a browser has seen it.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
  });
  // WhatsApp delivery statuses and replies. Before the JSON parser: it reads the raw body itself.
  app.use('/hooks/wa', waWebhook(db, auth.secret, undefined, (body, fresh) => {
    handleShopWebhook(db, body, new Date(), fresh);
    nudgeWhatsAppBot(); // the chat menu answers within a second or two
  }));
  // Courier status updates (Shiprocket, Nimbuspost ...). Neutral path; the secret token is the credential.
  // Before the JSON parser: it keeps the raw body to check Nimbuspost's signature.
  // Instagram and Facebook Messenger messages. Before the JSON parser, like WhatsApp.
  app.use('/hooks/social', socialWebhook(db, auth.secret));
  app.use('/hooks/logistics', logisticsWebhook(db, auth.secret));
  // What visitors do on the store, from the CRM's WordPress plugin.
  app.use('/hooks/shop', shopWebhook(db, auth.secret));
  // Bounces and spam complaints from the email service.
  app.use('/hooks/resend', resendWebhook(db, process.env.RESEND_WEBHOOK_SECRET?.trim() || null));
  app.use('/stop-mail', stopMailRouter(db, auth.secret));
  // The Claude app connector (/mcp and its sign-in). Off until a separate password of 12+ characters is set.
  const connectorPassword = opts.connectorPassword !== undefined ? opts.connectorPassword : process.env.CONNECTOR_PASSWORD?.trim() || null;
  if (connectorPassword && connectorPassword.length >= 12)
    app.use(connectorRouter(db, { password: connectorPassword, secret: auth.secret, publicUrl: opts.publicUrl !== undefined ? opts.publicUrl : process.env.PUBLIC_URL?.replace(/\/+$/, '') || null }));
  app.use(express.json({ limit: '200kb' }));

  // Public unsubscribe page, linked from every workflow email. GET only shows a confirmation so that
  // link scanners can't unsubscribe anyone; POST (the button, or a mail app's one-click) does it.
  app.get('/unsubscribe', (req, res) => {
    const leadId = verifyUnsubscribeToken(req.query.t, auth.secret);
    res.type('html').send(unsubscribePage(req.query.t === 'test' ? 'test' : leadId ? 'confirm' : 'invalid', String(req.query.t ?? '')));
  });
  app.post('/unsubscribe', express.urlencoded({ extended: false, limit: '2kb' }), (req, res) => {
    const leadId = verifyUnsubscribeToken(req.query.t ?? req.body?.t, auth.secret);
    if (!leadId) {
      res.status(400).type('html').send(unsubscribePage('invalid', ''));
      return;
    }
    unsubscribeLead(db, leadId);
    res.type('html').send(unsubscribePage('done', ''));
  });


  // Customers' tracking pages (/t/<code>): public, private by their random code.
  const uploadsDir = opts.uploadsDir ?? (opts.dbFile && opts.dbFile !== ':memory:' ? path.join(path.dirname(opts.dbFile), 'uploads') : null);
  if (uploadsDir) app.use('/t', trackingRouter(db, uploadsDir));
  // Rendered content-studio images: public, private by their random name, for Instagram and WhatsApp to fetch.
  if (uploadsDir) app.get('/m/:file', mediaHandler(db, contentDir(uploadsDir)));
  const shipping = opts.shipping ?? (syncBlocked ? [] : shippingProvidersFromEnv());

  const api = express.Router();

  api.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const authHandlers = authRoutes(auth);
  api.get('/auth/me', authHandlers.me);
  api.post('/auth/login', authHandlers.login);
  api.post('/auth/logout', authHandlers.logout);

  // The PC helper for Auto video: its own key, not the team password.
  if (uploadsDir) api.use('/runner', runnerRouter(db, { dir: () => contentDir(uploadsDir) }));

  // Everything below needs a signed-in session when a password is configured.
  api.use(requireAuth(auth));

  api.get('/meta', (_req, res) => {
    res.json({
      stages: STAGES,
      sources: SOURCES,
      owners: listOwners(db),
      currency: process.env.CURRENCY || getSetting(db, 'currency') || 'USD',
    });
  });

  api.get('/integrations/woocommerce', (_req, res) => {
    res.json(syncStatus(db, woo, syncBlocked));
  });

  api.post('/integrations/woocommerce/sync', async (_req, res) => {
    if (!woo) throw new HttpError(400, 'The online store is not connected. Set WOO_URL, WOO_CONSUMER_KEY and WOO_CONSUMER_SECRET.');
    if (syncBlocked) throw new HttpError(403, syncBlocked);
    await runSync(db, woo, opts.wooFetcher);
    res.json(syncStatus(db, woo, syncBlocked));
  });

  api.get('/leads', (req, res) => {
    const filters = parse(listQuerySchema, req.query);
    res.json(listLeads(db, filters));
  });

  api.post('/leads', (req, res) => {
    const input = parse(leadSchema, req.body);
    const lead = createLead(db, input);
    queueLeadFollowup(db, lead);
    res.status(201).json(lead);
  });

  api.get('/leads/:id', (req, res) => {
    const lead = getLeadWithActivities(db, parseId(req));
    if (!lead) throw new HttpError(404, 'Lead not found');
    res.json(lead);
  });

  api.patch('/leads/:id', (req, res) => {
    const id = parseId(req);
    const patch = parse(leadPatchSchema, req.body);
    const lead = updateLead(db, id, patch);
    if (!lead) throw new HttpError(404, 'Lead not found');
    res.json(lead);
  });

  api.delete('/leads/:id', (req, res) => {
    if (!deleteLead(db, parseId(req))) throw new HttpError(404, 'Lead not found');
    res.status(204).end();
  });

  api.post('/leads/:id/activities', (req, res) => {
    const id = parseId(req);
    if (!getLead(db, id)) throw new HttpError(404, 'Lead not found');
    const { type, description } = parse(activitySchema, req.body);
    res.status(201).json(addActivity(db, id, type, description));
  });

  api.post('/leads/:id/unsubscribe', (req, res) => {
    const id = parseId(req);
    if (!unsubscribeLead(db, id)) throw new HttpError(404, 'Lead not found');
    res.json(getLead(db, id));
  });

  // ---------- workflows ----------

  api.get('/email/status', (_req, res) => {
    res.json(emailStatus(db, email, missingEmail, emailBlocked));
  });

  api.post('/email/run', async (_req, res) => {
    const { email: cfg, sender: send } = requireEmail();
    if (!isRunning()) {
      // Sending can take a while (one email every ~0.6s). Answer quickly; the page polls the status.
      const run = runWorkflows(db, cfg, send, auth.secret);
      await Promise.race([run, new Promise((r) => setTimeout(r, 4000))]);
    }
    res.json(emailStatus(db, email, missingEmail, emailBlocked));
  });

  api.get('/workflows', (_req, res) => {
    res.json(listWorkflows(db));
  });

  api.post('/workflows', (req, res) => {
    res.status(201).json(createWorkflow(db, parse(workflowSchema, req.body)));
  });

  api.get('/workflows/:id', (req, res) => {
    const wf = getWorkflowDetail(db, parseId(req));
    if (!wf) throw new HttpError(404, 'Workflow not found');
    res.json(wf);
  });

  api.put('/workflows/:id', (req, res) => {
    const wf = updateWorkflow(db, parseId(req), parse(workflowSchema, req.body));
    if (!wf) throw new HttpError(404, 'Workflow not found');
    res.json(wf);
  });

  api.post('/workflows/:id/status', (req, res) => {
    const id = parseId(req);
    const { status } = parse(z.object({ status: z.enum(['active', 'paused']) }), req.body);
    if (!getWorkflow(db, id)) throw new HttpError(404, 'Workflow not found');
    if (status === 'active') requireEmail();
    res.json(setWorkflowStatus(db, id, status));
  });

  api.delete('/workflows/:id', (req, res) => {
    if (!deleteWorkflow(db, parseId(req))) throw new HttpError(404, 'Workflow not found');
    res.status(204).end();
  });

  api.post('/workflows/:id/enrollments/:eid/remove', (req, res) => {
    if (!removeEnrollment(db, parseId(req), parseId(req, 'eid')))
      throw new HttpError(404, 'That person is no longer in this workflow');
    res.status(204).end();
  });

  // Renders an email (saved or still being edited) exactly as it will be sent.
  api.post('/email/preview', (req, res) => {
    const { step, first_name, workflow_id } = parse(previewSchema, req.body);
    const msg = renderStep(templateSettings(email), workflow_id ?? 0, step, first_name || 'Asha', '#unsubscribe');
    res.json({ subject: msg.subject, html: msg.html });
  });

  api.post('/workflows/:id/test', async (req, res) => {
    const id = parseId(req);
    const { email: cfg, sender: send } = requireEmail();
    const { position, to, first_name } = parse(testEmailSchema, req.body);
    try {
      const sent = await sendTest(db, cfg, send, id, position, to, first_name || 'there');
      if (!sent) throw new HttpError(404, 'Email not found. Save the workflow first.');
    } catch (err) {
      if (err instanceof SendError) throw new HttpError(502, `Resend couldn't send it: ${err.message}`);
      throw err;
    }
    res.json({ ok: true });
  });

  api.get('/analytics', (_req, res) => {
    res.json(computeAnalytics(db));
  });

  api.use(
    '/orders',
    ordersRouter(db, { woo: syncBlocked ? null : woo, secret: auth.secret, publicUrl: process.env.PUBLIC_URL || null, uploadsDir, shipping,
      reader: opts.contentCaller !== undefined ? opts.contentCaller : process.env.ANTHROPIC_API_KEY?.trim() ? claudeContentCaller(process.env.ANTHROPIC_API_KEY.trim()) : null, emailReady: !!email && !emailBlocked, zoho: { ...(opts.zoho ?? zohoConfigFromEnv()), blocked: syncBlocked, source: opts.zohoSource } }),
  );
  api.use('/whatsapp', whatsappRouter(db, { secret: auth.secret, publicUrl: process.env.PUBLIC_URL || null, blocked: syncBlocked, transport: opts.waTransport, shopApi: opts.waShopApi, storeProducts: opts.storeProducts,
    wooFetcher: opts.wooFetcher ?? (woo && !syncBlocked ? httpFetcher(woo) : null),
    assistantCaller: opts.assistantCaller !== undefined ? opts.assistantCaller : process.env.ANTHROPIC_API_KEY?.trim() ? claudeAssistantCaller(process.env.ANTHROPIC_API_KEY.trim()) : null }));
  api.use('/bot', botRouter(db));
  api.use('/social', socialRouter(db, { secret: auth.secret, publicUrl: process.env.PUBLIC_URL || null, blocked: syncBlocked,
    caller: opts.socialCaller !== undefined ? opts.socialCaller : process.env.ANTHROPIC_API_KEY?.trim() ? claudeSocialCaller(process.env.ANTHROPIC_API_KEY.trim()) : null }));
  api.get('/home', (_req, res) => {
    res.json(homeStats(db));
  });

  api.use('/erp', erpRouter(db, opts.dbFile ?? null, uploadsDir));
  api.use('/accounts', accountsRouter(db, uploadsDir));
  const social = socialConfigFromEnv();
  api.use('/content', contentRouter(db, {
    uploadsDir,
    storeUrl: woo?.url ?? process.env.WOO_URL?.replace(/\/+$/, '') ?? null,
    caller: opts.contentCaller,
    fetchImpl: opts.contentFetch,
    images: opts.contentImages ?? imageServicesFromEnv(),
    deps: {
      reviewRequired: opts.contentCaller !== undefined ? !!opts.contentCaller : !!process.env.ANTHROPIC_API_KEY?.trim(),
      graph: opts.contentGraph !== undefined ? opts.contentGraph : social.token && !syncBlocked ? httpGraph(social.base, social.token) : null,
      publicUrl: opts.publicUrl !== undefined ? opts.publicUrl : process.env.PUBLIC_URL?.replace(/\/+$/, '') || null,
    },
  }));
  api.use('/outreach', outreachRouter(db, {
    env: opts.metaEnv,
    caller: opts.contentCaller !== undefined ? opts.contentCaller : process.env.ANTHROPIC_API_KEY?.trim() ? claudeContentCaller(process.env.ANTHROPIC_API_KEY.trim()) : null,
  }));
  api.use('/business', businessRouter(db, {
    sender: opts.adsReportSender ?? null,
    crmUrl: opts.publicUrl !== undefined ? opts.publicUrl : process.env.PUBLIC_URL?.replace(/\/+$/, '') || null,
    balances: () => currentBalances(db, { env: opts.metaEnv, metaGet: opts.metaGet, googleSearch: opts.googleSearch }),
  }));
  api.use('/insights', insightsRouter(db, { secret: auth.secret, publicUrl: opts.publicUrl !== undefined ? opts.publicUrl : process.env.PUBLIC_URL?.replace(/\/+$/, '') || null, uploadsDir }));
  api.use('/marketing', marketingRouter(db, { blocked: syncBlocked, metaGet: opts.metaGet, googleSearch: opts.googleSearch, googleMutate: opts.googleMutate, googlePost: opts.googlePost, env: opts.metaEnv, analysisCaller: opts.analysisCaller, metaPost: opts.metaPost, emailSender: opts.adsReportSender }));

  // The error log: problems kept for the owner to read and fix.
  api.get('/errors', (req, res) => {
    res.json({ open: openErrorCount(db), errors: listErrors(db, { open: req.query.open === '1' }) });
  });
  api.get('/errors/count', (_req, res) => {
    res.json({ open: openErrorCount(db) });
  });
  api.post('/errors/:id/resolve', (req, res) => {
    resolveError(db, req.params.id === 'all' ? 'all' : parseId(req));
    res.json({ ok: true });
  });
  api.delete('/errors/resolved', (_req, res) => {
    clearResolved(db);
    res.json({ ok: true });
  });

  api.use((_req, _res) => {
    throw new HttpError(404, 'Not found');
  });

  app.use('/api', api);

  // Serve the built web client in production.
  if (opts.staticDir && fs.existsSync(opts.staticDir)) {
    const indexHtml = path.join(opts.staticDir, 'index.html');
    app.use(express.static(opts.staticDir, { index: false, maxAge: '1h' }));
    // The staff stock app: same client, with its own name, icon and manifest so phones can add it to the home screen.
    let stockHtml: string | null = null;
    app.get(['/stock', '/stock/{*splat}'], (_req, res) => {
      stockHtml ??= stockPage(fs.readFileSync(indexHtml, 'utf8'));
      res.type('html').set('cache-control', 'no-cache').send(stockHtml);
    });
    app.get('/{*splat}', (_req, res) => res.sendFile(indexHtml));
  }

  /** The page in the CRM an API path belongs to, so an error log entry can link there. */
  const pageOf = (url: string) => {
    const g = /^\/api\/marketing\/google\/tests\/(\d+)/.exec(url);
    if (g) return `/marketing/google-tests/${g[1]}`;
    const m = /^\/api\/marketing\/tests\/(\d+)/.exec(url);
    if (m) return `/marketing/tests/${m[1]}`;
    const top = /^\/api\/(\w+)/.exec(url)?.[1];
    return top && ['orders', 'whatsapp', 'social', 'content', 'accounts', 'marketing'].includes(top) ? `/${top}` : null;
  };
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      // Refusals from Google, Meta and other services (5xx) go in the error log; form mistakes (4xx) don't.
      if (err.status >= 500)
        logError(db, { area: areaOf(req.originalUrl), title: `${req.method} ${req.originalUrl.split('?')[0]}`, message: err.message, details: err.details, link: pageOf(req.originalUrl) });
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Malformed JSON body' });
      return;
    }
    process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
    logError(db, {
      area: areaOf(req.originalUrl),
      title: `${req.method} ${req.originalUrl.split('?')[0]}`,
      message: err instanceof Error ? err.message : String(err),
      details: err instanceof Error ? { stack: err.stack?.split('\n').slice(0, 8), ...((err as { info?: object }).info ?? {}) } : undefined,
      link: pageOf(req.originalUrl),
    });
    const claude = claudeProblem(err);
    if (claude) {
      res.status(502).json({ error: claude });
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

/** index.html dressed as the "KJ Stock" home-screen app. */
export function stockPage(html: string) {
  const head = [
    '<link rel="manifest" href="/stock.webmanifest" />',
    '<link rel="apple-touch-icon" href="/stock-180.png" />',
    '<meta name="mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-capable" content="yes" />',
    '<meta name="apple-mobile-web-app-title" content="KJ Stock" />',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black" />',
  ].join('\n    ');
  return html.replace(/<title>[^<]*<\/title>/, '<title>KJ Stock</title>').replace('</head>', `    ${head}\n  </head>`);
}

import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getSetting, type Db } from './db.ts';
import { authConfigFromEnv, authRoutes, requireAuth, type AuthConfig } from './auth.ts';
import { runSync, syncStatus, type Fetcher, type WooConfig } from './woocommerce.ts';
import { computeAnalytics } from './analytics.ts';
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
import { MANUAL_ACTIVITY_TYPES, SOURCES, STAGES } from '../shared/domain.ts';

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

const idSchema = z.coerce.number().int().positive();

class HttpError extends Error {
  status: number;
  details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function parse<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(400, 'Validation failed', z.flattenError(result.error as z.ZodError<Record<string, unknown>>));
  }
  return result.data;
}

const parseId = (req: Request) => {
  const r = idSchema.safeParse(req.params.id);
  if (!r.success) throw new HttpError(400, 'Invalid id');
  return r.data;
};

// ---------- app ----------

export interface AppOptions {
  staticDir?: string;
  auth?: AuthConfig;
  woo?: WooConfig | null;
  /** Test hook: replaces the HTTP client used to reach the store. */
  wooFetcher?: Fetcher;
  /** Require a team password before importing customer data. On unless ALLOW_SYNC_WITHOUT_PASSWORD=true. */
  requirePasswordForSync?: boolean;
}

export function createApp(db: Db, opts: AppOptions = {}) {
  const auth = opts.auth ?? authConfigFromEnv();
  const woo = opts.woo ?? null;
  const syncBlocked =
    (opts.requirePasswordForSync ?? process.env.ALLOW_SYNC_WITHOUT_PASSWORD !== 'true') && !auth.password
      ? 'Set a team password (APP_PASSWORD) before importing customer data.'
      : null;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // behind Hostinger's proxy: needed for secure cookies and client IPs
  app.use(express.json({ limit: '100kb' }));

  const api = express.Router();

  api.get('/health', (_req, res) => {
    res.json({ ok: true });
  });

  const authHandlers = authRoutes(auth);
  api.get('/auth/me', authHandlers.me);
  api.post('/auth/login', authHandlers.login);
  api.post('/auth/logout', authHandlers.logout);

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
    res.status(201).json(createLead(db, input));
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

  api.get('/analytics', (_req, res) => {
    res.json(computeAnalytics(db));
  });

  api.use((_req, _res) => {
    throw new HttpError(404, 'Not found');
  });

  app.use('/api', api);

  // Serve the built web client in production.
  if (opts.staticDir && fs.existsSync(opts.staticDir)) {
    const indexHtml = path.join(opts.staticDir, 'index.html');
    app.use(express.static(opts.staticDir, { index: false, maxAge: '1h' }));
    app.get('/{*splat}', (_req, res) => res.sendFile(indexHtml));
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message, details: err.details });
      return;
    }
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({ error: 'Malformed JSON body' });
      return;
    }
    console.error(err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

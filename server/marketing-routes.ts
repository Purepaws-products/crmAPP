import express from 'express';
import { audienceProfile, audienceText, stateName, syncAudience } from './audience.ts';
import { AD_GENDERS } from '../shared/audience.ts';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse } from './http.ts';
import { analysisReady, claudeCaller, writeAnalysis, type AnalysisCaller } from './marketing-analysis.ts';
import { marketingOverview, marketingSettings, saveMarketingSettings, setCampaignCoupon } from './marketing.ts';
import { googleInsights, googleInsightsText, syncGoogleInsights } from './google-insights.ts';
import {
  addGoogleAd,
  createGoogleTest,
  changeGoogleBudget,
  createInGoogle,
  deleteGoogleTest,
  getGoogleTest,
  googleStates,
  googleTestSuggestions,
  listGoogleActions,
  listGoogleTests,
  pauseGoogleAd,
  removeGoogleAd,
  runGoogleAutopilot,
  setGoogleAutopilot,
  startGoogleTest,
  stopGoogleTest,
  syncGoogleTests,
  updateGoogleAd,
  updateGoogleTest,
  uploadGoogleImage,
} from './google-tests.ts';
import { GOOGLE_INCOMES, GOOGLE_LIMITS, GOOGLE_MAX_CPC, type GoogleIncome } from '../shared/google-tests.ts';
import { blockSearches, confirmPurchase, draftFromPlan, googlePlan, setAreaTier } from './google-plan.ts';
import { AREA_TIERS } from '../shared/google-plan.ts';
import { adAnalytics } from './ad-analytics.ts';
import { audienceIntel, claudeIdeas, ideaList, incomeMap, performance } from './ad-intel.ts';
import { claudeContentCaller, type ContentCaller } from './content-ai.ts';
import { GRAINS } from '../shared/ad-intel.ts';
import { GoogleAdsError, googleAdsConfigFromEnv, googleAdsStatus, googleSyncRunning, httpGoogleMutate, httpGooglePost, httpGoogleSearch, syncGoogleAds, type GoogleMutate, type GooglePost, type GoogleSearch } from './google-ads.ts';
import { googleBalance, metaBalance, setGoogleBalance } from './ad-balance.ts';
import { MetaAdsError, httpMetaGet, httpMetaPost, metaAdsConfigFromEnv, metaAdsStatus, metaSyncRunning, syncMetaAds, type MetaGet, type MetaPost } from './meta-ads.ts';
import { REPORT_TEMPLATE, buildWeeklyReport, reportSettings, reportWeek, saveReportSettings, sendReport } from './ads-report.ts';
import { audienceStatus, createLookalike, sendAudience } from './meta-audiences.ts';
import { googleAudienceStatus, sendGoogleAudience } from './google-audiences.ts';
import { emailConfigFromEnv, resendSender, type Sender } from './email.ts';
import { cachedTemplates, waConfigFromEnv } from './whatsapp.ts';
import { addVariant, createInMeta, createTest, deleteTest, getTest, listActions, listTests, metaAssets, pauseVariant, removeVariant, runAutopilot, searchLocations, setAutopilot, startTest, stopTest, updateTest, updateVariant, uploadImage } from './ad-tests.ts';
import { MAX_DAILY_TOTAL, OPTIMIZE_FOR } from '../shared/ad-tests.ts';
import { AUDIENCE_KEYS, type AdReportStatus, type AudienceKey } from '../shared/marketing.ts';

export interface MarketingRouteOptions {
  /** Why syncing can't run (no app password), or null. */
  blocked: string | null;
  /** Test hooks. */
  metaGet?: MetaGet;
  /** Test hook: Google Ads queries. */
  googleSearch?: GoogleSearch;
  /** Test hook: Google Ads changes. */
  googleMutate?: GoogleMutate;
  /** Test hook: other Google calls (customer list uploads). */
  googlePost?: GooglePost;
  metaPost?: MetaPost;
  env?: NodeJS.ProcessEnv;
  ideaCaller?: ContentCaller;
  analysisCaller?: AnalysisCaller;
  /** Email sender for the report; defaults to Resend from the environment. */
  emailSender?: Sender | null;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const period = z.object({ from: day, to: day });

export function marketingRouter(db: Db, opts: MarketingRouteOptions) {
  const r = express.Router();
  const env = opts.env ?? process.env;
  const meta = () => metaAdsConfigFromEnv(env);
  const status = () => {
    const { cfg, missing } = meta();
    return metaAdsStatus(db, cfg, missing);
  };
  const checkPeriod = ({ from, to }: { from: string; to: string }) => {
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (Date.parse(to) - Date.parse(from) > 800 * 86_400_000) throw new HttpError(400, 'Pick at most two years');
  };
  const ready = () => !!opts.analysisCaller || analysisReady(env);
  const google = () => googleAdsConfigFromEnv(env);
  const gStatus = () => {
    const { cfg, missing } = google();
    return googleAdsStatus(db, cfg, missing);
  };
  const overview = (from: string, to: string, platform: 'meta' | 'google' = 'meta') =>
    marketingOverview(db, from, to, platform === 'google' ? gStatus() : status(), { analysisReady: ready(), platform });

  r.get('/status', (_req, res) => {
    res.json(status());
  });

  // Money left in the ad accounts, to know when to add funds.
  r.get('/balances', async (req, res) => {
    const force = req.query.refresh === '1';
    const m = meta().cfg;
    const g = google().cfg;
    res.json([
      await metaBalance(db, m, m ? (opts.metaGet ?? httpMetaGet(m)) : null, new Date(), force),
      await googleBalance(db, !!g, g ? (opts.googleSearch ?? httpGoogleSearch(g)) : null, new Date(), force),
    ]);
  });
  r.post('/balances/google', (req, res) => {
    const { amount } = parse(z.object({ amount: z.number().min(0).max(10_000_000) }), req.body);
    setGoogleBalance(db, amount);
    res.json({ ok: true });
  });

  r.post('/meta/sync', async (_req, res) => {
    const { cfg, missing } = meta();
    if (!cfg) throw new HttpError(400, `Connect Meta ads first. Missing on the server: ${missing.join(', ')}.`);
    if (opts.blocked) throw new HttpError(403, opts.blocked);
    if (!metaSyncRunning()) {
      // The first sync reads up to two years and can take a while: answer quickly, the page polls the status.
      const run = syncMetaAds(db, cfg, opts.metaGet ?? httpMetaGet(cfg))
        .then(() => runAutopilot(db, opts.metaPost ?? httpMetaPost(cfg)))
        .then(() => syncAudience(db, cfg, opts.metaGet ?? httpMetaGet(cfg), { force: true }))
        .catch((err) => {
        if (!(err instanceof MetaAdsError)) console.error('Meta ads sync failed:', err);
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([run, new Promise((ok) => (timer = setTimeout(ok, 8000)))]);
      clearTimeout(timer);
    }
    res.json(status());
  });

  r.get('/analytics', (req, res) => {
    const p = parse(period, req.query);
    checkPeriod(p);
    res.json(adAnalytics(db, p.from, p.to, { meta: status(), google: gStatus() }));
  });

  r.get('/overview', (req, res) => {
    const p = parse(period.extend({ platform: z.enum(['meta', 'google']).default('meta') }), req.query);
    checkPeriod(p);
    res.json(overview(p.from, p.to, p.platform));
  });

  // ---------- Google Ads (read-only) ----------
  r.get('/google/status', (_req, res) => {
    res.json(gStatus());
  });
  r.post('/google/sync', async (_req, res) => {
    const { cfg, missing } = google();
    if (!cfg) throw new HttpError(400, `Connect Google Ads first. Missing on the server: ${missing.join(', ')}.`);
    if (opts.blocked) throw new HttpError(403, opts.blocked);
    if (!googleSyncRunning()) {
      const search = opts.googleSearch ?? httpGoogleSearch(cfg);
      const run = syncGoogleAds(db, cfg, search)
        .then(() => syncGoogleInsights(db, search, { force: true }))
        .then(() => syncGoogleTests(db, search))
        .then(() => runGoogleAutopilot(db, cfg, opts.googleMutate ?? httpGoogleMutate(cfg)))
        .catch((err) => {
        if (!(err instanceof GoogleAdsError)) console.error('Google ads sync failed:', err);
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([run, new Promise((ok) => (timer = setTimeout(ok, 8000)))]);
      clearTimeout(timer);
    }
    res.json(gStatus());
  });

  /** Google details: search terms, keywords, splits, search share and the setup check. */
  r.get('/google/insights', (_req, res) => {
    res.json(googleInsights(db));
  });

  // ---------- Insights: periods, audience, income map and test ideas ----------
  const both = () => ({ meta: status(), google: gStatus() });
  r.get('/intel/performance', (req, res) => {
    const { grain } = parse(z.object({ grain: z.enum(GRAINS).default('week') }), req.query);
    res.json(performance(db, grain, both()));
  });
  r.get('/intel/audience', (req, res) => {
    const { months } = parse(z.object({ months: z.coerce.number().int().min(0).max(36).default(12) }), req.query);
    res.json(audienceIntel(db, months));
  });
  r.get('/intel/map', (_req, res) => {
    res.json(incomeMap(db));
  });
  const ideaCaller = (): ContentCaller | null => opts.ideaCaller ?? (analysisReady(env) ? claudeContentCaller(env.ANTHROPIC_API_KEY!.trim()) : null);
  r.get('/intel/ideas', (_req, res) => {
    res.json(ideaList(db, both(), !!ideaCaller()));
  });
  r.post('/intel/ideas/claude', async (_req, res) => {
    const call = ideaCaller();
    if (!call) throw new HttpError(400, 'Add a Claude API key on the server (ANTHROPIC_API_KEY) to get ideas from Claude.');
    try {
      await claudeIdeas(db, call, both());
    } catch (err) {
      console.error('Claude test ideas failed:', err instanceof Error ? err.message : err);
      throw new HttpError(502, `Claude's ideas couldn't be written: ${err instanceof Error ? err.message : String(err)}`);
    }
    res.json(ideaList(db, both(), true));
  });
  /** States as Meta's own location keys, to fill a new test from an idea. */
  r.get('/intel/places', async (req, res) => {
    const states = String(req.query.states ?? '').split('|').filter(Boolean).slice(0, 8);
    if (!states.length) return void res.json([]);
    const { get } = metaWrite();
    const found = await meta502(() => Promise.all(states.map(async (n) => (await searchLocations(get, n)).find((l) => l.type === 'region' && stateName(l.name) === n))));
    res.json(found.filter(Boolean));
  });

  /** Who buys: ad results by age, gender and placement, and store orders by state. */
  r.get('/who-buys', (_req, res) => {
    res.json(audienceProfile(db));
  });

  r.get('/settings', (_req, res) => {
    res.json(marketingSettings(db));
  });

  r.put('/settings', (req, res) => {
    const s = parse(
      z.object({
        target_cpa: z.number().min(1, 'The goal must be at least ₹1').max(100000),
        product_cost_pct: z.number().min(0).max(100),
        packing_cost: z.number().min(0).max(100000),
        payment_fee_pct: z.number().min(0).max(20),
        free_ship_cost: z.number().min(0).max(100000),
      }),
      req.body,
    );
    saveMarketingSettings(db, s);
    res.json(s);
  });

  /** Gives a campaign its own discount code, so orders using it count for the campaign. */
  r.put('/campaigns/:id/coupon', (req, res) => {
    const { code, platform } = parse(z.object({ code: z.string().trim().max(60).nullable(), platform: z.enum(['meta', 'google']).default('meta') }), req.body);
    const id = String(req.params.id);
    if (!db.prepare("SELECT 1 FROM ad_objects WHERE platform = ? AND id = ? AND level = 'campaign'").get(platform, id)) throw new HttpError(404, 'No such campaign');
    if (code) {
      // One code, one campaign, across Meta and Google: otherwise an order would count twice.
      const taken = db.prepare('SELECT campaign_id FROM ad_coupons WHERE code = ? AND NOT (platform = ? AND campaign_id = ?)').get(code.toLowerCase(), platform, id);
      if (taken) throw new HttpError(409, 'That code is already given to another campaign. Each campaign needs its own code.');
    }
    setCampaignCoupon(db, id, code || null, platform);
    res.json({ ok: true });
  });

  // ---------- weekly report ----------

  const sender = (): Sender | null => {
    if (opts.emailSender !== undefined) return opts.emailSender;
    const e = emailConfigFromEnv();
    return e ? resendSender(e) : null;
  };
  const crmUrl = () => env.PUBLIC_URL?.replace(/\/+$/, '') || null;
  const reportStatus = (): AdReportStatus => ({
    ...reportSettings(db),
    email_ready: !!sender(),
    whatsapp_ready: !!waConfigFromEnv(env).cfg,
    whatsapp_template: (cachedTemplates(db) ?? []).find((t) => t.name === REPORT_TEMPLATE)?.status ?? null,
  });

  r.get('/report', (_req, res) => {
    res.json(reportStatus());
  });

  r.put('/report', (req, res) => {
    const s = parse(
      z.object({
        enabled: z.boolean(),
        emails: z.array(z.string().trim().email('Check the email address')).max(5),
        phones: z.array(z.string().trim().min(10, 'Check the WhatsApp number')).max(5),
        alerts: z.boolean(),
      }),
      req.body,
    );
    saveReportSettings(db, s);
    res.json(reportStatus());
  });

  /** Sends last week's report now, to check how it looks. */
  r.post('/report/test', async (_req, res) => {
    const s = reportSettings(db);
    if (!s.emails.length && !s.phones.length) throw new HttpError(400, 'Add an email address or WhatsApp number first.');
    const report = buildWeeklyReport(db, reportWeek(new Date()).monday, crmUrl());
    try {
      const sent = await sendReport(db, report, { sender: sender(), crmUrl: crmUrl() }, `test-${Date.now()}`);
      res.json({ sent, text: report.text });
    } catch (err) {
      throw new HttpError(502, `The report couldn't be sent: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // ---------- customer lists (Meta Custom Audiences) ----------

  const metaPost = () => {
    const { cfg } = meta();
    if (!cfg) throw new HttpError(400, 'Connect Meta ads first.');
    return { cfg, post: opts.metaPost ?? httpMetaPost(cfg) };
  };

  r.get('/audiences', (_req, res) => {
    res.json(audienceStatus(db));
  });

  r.post('/audiences/:key/send', async (req, res) => {
    const key = String(req.params.key) as AudienceKey;
    if (!AUDIENCE_KEYS.includes(key)) throw new HttpError(404, 'No such list');
    const { cfg, post } = metaPost();
    try {
      await sendAudience(db, cfg, post, key);
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
    res.json(audienceStatus(db));
  });

  r.post('/audiences/lookalike', async (_req, res) => {
    const { cfg, post } = metaPost();
    try {
      await createLookalike(db, cfg, post);
    } catch (err) {
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
    res.json(audienceStatus(db));
  });

  // ---------- creative tests (step 4) ----------

  const metaWrite = () => {
    const { cfg } = meta();
    if (!cfg) throw new HttpError(400, 'Connect Meta ads first.');
    if (opts.blocked) throw new HttpError(403, opts.blocked);
    return { cfg, post: opts.metaPost ?? httpMetaPost(cfg), get: opts.metaGet ?? httpMetaGet(cfg) };
  };
  const meta502 = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err instanceof Error ? err.message : String(err));
    }
  };
  const testId = (v: unknown) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new HttpError(404, 'No such test');
    return n;
  };
  const geo = z.object({ key: z.string().min(1), type: z.enum(['region', 'city', 'country']), name: z.string().min(1), radius_km: z.number().min(1).max(80).optional() });
  const testInput = z.object({
    name: z.string().trim().min(2, 'Name the test').max(80),
    daily_budget: z.number().min(1).max(MAX_DAILY_TOTAL),
    days: z.number().int().min(3, 'Run a test at least 3 days').max(30),
    start_date: day,
    age_min: z.number().int().min(18).max(65),
    age_max: z.number().int().min(18).max(65),
    locations: z.array(geo).max(25),
    gender: z.enum(AD_GENDERS).default('all'),
    optimize_for: z.enum(OPTIMIZE_FOR),
    page_id: z.string().min(1, 'Pick the Facebook page'),
    instagram_id: z.string().nullable(),
    // Empty until Meta shares the pixel with the ad account; needed before Create in Meta.
    pixel_id: z.string().max(40),
    link: z.string().url('Use the full shop link, starting https://'),
    coupon_code: z.string().trim().toLowerCase().max(60).nullable(),
  });
  const variantInput = z.object({
    label: z.string().trim().min(1, 'Name the creative').max(60),
    source: z.enum(['image', 'page_post', 'content']),
    image_hash: z.string().nullable(),
    image_url: z.string().nullable(),
    post_id: z
      .string()
      .trim()
      .nullable()
      .transform((s) => (s ? (/(\d+)_(\d+)/.exec(s)?.[0] ?? s) : null)),
    primary_text: z.string().trim().max(2000),
    content_post_id: z.number().int().positive().nullable().optional(),
    headline: z.string().trim().max(255),
    description: z.string().trim().max(255).nullable(),
    link: z.string().url().nullable(),
  });

  r.get('/meta/assets', async (_req, res) => {
    const { cfg, get } = metaWrite();
    res.json(await meta502(() => metaAssets(cfg, get)));
  });

  r.get('/meta/locations', async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (q.length < 2) return void res.json([]);
    const { get } = metaWrite();
    res.json(await meta502(() => searchLocations(get, q)));
  });

  /** The suggested audience as Meta's own location keys, ready for a new test. */
  r.get('/who-buys/places', async (_req, res) => {
    const states = audienceProfile(db).suggestion?.states ?? [];
    if (!states.length) return void res.json([]);
    const { get } = metaWrite();
    const found = await meta502(() => Promise.all(states.map(async (n) => (await searchLocations(get, n)).find((l) => l.type === 'region' && stateName(l.name) === n))));
    res.json(found.filter(Boolean));
  });

  /** An image for a creative, uploaded to the ad account's image library. */
  r.post('/meta/images', express.raw({ type: ['image/jpeg', 'image/png'], limit: '8mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Send a JPG or PNG image.');
    const { cfg, post } = metaWrite();
    res.json(await meta502(() => uploadImage(cfg, post, req.body as Buffer)));
  });

  r.get('/tests', (_req, res) => {
    res.json(listTests(db));
  });

  r.post('/tests', (req, res) => {
    const id = createTest(db, parse(testInput, req.body));
    res.status(201).json(getTest(db, id));
  });

  r.get('/tests/:id', (req, res) => {
    const t = getTest(db, testId(req.params.id));
    if (!t) throw new HttpError(404, 'No such test');
    res.json({ ...t, actions: listActions(db, t.id) });
  });

  r.put('/tests/:id', (req, res) => {
    const id = testId(req.params.id);
    updateTest(db, id, parse(testInput, req.body));
    res.json(getTest(db, id));
  });

  r.delete('/tests/:id', (req, res) => {
    deleteTest(db, testId(req.params.id));
    res.json({ ok: true });
  });

  r.post('/tests/:id/variants', (req, res) => {
    const id = testId(req.params.id);
    addVariant(db, id, parse(variantInput, req.body));
    res.status(201).json(getTest(db, id));
  });

  r.put('/tests/:id/variants/:variant', (req, res) => {
    const id = testId(req.params.id);
    updateVariant(db, id, Number(req.params.variant), parse(variantInput.pick({ label: true, primary_text: true, headline: true, description: true }), req.body));
    res.json(getTest(db, id));
  });

  r.delete('/tests/:id/variants/:variant', (req, res) => {
    const id = testId(req.params.id);
    removeVariant(db, id, Number(req.params.variant));
    res.json(getTest(db, id));
  });

  r.post('/tests/:id/create', async (req, res) => {
    const { cfg, post } = metaWrite();
    res.json(await createInMeta(db, cfg, post, testId(req.params.id)));
  });

  /** Starts spending: the page asks the owner to confirm the daily total first. */
  r.post('/tests/:id/start', async (req, res) => {
    const { post } = metaWrite();
    res.json(await startTest(db, post, testId(req.params.id)));
  });

  r.post('/tests/:id/stop', async (req, res) => {
    const { post } = metaWrite();
    res.json(await stopTest(db, post, testId(req.params.id)));
  });

  r.post('/tests/:id/variants/:variant/pause', async (req, res) => {
    const { pause } = parse(z.object({ pause: z.boolean() }), req.body);
    const { post } = metaWrite();
    res.json(await pauseVariant(db, post, testId(req.params.id), Number(req.params.variant), pause));
  });

  r.put('/tests/:id/autopilot', (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    res.json(setAutopilot(db, testId(req.params.id), on));
  });

  // ---------- Google creative tests ----------

  const googleWrite = () => {
    const { cfg } = google();
    if (!cfg) throw new HttpError(400, 'Connect Google Ads first.');
    if (opts.blocked) throw new HttpError(403, opts.blocked);
    return { cfg, mutate: opts.googleMutate ?? httpGoogleMutate(cfg), search: opts.googleSearch ?? httpGoogleSearch(cfg) };
  };
  const place = z.object({ id: z.string().regex(/^\d+$/), name: z.string().min(1) });
  const googleTestInput = z.object({
    name: z.string().trim().min(2, 'Name the test').max(80),
    kind: z.enum(['search', 'picture']).default('search'),
    logo_asset: z.string().regex(/^customers\/\d+\/assets\/\d+$/).nullable().default(null),
    logo_url: z.string().max(80_000).nullable().default(null),
    business_name: z.string().trim().max(GOOGLE_LIMITS.businessName).default('Kochin Jerky Company'),
    daily_budget: z.number().min(1).max(MAX_DAILY_TOTAL),
    max_cpc: z.number().min(1).max(GOOGLE_MAX_CPC),
    days: z.number().int().min(3, 'Run a test at least 3 days').max(30),
    start_date: day,
    locations: z.array(place).min(1, 'Pick where the ads show').max(40),
    age_min: z.number().int().min(18).max(65).default(18),
    age_max: z.number().int().min(18).max(65).default(65),
    gender: z.enum(AD_GENDERS).default('all'),
    keywords: z.array(z.string().max(GOOGLE_LIMITS.keyword)).max(GOOGLE_LIMITS.maxKeywords),
    link: z.string().url('Use the full shop link, starting https://'),
    coupon_code: z.string().trim().toLowerCase().max(60).nullable(),
    bidding: z.enum(['clicks', 'sales']).default('clicks'),
    target_cpa: z.number().min(1).max(5000).nullable().default(null),
    negatives: z.array(z.string().max(GOOGLE_LIMITS.keyword)).max(GOOGLE_LIMITS.maxNegatives).default([]),
    skip_incomes: z.array(z.enum(Object.keys(GOOGLE_INCOMES) as [GoogleIncome, ...GoogleIncome[]])).max(5, 'Leave at least one income group in').default([]),
  });
  const googleAdInput = z.object({
    label: z.string().trim().min(1, 'Name the ad').max(60),
    image_landscape: z.string().regex(/^customers\/\d+\/assets\/\d+$/).nullable().default(null),
    image_square: z.string().regex(/^customers\/\d+\/assets\/\d+$/).nullable().default(null),
    // A small preview (data URL) made in the browser.
    image_url: z.string().max(80_000).nullable().default(null),
    content_post_id: z.number().int().positive().nullable().default(null),
    headlines: z.array(z.string().max(60)).max(GOOGLE_LIMITS.maxHeadlines + 5),
    descriptions: z.array(z.string().max(180)).max(GOOGLE_LIMITS.maxDescriptions + 4),
    path1: z.string().max(30).nullable(),
    path2: z.string().max(30).nullable(),
    link: z.string().url().nullable(),
  });
  const googleTest = (id: unknown) => {
    const t = getGoogleTest(db, testId(id));
    if (!t) throw new HttpError(404, 'No such test');
    return t;
  };
  const withLog = (t: ReturnType<typeof googleTest>) => ({ ...t, actions: listGoogleActions(db, t.id) });

  // The planner: why Google isn't selling, who buys, and the settings the app picks (server/google-plan.ts).
  const plan = () => googlePlan(db, { connected: !!google().cfg });
  r.get('/google/plan', (_req, res) => {
    res.json(plan());
  });
  r.put('/google/plan/areas/:pincode', (req, res) => {
    const { pincode } = parse(z.object({ pincode: z.string().regex(/^[1-9]\d{5}$/, 'A pincode has 6 digits') }), req.params);
    setAreaTier(db, pincode, parse(z.object({ tier: z.enum(AREA_TIERS).nullable() }), req.body).tier);
    res.json(plan());
  });
  r.put('/google/plan/purchase', (req, res) => {
    confirmPurchase(db, parse(z.object({ on: z.boolean() }), req.body).on);
    res.json(plan());
  });
  r.post('/google/plan/draft', async (req, res) => {
    const change = parse(
      z.object({
        goal: z.enum(['sales', 'clicks']).optional(),
        where: z.enum(['india', 'states', 'pincodes']).optional(),
        daily_budget: z.number().min(1).max(MAX_DAILY_TOTAL).optional(),
        days: z.number().int().min(3).max(30).optional(),
      }),
      req.body,
    );
    const { search } = googleWrite();
    res.status(201).json(await meta502(() => draftFromPlan(db, search, change)));
  });
  r.post('/google/plan/block', async (req, res) => {
    const { terms } = parse(z.object({ terms: z.array(z.string().max(200)).min(1).max(200) }), req.body);
    const { cfg, mutate } = googleWrite();
    res.json({ ...(await blockSearches(db, cfg, mutate, terms)), plan: plan() });
  });

  r.get('/google/audiences', (_req, res) => {
    res.json(googleAudienceStatus(db));
  });
  r.post('/google/audiences/:key/send', async (req, res) => {
    const key = String(req.params.key) as AudienceKey;
    if (!AUDIENCE_KEYS.includes(key)) throw new HttpError(404, 'No such list');
    const { cfg, mutate } = googleWrite();
    await meta502(() => sendGoogleAudience(db, cfg, mutate, opts.googlePost ?? httpGooglePost(cfg), key));
    res.json(googleAudienceStatus(db));
  });

  /** A picture (already cut to size in the browser) added to Google's asset library. */
  r.post('/google/images', express.raw({ type: ['image/jpeg', 'image/png'], limit: '5mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, 'Send a JPG or PNG image.');
    const kind = z.enum(['landscape', 'square', 'logo']).parse(req.query.kind ?? 'square');
    const { mutate } = googleWrite();
    res.json(await meta502(() => uploadGoogleImage(mutate, req.body as Buffer, kind)));
  });

  r.get('/google/tests', (_req, res) => {
    res.json(listGoogleTests(db));
  });
  r.get('/google/tests/suggestions', (_req, res) => {
    res.json(googleTestSuggestions(db));
  });
  r.get('/google/places', async (_req, res) => {
    const { search } = googleWrite();
    res.json(await meta502(() => googleStates(db, search)));
  });
  r.post('/google/tests', (req, res) => {
    res.status(201).json(createGoogleTest(db, parse(googleTestInput, req.body)));
  });
  r.get('/google/tests/:id', (req, res) => {
    res.json(withLog(googleTest(req.params.id)));
  });
  r.put('/google/tests/:id', (req, res) => {
    res.json(updateGoogleTest(db, testId(req.params.id), parse(googleTestInput, req.body)));
  });
  r.delete('/google/tests/:id', (req, res) => {
    deleteGoogleTest(db, testId(req.params.id));
    res.json({ ok: true });
  });
  r.post('/google/tests/:id/ads', (req, res) => {
    res.json(addGoogleAd(db, testId(req.params.id), parse(googleAdInput, req.body)));
  });
  r.put('/google/tests/:id/ads/:ad', (req, res) => {
    res.json(updateGoogleAd(db, testId(req.params.id), Number(req.params.ad), parse(googleAdInput, req.body)));
  });
  r.delete('/google/tests/:id/ads/:ad', (req, res) => {
    res.json(removeGoogleAd(db, testId(req.params.id), Number(req.params.ad)));
  });
  r.post('/google/tests/:id/create', async (req, res) => {
    const { cfg, mutate } = googleWrite();
    res.json(withLog(await createInGoogle(db, cfg, mutate, testId(req.params.id))));
  });
  /** Starts spending: the page asks the owner to confirm the daily total first. */
  r.post('/google/tests/:id/start', async (req, res) => {
    const { cfg, mutate } = googleWrite();
    res.json(withLog(await startGoogleTest(db, cfg, mutate, testId(req.params.id))));
  });
  /** A test already in Google: new daily budget and click limit, changed in Google too. */
  r.post('/google/tests/:id/budget', async (req, res) => {
    const change = parse(z.object({ daily_budget: z.number().min(1).max(100000), max_cpc: z.number().min(1).max(1000) }), req.body);
    const { cfg, mutate, search } = googleWrite();
    res.json(withLog(await changeGoogleBudget(db, cfg, search, mutate, testId(req.params.id), change)));
  });
  r.post('/google/tests/:id/stop', async (req, res) => {
    const { cfg, mutate } = googleWrite();
    res.json(withLog(await stopGoogleTest(db, cfg, mutate, testId(req.params.id))));
  });
  r.post('/google/tests/:id/ads/:ad/pause', async (req, res) => {
    const { pause } = parse(z.object({ pause: z.boolean() }), req.body);
    const { cfg, mutate } = googleWrite();
    res.json(withLog(await pauseGoogleAd(db, cfg, mutate, testId(req.params.id), Number(req.params.ad), pause)));
  });
  r.put('/google/tests/:id/autopilot', (req, res) => {
    const { on } = parse(z.object({ on: z.boolean() }), req.body);
    res.json(withLog(setGoogleAutopilot(db, testId(req.params.id), on)));
  });

  r.get('/actions', (_req, res) => {
    res.json(listActions(db));
  });

  /** Asks Claude for a written read of the period's ads, and saves it. */
  r.post('/analysis', async (req, res) => {
    const p = parse(period.extend({ platform: z.enum(['meta', 'google']).default('meta') }), req.body);
    checkPeriod(p);
    const call = opts.analysisCaller ?? (analysisReady(env) ? claudeCaller(env.ANTHROPIC_API_KEY!.trim()) : null);
    if (!call) throw new HttpError(400, 'Add a Claude API key on the server (ANTHROPIC_API_KEY) to get written analysis.');
    try {
      const extra = p.platform === 'google' ? googleInsightsText(googleInsights(db)) : audienceText(audienceProfile(db));
      res.json(await writeAnalysis(db, overview(p.from, p.to, p.platform), call, new Date(), extra));
    } catch (err) {
      console.error('Ad analysis failed:', err instanceof Error ? err.message : err);
      throw new HttpError(502, `The analysis couldn't be written: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return r;
}

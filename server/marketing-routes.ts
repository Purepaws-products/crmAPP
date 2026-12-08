import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse } from './http.ts';
import { analysisReady, claudeCaller, writeAnalysis, type AnalysisCaller } from './marketing-analysis.ts';
import { marketingOverview, marketingSettings, saveMarketingSettings, setCampaignCoupon } from './marketing.ts';
import { MetaAdsError, httpMetaGet, metaAdsConfigFromEnv, metaAdsStatus, metaSyncRunning, syncMetaAds, type MetaGet } from './meta-ads.ts';

export interface MarketingRouteOptions {
  /** Why syncing can't run (no app password), or null. */
  blocked: string | null;
  /** Test hooks. */
  metaGet?: MetaGet;
  env?: NodeJS.ProcessEnv;
  analysisCaller?: AnalysisCaller;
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
  const overview = (from: string, to: string) => marketingOverview(db, from, to, status(), { analysisReady: ready() });

  r.get('/status', (_req, res) => {
    res.json(status());
  });

  r.post('/meta/sync', async (_req, res) => {
    const { cfg, missing } = meta();
    if (!cfg) throw new HttpError(400, `Connect Meta ads first. Missing on the server: ${missing.join(', ')}.`);
    if (opts.blocked) throw new HttpError(403, opts.blocked);
    if (!metaSyncRunning()) {
      // The first sync reads up to two years and can take a while: answer quickly, the page polls the status.
      const run = syncMetaAds(db, cfg, opts.metaGet ?? httpMetaGet(cfg)).catch((err) => {
        if (!(err instanceof MetaAdsError)) console.error('Meta ads sync failed:', err);
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([run, new Promise((ok) => (timer = setTimeout(ok, 8000)))]);
      clearTimeout(timer);
    }
    res.json(status());
  });

  r.get('/overview', (req, res) => {
    const p = parse(period, req.query);
    checkPeriod(p);
    res.json(overview(p.from, p.to));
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
    const { code } = parse(z.object({ code: z.string().trim().max(60).nullable() }), req.body);
    const id = String(req.params.id);
    if (!db.prepare("SELECT 1 FROM ad_objects WHERE platform = 'meta' AND id = ? AND level = 'campaign'").get(id)) throw new HttpError(404, 'No such campaign');
    if (code) {
      const taken = db.prepare("SELECT campaign_id FROM ad_coupons WHERE platform = 'meta' AND code = ? AND campaign_id != ?").get(code.toLowerCase(), id);
      if (taken) throw new HttpError(409, 'That code is already given to another campaign. Each campaign needs its own code.');
    }
    setCampaignCoupon(db, id, code || null);
    res.json({ ok: true });
  });

  /** Asks Claude for a written read of the period's ads, and saves it. */
  r.post('/analysis', async (req, res) => {
    const p = parse(period, req.body);
    checkPeriod(p);
    const call = opts.analysisCaller ?? (analysisReady(env) ? claudeCaller(env.ANTHROPIC_API_KEY!.trim()) : null);
    if (!call) throw new HttpError(400, 'Add a Claude API key on the server (ANTHROPIC_API_KEY) to get written analysis.');
    try {
      res.json(await writeAnalysis(db, overview(p.from, p.to), call));
    } catch (err) {
      console.error('Ad analysis failed:', err instanceof Error ? err.message : err);
      throw new HttpError(502, `The analysis couldn't be written: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return r;
}

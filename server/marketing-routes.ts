import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse } from './http.ts';
import { marketingOverview } from './marketing.ts';
import { MetaAdsError, httpMetaGet, metaAdsConfigFromEnv, metaAdsStatus, metaSyncRunning, syncMetaAds, type MetaGet } from './meta-ads.ts';

export interface MarketingRouteOptions {
  /** Why syncing can't run (no app password), or null. */
  blocked: string | null;
  /** Test hooks. */
  metaGet?: MetaGet;
  env?: NodeJS.ProcessEnv;
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

export function marketingRouter(db: Db, opts: MarketingRouteOptions) {
  const r = express.Router();
  const meta = () => metaAdsConfigFromEnv(opts.env);
  const status = () => {
    const { cfg, missing } = meta();
    return metaAdsStatus(db, cfg, missing);
  };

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
    const { from, to } = parse(z.object({ from: day, to: day }), req.query);
    if (from > to) throw new HttpError(400, 'The start date is after the end date');
    if (Date.parse(to) - Date.parse(from) > 800 * 86_400_000) throw new HttpError(400, 'Pick at most two years');
    res.json(marketingOverview(db, from, to, status()));
  });

  return r;
}

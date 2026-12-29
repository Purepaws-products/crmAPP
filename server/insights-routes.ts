// /api/insights: customer value, the website funnel, segments and competitor watching.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { parse } from './http.ts';
import { customerReport } from './customers.ts';
import { funnelReport } from './funnel.ts';
import { recoveryReport, saveRecoverySettings, shopToken } from './recovery.ts';

export interface InsightsDeps {
  secret: string;
  publicUrl: string | null;
}

export function insightsRouter(db: Db, deps: InsightsDeps) {
  const r = express.Router();

  const hook = () => (deps.publicUrl ? `${deps.publicUrl}/hooks/shop/${shopToken(deps.secret)}` : null);
  r.get('/funnel', (req, res) => {
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(180).default(30) }), req.query);
    res.json({ funnel: funnelReport(db, q.days, new Date(), hook()), recovery: recoveryReport(db) });
  });
  r.put('/recovery', (req, res) => {
    saveRecoverySettings(db, parse(z.object({ email_on: z.boolean().optional(), cart_hours: z.number().int().min(1).max(24).optional() }), req.body));
    res.json(recoveryReport(db));
  });

  r.get('/customers', (req, res) => {
    const q = parse(z.object({ shops: z.enum(['0', '1']).default('0') }), req.query);
    res.json(customerReport(db, { shops: q.shops === '1' }));
  });

  return r;
}

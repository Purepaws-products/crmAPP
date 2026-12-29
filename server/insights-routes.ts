// /api/insights: customer value, the website funnel, segments and competitor watching.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { parse } from './http.ts';
import { customerReport } from './customers.ts';

export function insightsRouter(db: Db) {
  const r = express.Router();

  r.get('/customers', (req, res) => {
    const q = parse(z.object({ shops: z.enum(['0', '1']).default('0') }), req.query);
    res.json(customerReport(db, { shops: q.shops === '1' }));
  });

  return r;
}

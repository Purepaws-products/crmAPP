// /api/insights: customer value, the website funnel, segments and competitor watching.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { parse } from './http.ts';
import { customerReport } from './customers.ts';
import { funnelReport } from './funnel.ts';
import { recoveryReport, saveRecoverySettings, shopToken } from './recovery.ts';
import { segmentReport, startCampaign } from './segments.ts';
import { erasePerson, exportPerson, previewErase } from './privacy.ts';
import { addProduct, addShop, checkProduct, competitorReport, readSoon, removeProduct, removeShop, setGrams, setShopGrams } from './competitors.ts';
import { overview } from './overview.ts';
import { SEGMENT_KEYS } from '../shared/segments.ts';

export interface InsightsDeps {
  secret: string;
  publicUrl: string | null;
  uploadsDir: string | null;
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

  r.get('/segments', (_req, res) => {
    res.json(segmentReport(db));
  });
  const campaign = z.object({
    name: z.string().trim().min(1).max(80),
    segment: z.enum(SEGMENT_KEYS),
    channel: z.enum(['whatsapp', 'email', 'ads']),
    holdout_pct: z.number().int().min(0).max(50),
    template: z.string().max(100).optional(),
    language: z.string().max(20).optional(),
    params: z.array(z.object({ type: z.enum(['first_name', 'text']), value: z.string().max(500) })).max(10).optional(),
    subject: z.string().max(200).optional(),
    body: z.string().max(5000).optional(),
    button_label: z.string().max(40).nullish(),
  });
  r.post('/segments', (req, res) => {
    startCampaign(db, parse(campaign, req.body));
    res.json(segmentReport(db));
  });

  // A customer asking for their data, or asking to be forgotten.
  const person = z.object({ lead_id: z.number().int().positive().optional(), email: z.string().max(200).optional(), phone: z.string().max(20).optional() });
  r.post('/privacy/export', (req, res) => {
    res.json(exportPerson(db, parse(person, req.body)));
  });
  r.post('/privacy/preview', (req, res) => {
    res.json(previewErase(db, parse(person, req.body)));
  });
  r.post('/privacy/erase', (req, res) => {
    res.json(erasePerson(db, parse(person.extend({ confirm: z.literal('ERASE') }), req.body), deps.uploadsDir));
  });

  r.get('/competitors', (_req, res) => {
    res.json(competitorReport(db));
  });
  const grams = z.number().positive().max(100_000);
  const id = z.object({ id: z.coerce.number().int().positive() });
  r.post('/competitors', async (req, res) => {
    await addProduct(db, parse(z.object({ name: z.string().trim().max(100), url: z.string().trim().url().max(1000), grams: grams.nullable() }), req.body));
    res.json(competitorReport(db));
  });
  r.post('/competitors/shops', async (req, res) => {
    await addShop(db, parse(z.object({ name: z.string().trim().max(100), url: z.string().trim().min(4).max(300) }), req.body));
    readSoon(db);
    res.json(competitorReport(db));
  });
  r.put('/competitors/shops/:id', (req, res) => {
    setShopGrams(db, parse(id, req.params).id, parse(z.object({ grams }), req.body).grams);
    res.json(competitorReport(db));
  });
  r.delete('/competitors/shops/:id', (req, res) => {
    removeShop(db, parse(id, req.params).id);
    res.json(competitorReport(db));
  });
  r.put('/competitors/:id', (req, res) => {
    setGrams(db, parse(id, req.params).id, parse(z.object({ grams: grams.nullable() }), req.body).grams);
    res.json(competitorReport(db));
  });
  r.post('/competitors/:id/check', async (req, res) => {
    await checkProduct(db, parse(id, req.params).id);
    res.json(competitorReport(db));
  });
  r.delete('/competitors/:id', (req, res) => {
    removeProduct(db, parse(id, req.params).id);
    res.json(competitorReport(db));
  });

  r.get('/overview', (_req, res) => {
    res.json(overview(db));
  });

  r.get('/customers', (req, res) => {
    const q = parse(z.object({ shops: z.enum(['0', '1']).default('0') }), req.query);
    res.json(customerReport(db, { shops: q.shops === '1' }));
  });

  return r;
}

// /api/business: the morning summary, profit per order, raw materials running out, and B2B shops.
import express from 'express';
import { z } from 'zod';
import { getSetting, type Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import { reportSettings } from './ads-report.ts';
import { cachedTemplates } from './whatsapp.ts';
import { buildSummary, runSummary, setSummaryOn, summaryOn, SUMMARY_TEMPLATE, type SummaryDeps } from './owner-summary.ts';
import { profitReport } from './profit.ts';
import { importCharges, setOrderCourierCost } from './courier-charges.ts';
import { healthReport } from './health.ts';
import { materialForecast, saveMaterialSettings } from './material-forecast.ts';
import { b2bRemindersOn, INVOICE_REMINDER_TEMPLATE, invoiceFromPriceList, listShops, priceListText, remindNow, saveShop, setB2bRemindersOn } from './b2b.ts';
import type { OwnerSummaryStatus } from '../shared/owner-summary.ts';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const approved = (db: Db, name: string) => (cachedTemplates(db) ?? []).some((t) => t.name === name && t.status === 'approved');

export function businessRouter(db: Db, deps: SummaryDeps) {
  const r = express.Router();

  // ---------- morning summary ----------
  const summaryStatus = async (): Promise<OwnerSummaryStatus> => {
    const s = reportSettings(db);
    return {
      on: summaryOn(db),
      phones: s.phones,
      emails: s.emails,
      last_sent: getSetting(db, 'owner_summary_last') || null,
      template_ok: approved(db, SUMMARY_TEMPLATE),
      preview: await buildSummary(db, await deps.balances().catch(() => [])),
    };
  };
  r.get('/summary', async (_req, res) => res.json(await summaryStatus()));
  r.put('/summary', async (req, res) => {
    setSummaryOn(db, parse(z.object({ on: z.boolean() }), req.body).on);
    res.json(await summaryStatus());
  });
  r.post('/summary/send', async (_req, res) => {
    const s = reportSettings(db);
    if (!s.phones.length && !s.emails.length) throw new HttpError(400, 'Add your WhatsApp number or email under Ads → Weekly report first.');
    await runSummary(db, deps, new Date(), true);
    res.json({ ok: true, to: [...s.phones, ...s.emails].length });
  });

  // ---------- profit per order ----------
  r.get('/profit', (req, res) => {
    const q = parse(z.object({ from: day, to: day }), req.query);
    if (q.from > q.to) throw new HttpError(400, 'The start date is after the end date');
    res.json(profitReport(db, q.from, q.to));
  });

  r.post('/courier-charges', (req, res) => {
    const b = parse(z.object({ text: z.string().min(1).max(180_000), save: z.boolean() }), req.body);
    res.json(importCharges(db, b.text, b.save));
  });
  r.put('/orders/:id/courier-cost', (req, res) => {
    const b = parse(z.object({ amount: z.number().min(0).max(100_000).nullable() }), req.body);
    setOrderCourierCost(db, parseId(req), b.amount);
    res.json({ ok: true });
  });

  r.get('/health', (_req, res) => res.json(healthReport(db)));

  // ---------- raw materials ----------
  r.get('/materials', (_req, res) => res.json(materialForecast(db)));
  r.put('/materials/settings', (req, res) => {
    saveMaterialSettings(db, parse(z.object({ lead_days: z.number().int().min(1).max(90), cover_days: z.number().int().min(7).max(180) }), req.body));
    res.json(materialForecast(db));
  });

  // ---------- B2B shops ----------
  r.get('/shops', (_req, res) => res.json({ shops: listShops(db), reminders_on: b2bRemindersOn(db), template_ok: approved(db, INVOICE_REMINDER_TEMPLATE) }));
  r.put('/shops/reminders', (req, res) => {
    setB2bRemindersOn(db, parse(z.object({ on: z.boolean() }), req.body).on);
    res.json({ ok: true });
  });
  r.put('/shops/:id', (req, res) => {
    const b = parse(
      z.object({
        credit_limit: z.number().min(0).max(100_000_000).nullable(),
        prices: z.record(z.string().max(40), z.number().min(0).max(1_000_000)),
        reminders: z.boolean(),
      }),
      req.body,
    );
    res.json(saveShop(db, parseId(req), b));
  });
  r.get('/shops/:id/price-list', (req, res) => res.json({ text: priceListText(db, parseId(req)) }));
  r.post('/shops/:id/invoice', (req, res) => {
    const b = parse(z.object({ date: day, qty: z.record(z.string().max(40), z.number().int().min(0).max(100_000)) }), req.body);
    res.status(201).json(invoiceFromPriceList(db, parseId(req), b.qty, b.date));
  });
  r.post('/invoices/:id/remind', (req, res) => {
    remindNow(db, parseId(req));
    res.json({ ok: true });
  });

  return r;
}

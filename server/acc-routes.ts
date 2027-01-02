// /api/accounts/* : ledger, chart of accounts, opening balances, period lock, audit trail. Behind requireAuth.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
import { sortPayee, statementView } from './acc-statement-view.ts';
import { autoCategorize, ensureBuiltinRules, ignoreLines, listRules, postLines, saveRule, setCategory, unpostLine } from './acc-rules.ts';
import { balanceSheet, cashFlow, profitAndLoss } from './acc-reports.ts';
import { autoMatch, matchLine, reconSummary, suggestMatches, unmatchLine } from './acc-recon.ts';
import { checkCreditLimit } from './b2b.ts';
import { addPayment, ageing, createDoc, getDoc, listDocs, listParties, saveParty, voidDoc, voidPayment } from './acc-docs.ts';
import { autopost, autopostFrom, setAutopostFrom } from './acc-autopost.ts';
import { addAttachment, attachmentFile, createExpense, listAttachments, listExpenses, MAX_RECEIPT_BYTES, voidExpense } from './acc-expenses.ts';
import { createAsset, depreciationSchedule, listAssets, postDepreciation } from './acc-assets.ts';
import { budgetFromLastYear, budgetVsActual, setBudgets } from './acc-budgets.ts';
import { bookCompositionTax, compositionRate, gstr4, setCompositionRate, tdsSummary } from './acc-tax.ts';
import { insights } from './acc-insights.ts';
import { matchTypedExpenses, moneyOverview, setRules, similarPayments, suggestRules, todayIST } from './money.ts';
import { buildReport, caPacket, reportPdf, reportSheet, tbReport } from './acc-exports.ts';
import { xlsx } from './file-writers.ts';
import { createBankAccount, importStatement, listBankAccounts, listBankLines, listStatements, MAX_STATEMENT_BYTES, statementFile } from './acc-bank.ts';
import {
  accountLedger,
  createAccount,
  ensureChart,
  getJournal,
  listAccounts,
  listAudit,
  listJournals,
  lockDate,
  postJournal,
  reverseJournal,
  setLockDate,
  setOpeningBalances,
  trialBalance,
  updateAccount,
  verifyAudit,
} from './accounts.ts';
import { ACCOUNT_SUBTYPES, BANK_LINE_STATUSES, ACCOUNT_TYPES, financialYear, type AccountsSettings } from '../shared/accounts.ts';

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31');
const optDay = day.nullish().or(z.literal('')).transform((v) => v || null);
const paise = z.number().int().min(0);
const ACTOR = 'owner'; // single shared sign-in; refine when per-user logins exist

const accountInput = z.object({
  code: z.string().trim().regex(/^[0-9A-Za-z-]{1,12}$/, 'Short code like 5730'),
  name: z.string().trim().min(1).max(120),
  type: z.enum(ACCOUNT_TYPES),
  subtype: z.enum(ACCOUNT_SUBTYPES),
});

const journalInput = z.object({
  date: day,
  narration: z.string().trim().max(500),
  lines: z
    .array(
      z.object({
        account_id: z.number().int().positive(),
        debit: paise,
        credit: paise,
        memo: z.string().trim().max(300).nullish(),
        party_id: z.number().int().positive().nullish(),
      }),
    )
    .min(2)
    .max(200),
});

export function accountsRouter(db: Db, uploadsDir: string | null) {
  ensureChart(db);
  ensureBuiltinRules(db);
  const r = express.Router();

  r.get('/settings', (_req, res) => {
    const s: AccountsSettings = { lock_date: lockDate(db), fy_start_month: 4, gst_scheme: 'composition', audit_ok: verifyAudit(db) };
    res.json(s);
  });
  r.put('/lock', (req, res) => {
    const { date } = parse(z.object({ date: optDay }), req.body);
    setLockDate(db, date, ACTOR);
    res.json({ lock_date: lockDate(db) });
  });

  r.get('/accounts', (_req, res) => res.json(listAccounts(db)));
  r.post('/accounts', (req, res) => res.status(201).json(createAccount(db, parse(accountInput, req.body), ACTOR)));
  r.patch('/accounts/:id', (req, res) =>
    res.json(updateAccount(db, parseId(req), parse(accountInput.partial().extend({ archived: z.boolean().optional() }), req.body), ACTOR)),
  );

  r.get('/journals', (req, res) => {
    const q = parse(
      z.object({ from: optDay, to: optDay, source: z.string().nullish(), q: z.string().nullish(), limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() }),
      req.query,
    );
    res.json(listJournals(db, q));
  });
  r.get('/journals/:id', (req, res) => res.json(getJournal(db, parseId(req))));
  r.post('/journals', (req, res) => res.status(201).json(postJournal(db, parse(journalInput, req.body), ACTOR)));
  r.post('/journals/:id/reverse', (req, res) => {
    const b = parse(z.object({ date: optDay, reason: z.string().trim().max(200).nullish() }), req.body ?? {});
    res.status(201).json(reverseJournal(db, parseId(req), ACTOR, b.date ?? undefined, b.reason ?? undefined));
  });

  r.get('/trial-balance', (req, res) => {
    const q = parse(z.object({ from: optDay, to: optDay }), req.query);
    res.json(trialBalance(db, q.to, q.from));
  });
  r.get('/ledger/:id', (req, res) => {
    const fy = financialYear(new Date().toISOString().slice(0, 10));
    const q = parse(z.object({ from: optDay, to: optDay }), req.query);
    res.json(accountLedger(db, parseId(req), q.from ?? fy.from, q.to ?? fy.to));
  });

  r.put('/opening', (req, res) => {
    const b = parse(z.object({ date: day, lines: z.array(z.object({ account_id: z.number().int().positive(), debit: paise, credit: paise })).max(500) }), req.body);
    res.json(setOpeningBalances(db, b.date, b.lines, ACTOR));
  });

  r.get('/audit', (req, res) => {
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() }), req.query);
    res.json(listAudit(db, q.limit, q.offset));
  });


  // ---------- bank accounts and statements ----------
  r.get('/banks', (_req, res) => res.json(listBankAccounts(db)));
  r.post('/banks', (req, res) => {
    const b = parse(z.object({ name: z.string().trim().min(1).max(80), bank: z.string(), number_last4: z.string().trim().regex(/^\d{4}$/).nullish() }), req.body);
    res.status(201).json(createBankAccount(db, b, ACTOR));
  });
  r.get('/banks/:id/statements', (req, res) => res.json(listStatements(db, parseId(req))));
  r.post('/banks/:id/statements', express.raw({ type: () => true, limit: MAX_STATEMENT_BYTES + 1024 }), async (req, res, next) => {
    try {
      if (!uploadsDir) throw new HttpError(503, 'File storage is not set up');
      const name = typeof req.query.name === 'string' ? req.query.name : null;
      const password = req.get('x-pdf-password') || undefined; // used once to open the PDF, never stored
      const result = await importStatement(db, uploadsDir, parseId(req), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name, password);
      res.status(201).json({ ...result, categorized: autoCategorize(db) });
    } catch (e) {
      next(e);
    }
  });
  r.get('/banks/:id/analysis', (req, res) => {
    const q = parse(z.object({ month: z.string().regex(/^(\d{4}-\d{2}|all)$/).optional() }), req.query);
    res.json(statementView(db, parseId(req), q.month ?? null, new Date().toISOString().slice(0, 10)));
  });
  r.post('/banks/:id/payee', (req, res) => {
    const b = parse(z.object({ name: z.string().min(1).max(200), direction: z.enum(['debit', 'credit']), account_id: z.number().int().positive() }), req.body);
    res.json(sortPayee(db, parseId(req), b, ACTOR));
  });
  r.get('/statements/:id/file', (req, res) => {
    if (!uploadsDir) throw new HttpError(503, 'File storage is not set up');
    const f = statementFile(db, uploadsDir, parseId(req));
    res.type(f.mime).attachment(f.name).sendFile(f.path);
  });
  r.get('/bank-lines', (req, res) => {
    const q = parse(
      z.object({
        bank_account_id: z.coerce.number().int().positive().optional(),
        status: z.enum(BANK_LINE_STATUSES).optional(),
        from: optDay, to: optDay, q: z.string().max(100).optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional(),
      }),
      req.query,
    );
    res.json(listBankLines(db, q));
  });

  // ---------- categorisation ----------
  const ids = z.array(z.number().int().positive()).min(1).max(2000);
  r.post('/bank-lines/auto', (_req, res) => res.json({ updated: autoCategorize(db) }));
  r.post('/bank-lines/categorize', (req, res) => {
    const b = parse(z.object({ ids, account_id: z.number().int().positive(), learn: z.boolean().default(true) }), req.body);
    res.json(setCategory(db, b.ids, b.account_id, b.learn, ACTOR));
  });
  r.post('/bank-lines/ignore', (req, res) => {
    const b = parse(z.object({ ids, ignore: z.boolean().default(true) }), req.body);
    res.json(ignoreLines(db, b.ids, b.ignore, ACTOR));
  });
  r.post('/bank-lines/post', (req, res) => {
    const b = parse(z.object({ ids: ids.optional(), bank_account_id: z.number().int().positive().optional() }), req.body);
    const list = b.ids ?? (db.prepare("SELECT id FROM acc_bank_lines WHERE status = 'categorized' AND (? IS NULL OR bank_account_id = ?)").all(b.bank_account_id ?? null, b.bank_account_id ?? null) as { id: number }[]).map((x) => x.id);
    const already = matchTypedExpenses(db, list, ACTOR); // typed in earlier: match, don't book again
    res.json({ ...(list.length ? postLines(db, list, ACTOR) : { posted: 0, errors: [] }), matched: already });
  });
  r.post('/bank-lines/:id/unpost', (req, res) => {
    unpostLine(db, parseId(req), ACTOR);
    res.status(204).end();
  });
  const ruleInput = z.object({
    pattern: z.string().trim().min(2).max(80),
    direction: z.enum(['any', 'debit', 'credit']),
    account_id: z.number().int().positive(),
    min_amount: z.number().int().min(0).nullish(),
    max_amount: z.number().int().min(0).nullish(),
    active: z.boolean().optional(),
  });
  r.get('/rules', (_req, res) => res.json(listRules(db)));
  r.post('/rules', (req, res) => (saveRule(db, parse(ruleInput, req.body), ACTOR), res.status(201).json(listRules(db))));
  r.put('/rules/:id', (req, res) => (saveRule(db, { ...parse(ruleInput, req.body), id: parseId(req) }, ACTOR), res.json(listRules(db))));

  // ---------- reports ----------
  const grain = z.enum(['week', 'month', 'quarter', 'year', 'total']).default('total');
  const range = () => {
    const fy = financialYear(new Date().toISOString().slice(0, 10));
    return z.object({ from: day.default(fy.from), to: day.default(fy.to), grain });
  };
  r.get('/reports/pl', (req, res) => {
    const q = parse(range(), req.query);
    res.json(profitAndLoss(db, q.from, q.to, q.grain));
  });
  r.get('/reports/bs', (req, res) => {
    const q = parse(range(), req.query);
    res.json(balanceSheet(db, q.to, q.grain, q.from));
  });
  r.get('/reports/tb', (req, res) => res.json(tbReport(db, parse(range(), req.query).to)));
  r.get('/reports/cf', (req, res) => {
    const q = parse(range(), req.query);
    res.json(cashFlow(db, q.from, q.to, q.grain));
  });

  // ---------- reconciliation ----------
  r.get('/banks/:id/recon', (req, res) => {
    const q = parse(z.object({ as_of: day.default(new Date().toISOString().slice(0, 10)) }), req.query);
    const id = parseId(req);
    res.json({ summary: reconSummary(db, id, q.as_of), suggestions: suggestMatches(db, id) });
  });
  r.post('/banks/:id/recon/auto', (req, res) => res.json({ matched: autoMatch(db, parseId(req), ACTOR) }));
  r.post('/bank-lines/:id/match', (req, res) => {
    const b = parse(z.object({ ledger_line_id: z.number().int().positive() }), req.body);
    matchLine(db, parseId(req), b.ledger_line_id, 'manual', ACTOR);
    res.status(204).end();
  });
  r.post('/bank-lines/:id/unmatch', (req, res) => {
    unmatchLine(db, parseId(req), ACTOR);
    res.status(204).end();
  });

  // ---------- parties, invoices, bills ----------
  const nul = (max: number) => z.string().trim().max(max).nullish().transform((v) => v || null);
  const partyInput = z.object({
    kind: z.enum(['customer', 'vendor', 'both']),
    name: z.string().trim().min(1).max(120),
    gstin: z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/, 'Check the GSTIN').nullish().or(z.literal('')).transform((v) => v || null),
    pan: z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'Check the PAN').nullish().or(z.literal('')).transform((v) => v || null),
    phone: nul(20), email: nul(120), state_code: nul(2), tds_section: nul(10), notes: nul(500),
  });
  r.get('/parties', (_req, res) => res.json(listParties(db)));
  r.post('/parties', (req, res) => res.status(201).json(saveParty(db, parse(partyInput, req.body), ACTOR)));
  r.put('/parties/:id', (req, res) => res.json(saveParty(db, parse(partyInput, req.body), ACTOR, parseId(req))));

  const docInput = z.object({
    kind: z.enum(['invoice', 'bill']),
    number: nul(40),
    party_id: z.number().int().positive(),
    date: day,
    due_date: optDay,
    notes: nul(500),
    lines: z.array(z.object({
      description: z.string().trim().min(1).max(200),
      hsn: z.string().trim().regex(/^\d{4,8}$/, 'HSN is 4 to 8 digits').nullish().or(z.literal('')).transform((v) => v || null),
      qty: z.number().positive(),
      rate: paise,
      gst_rate: z.number().min(0).max(28).optional(),
      account_id: z.number().int().positive(),
    })).min(1).max(100),
  });
  r.get('/docs', (req, res) => {
    const q = parse(z.object({ kind: z.enum(['invoice', 'bill']).optional(), party_id: z.coerce.number().int().positive().optional(), open: z.enum(['1', '0']).optional(), from: optDay, to: optDay }), req.query);
    res.json(listDocs(db, { ...q, open: q.open === '1' }));
  });
  r.get('/docs/:id', (req, res) => res.json(getDoc(db, parseId(req))));
  r.post('/docs', (req, res) => {
    const input = parse(docInput, req.body);
    if (input.kind === 'invoice') checkCreditLimit(db, input.party_id, input.lines.reduce((a, l) => a + Math.round(l.qty * l.rate), 0));
    res.status(201).json(createDoc(db, input, ACTOR));
  });
  r.post('/docs/:id/void', (req, res) => res.json(voidDoc(db, parseId(req), ACTOR, parse(z.object({ reason: nul(200) }), req.body ?? {}).reason ?? undefined)));
  r.post('/docs/:id/payments', (req, res) => {
    const b = parse(z.object({ date: day, amount: paise.positive(), tds: paise.optional(), tds_section: nul(10), account_id: z.number().int().positive(), reference: nul(80) }), req.body);
    res.status(201).json(addPayment(db, parseId(req), b, ACTOR));
  });
  r.post('/payments/:id/void', (req, res) => (voidPayment(db, parseId(req), ACTOR), res.status(204).end()));
  r.get('/ageing', (req, res) => {
    const q = parse(z.object({ kind: z.enum(['invoice', 'bill']), as_of: day.default(new Date().toISOString().slice(0, 10)) }), req.query);
    res.json(ageing(db, q.kind, q.as_of));
  });

  // ---------- auto-posting from orders and purchases ----------
  r.post('/autopost', (_req, res) => res.json(autopost(db)));
  r.get('/autopost/from', (_req, res) => res.json({ from: autopostFrom(db) }));
  r.put('/autopost/from', (req, res) => {
    setAutopostFrom(db, parse(z.object({ from: day }), req.body).from);
    res.json({ from: autopostFrom(db) });
  });

  // ---------- expenses and attachments ----------
  r.get('/expenses', (req, res) => {
    const q = parse(z.object({ from: optDay, to: optDay }), req.query);
    res.json(listExpenses(db, q.from, q.to));
  });
  r.post('/expenses', (req, res) => {
    const b = parse(z.object({
      date: day, party_id: z.number().int().positive().nullish(), account_id: z.number().int().positive(), paid_from_id: z.number().int().positive(),
      amount: paise.positive(), tax: paise.optional(), description: z.string().trim().min(1).max(200), reference: nul(80),
    }), req.body);
    res.status(201).json(createExpense(db, b, ACTOR));
  });
  r.post('/expenses/:id/void', (req, res) => res.json(voidExpense(db, parseId(req), ACTOR)));
  const attach = (entity: 'expense' | 'doc') => [
    express.raw({ type: () => true, limit: MAX_RECEIPT_BYTES + 1024 }),
    (req: express.Request, res: express.Response) => {
      if (!uploadsDir) throw new HttpError(503, 'File storage is not set up');
      const name = typeof req.query.name === 'string' ? req.query.name : null;
      res.status(201).json(addAttachment(db, uploadsDir, entity, parseId(req), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name, ACTOR));
    },
  ];
  r.post('/expenses/:id/attachments', ...attach('expense'));
  r.post('/docs/:id/attachments', ...attach('doc'));
  r.get('/docs/:id/attachments', (req, res) => res.json(listAttachments(db, 'doc', parseId(req))));
  r.get('/attachments/:id/file', (req, res) => {
    if (!uploadsDir) throw new HttpError(503, 'File storage is not set up');
    const f = attachmentFile(db, uploadsDir, parseId(req));
    res.type(f.mime).attachment(f.name).sendFile(f.path);
  });

  // ---------- fixed assets ----------
  r.get('/assets', (_req, res) => res.json(listAssets(db)));
  r.post('/assets', (req, res) => {
    const b = parse(z.object({
      name: z.string().trim().min(1).max(120), account_id: z.number().int().positive(), purchase_date: day, put_to_use: optDay,
      cost: paise.positive(), salvage: paise.optional(), method: z.enum(['wdv', 'slm']), rate: z.number().positive().max(100),
      paid_from_id: z.number().int().positive().nullish(), notes: nul(300),
    }), req.body);
    res.status(201).json(createAsset(db, b, ACTOR));
  });
  r.get('/depreciation', (req, res) => {
    const q = parse(z.object({ fy: day.default(new Date().toISOString().slice(0, 10)) }), req.query);
    res.json(depreciationSchedule(db, q.fy));
  });
  r.post('/depreciation', (req, res) => res.json({ posted: postDepreciation(db, parse(z.object({ fy: day }), req.body).fy, ACTOR) }));

  // ---------- budgets ----------
  r.get('/budgets', (req, res) => res.json(budgetVsActual(db, parse(z.object({ fy: day.default(new Date().toISOString().slice(0, 10)) }), req.query).fy)));
  r.put('/budgets', (req, res) => {
    const rows = parse(z.array(z.object({ account_id: z.number().int().positive(), month: z.string().regex(/^\d{4}-\d{2}$/), amount: paise })).max(5000), req.body);
    setBudgets(db, rows, ACTOR);
    res.status(204).end();
  });
  r.post('/budgets/from-last-year', (req, res) => {
    const b = parse(z.object({ fy: day, uplift: z.number().min(-100).max(500).default(0) }), req.body);
    res.json({ rows: budgetFromLastYear(db, b.fy, b.uplift, ACTOR) });
  });

  // ---------- GST (composition) and TDS prep ----------
  const fyQ = z.object({ fy: day.default(new Date().toISOString().slice(0, 10)) });
  r.get('/gst', (req, res) => res.json(gstr4(db, parse(fyQ, req.query).fy)));
  r.get('/gst/rate', (_req, res) => res.json({ rate: compositionRate(db) }));
  r.put('/gst/rate', (req, res) => (setCompositionRate(db, parse(z.object({ rate: z.number() }), req.body).rate), res.json({ rate: compositionRate(db) })));
  r.post('/gst/book', (req, res) => res.status(201).json(bookCompositionTax(db, parse(z.object({ quarter_from: day }), req.body).quarter_from, ACTOR)));
  r.get('/tds', (req, res) => res.json(tdsSummary(db, parse(fyQ, req.query).fy)));

  // ---------- money screen ----------
  r.get('/money', (_req, res) => {
    autopost(db); // pick up new orders and purchases (does nothing until the books start date is set)
    res.json(moneyOverview(db, todayIST()));
  });
  r.get('/money/suggest', (_req, res) => res.json(suggestRules(db, todayIST())));
  r.get('/money/similar', (req, res) => {
    const q = parse(z.object({ amount: z.coerce.number().int().positive(), date: day }), req.query);
    res.json(similarPayments(db, q.amount, q.date));
  });
  r.put('/money/rules', (req, res) => {
    const share = z.number().min(0).max(95);
    setRules(db, parse(z.object({
      materials_pct: share, delivery_pct: share, ads_pct: share, running_pct: share, profit_pct: share,
      growth_pct: z.number().min(0).max(200), cushion_months: z.number().min(0).max(24),
    }), req.body), ACTOR);
    res.status(204).end();
  });

  // ---------- insights and exports ----------
  r.get('/insights', (req, res) => res.json(insights(db, parse(z.object({ as_of: day.default(new Date().toISOString().slice(0, 10)) }), req.query).as_of)));
  r.get('/export/report', (req, res) => {
    const q = parse(range().extend({ kind: z.enum(['pl', 'bs', 'cf', 'tb']), format: z.enum(['xlsx', 'pdf']) }), req.query);
    const rep = buildReport(db, q.kind, q.from, q.to, q.grain);
    const name = `${rep.title} ${q.from} to ${q.to}`;
    if (q.format === 'pdf') res.type('application/pdf').attachment(`${name}.pdf`).send(reportPdf(rep));
    else res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').attachment(`${name}.xlsx`).send(xlsx([reportSheet(rep)]));
  });
  r.get('/export/ca-packet', (req, res) => {
    const f = caPacket(db, uploadsDir, parse(z.object({ fy: day.default(new Date().toISOString().slice(0, 10)) }), req.query).fy);
    res.type('application/zip').attachment(f.name).send(f.data);
  });

  return r;
}

// /api/accounts/* : ledger, chart of accounts, opening balances, period lock, audit trail. Behind requireAuth.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse, parseId } from './http.ts';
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
      res.status(201).json(await importStatement(db, uploadsDir, parseId(req), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0), name, password));
    } catch (e) {
      next(e);
    }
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

  return r;
}

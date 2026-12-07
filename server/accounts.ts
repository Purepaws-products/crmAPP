// Accounts module: chart of accounts, double-entry journals, opening balances, period lock, audit trail.
// Money is integer paise throughout.
import crypto from 'node:crypto';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import type {
  Account,
  AccountLedger,
  AccountSubtype,
  AccountType,
  AuditEntry,
  Journal,
  JournalInput,
  JournalLine,
  JournalLineInput,
  TrialBalanceRow,
} from '../shared/accounts.ts';

const now = () => new Date().toISOString();
const LOCK_KEY = 'acc_lock_date';

// ---------- chart of accounts ----------

type Seed = [code: string, name: string, type: AccountType, subtype: AccountSubtype, key?: string];

/** Default chart for a small food manufacturer on the GST composition scheme (no input tax credit). */
const DEFAULT_CHART: Seed[] = [
  ['1000', 'Cash in hand', 'asset', 'cash', 'cash'],
  ['1010', 'Petty cash', 'asset', 'cash'],
  ['1200', 'Accounts receivable', 'asset', 'receivable', 'receivable'],
  ['1210', 'Payment gateway clearing (Razorpay)', 'asset', 'clearing', 'gateway_clearing'],
  ['1220', 'COD due from couriers', 'asset', 'clearing', 'cod_clearing'],
  ['1300', 'Inventory – raw materials & packaging', 'asset', 'inventory', 'inventory_raw'],
  ['1310', 'Inventory – finished goods', 'asset', 'inventory', 'inventory_fg'],
  ['1400', 'TDS receivable', 'asset', 'current_asset', 'tds_receivable'],
  ['1410', 'Advances & deposits', 'asset', 'current_asset', 'advances'],
  ['1510', 'Plant & machinery', 'asset', 'fixed_asset'],
  ['1520', 'Furniture & fittings', 'asset', 'fixed_asset'],
  ['1530', 'Computers & phones', 'asset', 'fixed_asset'],
  ['1540', 'Vehicles', 'asset', 'fixed_asset'],
  ['1590', 'Accumulated depreciation', 'asset', 'accum_depreciation', 'accum_depreciation'],
  ['2000', 'Accounts payable', 'liability', 'payable', 'payable'],
  ['2100', 'GST payable (composition)', 'liability', 'tax', 'gst_payable'],
  ['2110', 'TDS payable', 'liability', 'tax', 'tds_payable'],
  ['2200', 'Loans', 'liability', 'loan'],
  ['2210', "Director's loan account", 'liability', 'loan', 'director_loan'],
  ['2300', 'Credit card', 'liability', 'credit_card'],
  ['2400', 'Accrued expenses', 'liability', 'current_liability'],
  ['2900', 'Suspense (to be classified)', 'liability', 'suspense', 'suspense'],
  ['3000', 'Share capital', 'equity', 'equity', 'capital'],
  ['3200', 'Retained earnings', 'equity', 'retained', 'retained'],
  ['3900', 'Opening balance equity', 'equity', 'opening', 'opening_equity'],
  ['4000', 'Sales – online store', 'income', 'sales', 'sales_online'],
  ['4010', 'Sales – B2B / offline', 'income', 'sales', 'sales_b2b'],
  ['4020', 'Sales – WhatsApp', 'income', 'sales', 'sales_whatsapp'],
  ['4100', 'Shipping charged to customers', 'income', 'sales', 'shipping_income'],
  ['4200', 'Other income', 'income', 'other_income', 'other_income'],
  ['4210', 'Interest received', 'income', 'other_income', 'interest_income'],
  ['5000', 'Raw materials (meat, spices)', 'expense', 'cogs', 'purchases_raw'],
  ['5010', 'Packaging materials', 'expense', 'cogs', 'purchases_packaging'],
  ['5020', 'Freight inward', 'expense', 'cogs'],
  ['5030', 'Change in inventory', 'expense', 'cogs', 'inventory_change'],
  ['5100', 'Courier & shipping', 'expense', 'expense', 'shipping_expense'],
  ['5200', 'Payment gateway fees', 'expense', 'expense', 'gateway_fees'],
  ['5300', 'Advertising & marketing', 'expense', 'expense', 'advertising'],
  ['5400', 'Rent', 'expense', 'expense'],
  ['5410', 'Electricity', 'expense', 'expense'],
  ['5420', 'Fuel & gas', 'expense', 'expense'],
  ['5500', 'Salaries & wages', 'expense', 'expense', 'salaries'],
  ['5510', 'Staff welfare', 'expense', 'expense'],
  ['5600', 'Professional fees (CA, legal)', 'expense', 'expense'],
  ['5610', 'Software & subscriptions', 'expense', 'expense'],
  ['5620', 'Phone & internet', 'expense', 'expense'],
  ['5700', 'Repairs & maintenance', 'expense', 'expense'],
  ['5710', 'Travel & conveyance', 'expense', 'expense'],
  ['5720', 'Printing & stationery', 'expense', 'expense'],
  ['5730', 'Licences & fees (FSSAI etc.)', 'expense', 'expense'],
  ['5800', 'Bank charges', 'expense', 'expense', 'bank_charges'],
  ['5810', 'Interest paid', 'expense', 'expense', 'interest_expense'],
  ['5900', 'GST on turnover (composition)', 'expense', 'expense', 'gst_expense'],
  ['5950', 'Depreciation', 'expense', 'depreciation', 'depreciation'],
  ['5990', 'Miscellaneous expenses', 'expense', 'expense', 'misc_expense'],
];

/** Inserts the default chart once (only when the chart is empty). */
export function ensureChart(db: Db) {
  const n = (db.prepare('SELECT COUNT(*) AS n FROM acc_accounts').get() as { n: number }).n;
  if (n > 0) return companyChart(db);
  transaction(db, () => {
    const ins = db.prepare('INSERT INTO acc_accounts (code, name, type, subtype, system_key, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const at = now();
    for (const [code, name, type, subtype, key] of DEFAULT_CHART) ins.run(code, name, type, subtype, key ?? null, at);
    audit(db, 'system', 'seed', 'chart', null, { accounts: DEFAULT_CHART.length });
  });
}

/** Older charts were set up for a proprietor: rename capital, add the director's loan account, archive unused Drawings. */
function companyChart(db: Db) {
  if (db.prepare("SELECT 1 FROM acc_accounts WHERE system_key = 'director_loan'").get()) return;
  transaction(db, () => {
    db.prepare("UPDATE acc_accounts SET name = 'Share capital' WHERE system_key = 'capital' AND name = ?").run("Owner's capital");
    if (!db.prepare("SELECT 1 FROM acc_accounts WHERE code = '2210'").get())
      db.prepare("INSERT INTO acc_accounts (code, name, type, subtype, system_key, created_at) VALUES ('2210', ?, 'liability', 'loan', 'director_loan', ?)").run("Director's loan account", now());
    db.prepare("UPDATE acc_accounts SET archived = 1 WHERE system_key = 'drawings' AND id NOT IN (SELECT account_id FROM acc_lines)").run();
    audit(db, 'system', 'migrate', 'chart', null, { company: true });
  });
}

const ACCOUNT_COLS = 'id, code, name, type, subtype, system_key, archived';
const toAccount = (r: Record<string, unknown>): Account => ({ ...(r as unknown as Account), archived: !!r.archived });

export function listAccounts(db: Db): Account[] {
  return (db.prepare(`SELECT ${ACCOUNT_COLS} FROM acc_accounts ORDER BY code`).all() as Record<string, unknown>[]).map(toAccount);
}

export function getAccount(db: Db, id: number): Account {
  const r = db.prepare(`SELECT ${ACCOUNT_COLS} FROM acc_accounts WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!r) throw new HttpError(404, 'Account not found');
  return toAccount(r);
}

export function accountByKey(db: Db, key: string): Account {
  const r = db.prepare(`SELECT ${ACCOUNT_COLS} FROM acc_accounts WHERE system_key = ?`).get(key) as Record<string, unknown> | undefined;
  if (!r) throw new HttpError(500, `Account "${key}" is missing from the chart`);
  return toAccount(r);
}

export interface AccountInput {
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
}

export function createAccount(db: Db, input: AccountInput, actor: string): Account {
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM acc_accounts WHERE code = ?').get(input.code)) throw new HttpError(409, `Code ${input.code} is already used`);
    const r = db
      .prepare('INSERT INTO acc_accounts (code, name, type, subtype, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(input.code, input.name, input.type, input.subtype, now());
    const id = Number(r.lastInsertRowid);
    audit(db, actor, 'create', 'account', id, input);
    return getAccount(db, id);
  });
}

/** Name and archive flag can change; type changes only while the account has no postings. */
export function updateAccount(db: Db, id: number, input: Partial<AccountInput> & { archived?: boolean }, actor: string): Account {
  return transaction(db, () => {
    const before = getAccount(db, id);
    const used = !!db.prepare('SELECT 1 FROM acc_lines WHERE account_id = ? LIMIT 1').get(id);
    if (used && input.type && input.type !== before.type) throw new HttpError(409, 'This account has entries; its type cannot change');
    if (before.system_key && input.archived) throw new HttpError(409, 'Built-in accounts cannot be archived');
    if (input.code && input.code !== before.code && db.prepare('SELECT 1 FROM acc_accounts WHERE code = ?').get(input.code))
      throw new HttpError(409, `Code ${input.code} is already used`);
    db.prepare(
      'UPDATE acc_accounts SET code = ?, name = ?, type = ?, subtype = ?, archived = ? WHERE id = ?',
    ).run(input.code ?? before.code, input.name ?? before.name, input.type ?? before.type, input.subtype ?? before.subtype, (input.archived ?? before.archived) ? 1 : 0, id);
    const after = getAccount(db, id);
    audit(db, actor, 'update', 'account', id, { before, after });
    return after;
  });
}

// ---------- journals ----------

export function lockDate(db: Db): string | null {
  return getSetting(db, LOCK_KEY) || null;
}

function assertOpen(db: Db, date: string) {
  const lock = lockDate(db);
  if (lock && date <= lock) throw new HttpError(409, `The books are locked up to ${lock}. Pick a later date or unlock the period.`);
}

export interface PostOptions {
  source?: string;
  source_ref?: string | null;
  reverses_id?: number | null;
}

/** Validates and posts a balanced journal. Returns the new journal. */
export function postJournal(db: Db, input: JournalInput, actor: string, opts: PostOptions = {}): Journal {
  const lines = input.lines.filter((l) => l.debit > 0 || l.credit > 0);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new HttpError(400, 'Date must look like 2026-12-31');
  if (lines.length < 2) throw new HttpError(400, 'A journal needs at least two lines');
  let dr = 0;
  let cr = 0;
  for (const l of lines) {
    if (!Number.isSafeInteger(l.debit) || !Number.isSafeInteger(l.credit) || l.debit < 0 || l.credit < 0)
      throw new HttpError(400, 'Amounts must be whole paise, not negative');
    if (l.debit > 0 && l.credit > 0) throw new HttpError(400, 'A line is either a debit or a credit, not both');
    dr += l.debit;
    cr += l.credit;
  }
  if (dr !== cr) throw new HttpError(400, `Debits (${dr / 100}) and credits (${cr / 100}) must be equal`);
  assertOpen(db, input.date);

  return transaction(db, () => {
    for (const l of lines) {
      const a = getAccount(db, l.account_id);
      if (a.archived) throw new HttpError(409, `Account ${a.code} ${a.name} is archived`);
    }
    const r = db
      .prepare('INSERT INTO acc_journals (date, narration, source, source_ref, reverses_id, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(input.date, input.narration.trim() || '(no narration)', opts.source ?? 'manual', opts.source_ref ?? null, opts.reverses_id ?? null, now(), actor);
    const id = Number(r.lastInsertRowid);
    const ins = db.prepare('INSERT INTO acc_lines (journal_id, account_id, debit, credit, party_id, memo) VALUES (?, ?, ?, ?, ?, ?)');
    for (const l of lines) ins.run(id, l.account_id, l.debit, l.credit, l.party_id ?? null, l.memo?.trim() || null);
    audit(db, actor, opts.reverses_id ? 'reverse' : 'post', 'journal', id, { date: input.date, narration: input.narration, source: opts.source ?? 'manual', source_ref: opts.source_ref ?? null, lines, reverses_id: opts.reverses_id ?? null });
    return getJournal(db, id);
  });
}

/** Posts the mirror image of a journal. Each journal can be reversed once. */
export function reverseJournal(db: Db, id: number, actor: string, date?: string, reason?: string): Journal {
  const j = getJournal(db, id);
  if (j.reverses_id) throw new HttpError(409, 'A reversal cannot itself be reversed; post a new journal instead');
  if (j.reversed_by_id) throw new HttpError(409, 'This journal has already been reversed');
  const on = date ?? j.date;
  return postJournal(
    db,
    {
      date: on,
      narration: `Reversal of #${j.id}: ${j.narration}${reason ? ` (${reason})` : ''}`,
      lines: j.lines.map((l) => ({ account_id: l.account_id, debit: l.credit, credit: l.debit, memo: l.memo, party_id: l.party_id })),
    },
    actor,
    { source: j.source, source_ref: j.source_ref, reverses_id: j.id },
  );
}

const JOURNAL_SQL = `SELECT j.id, j.date, j.narration, j.source, j.source_ref, j.reverses_id, j.created_at, j.created_by,
  (SELECT r.id FROM acc_journals r WHERE r.reverses_id = j.id) AS reversed_by_id,
  (SELECT COALESCE(SUM(debit), 0) FROM acc_lines WHERE journal_id = j.id) AS total
  FROM acc_journals j`;

function linesFor(db: Db, ids: number[]): Map<number, JournalLine[]> {
  const map = new Map<number, JournalLine[]>();
  if (!ids.length) return map;
  const rows = db
    .prepare(
      `SELECT l.id, l.journal_id, l.account_id, l.debit, l.credit, l.memo, l.party_id, a.code AS account_code, a.name AS account_name
       FROM acc_lines l JOIN acc_accounts a ON a.id = l.account_id
       WHERE l.journal_id IN (${ids.map(() => '?').join(',')}) ORDER BY l.id`,
    )
    .all(...ids) as unknown as (JournalLine & { journal_id: number })[];
  for (const { journal_id, ...l } of rows) {
    if (!map.has(journal_id)) map.set(journal_id, []);
    map.get(journal_id)!.push(l);
  }
  return map;
}

export function getJournal(db: Db, id: number): Journal {
  const j = db.prepare(`${JOURNAL_SQL} WHERE j.id = ?`).get(id) as unknown as Omit<Journal, 'lines'> | undefined;
  if (!j) throw new HttpError(404, 'Journal not found');
  return { ...j, lines: linesFor(db, [id]).get(id) ?? [] };
}

export interface JournalFilter {
  from?: string | null;
  to?: string | null;
  source?: string | null;
  q?: string | null;
  limit?: number;
  offset?: number;
}

export function listJournals(db: Db, f: JournalFilter = {}): { total: number; journals: Journal[] } {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.from) (where.push('j.date >= ?'), args.push(f.from));
  if (f.to) (where.push('j.date <= ?'), args.push(f.to));
  if (f.source) (where.push('j.source = ?'), args.push(f.source));
  if (f.q) (where.push('j.narration LIKE ?'), args.push(`%${f.q}%`));
  const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM acc_journals j${w}`).get(...args) as { n: number }).n;
  const rows = db
    .prepare(`${JOURNAL_SQL}${w} ORDER BY j.date DESC, j.id DESC LIMIT ? OFFSET ?`)
    .all(...args, f.limit ?? 50, f.offset ?? 0) as unknown as Omit<Journal, 'lines'>[];
  const lines = linesFor(db, rows.map((r) => r.id));
  return { total, journals: rows.map((r) => ({ ...r, lines: lines.get(r.id) ?? [] })) };
}

// ---------- balances ----------

/** Per-account totals of entries dated from..to (inclusive; either may be open). */
export function trialBalance(db: Db, to: string | null, from: string | null = null, includeZero = false): TrialBalanceRow[] {
  const rows = db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name, a.type, a.subtype,
         COALESCE(SUM(l.debit), 0) AS debit, COALESCE(SUM(l.credit), 0) AS credit
       FROM acc_accounts a
       LEFT JOIN acc_lines l ON l.account_id = a.id
         AND l.journal_id IN (SELECT id FROM acc_journals WHERE (? IS NULL OR date >= ?) AND (? IS NULL OR date <= ?))
       GROUP BY a.id ORDER BY a.code`,
    )
    .all(from, from, to, to) as unknown as Omit<TrialBalanceRow, 'balance'>[];
  return rows.map((r) => ({ ...r, balance: r.debit - r.credit })).filter((r) => includeZero || r.debit || r.credit);
}

export function accountLedger(db: Db, accountId: number, from: string, to: string): AccountLedger {
  const account = getAccount(db, accountId);
  const opening = (
    db
      .prepare(
        `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS b FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id
         WHERE l.account_id = ? AND j.date < ?`,
      )
      .get(accountId, from) as { b: number }
  ).b;
  const rows = db
    .prepare(
      `SELECT j.id AS journal_id, j.date, j.narration, j.source, l.memo, l.debit, l.credit
       FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id
       WHERE l.account_id = ? AND j.date >= ? AND j.date <= ? ORDER BY j.date, j.id, l.id`,
    )
    .all(accountId, from, to) as unknown as Omit<LedgerEntry, 'running'>[];
  let running = opening;
  const entries = rows.map((r) => ({ ...r, running: (running += r.debit - r.credit) }));
  return { account, opening, closing: running, entries };
}
type LedgerEntry = AccountLedger['entries'][number];

// ---------- opening balances ----------

export interface OpeningLine {
  account_id: number;
  debit: number;
  credit: number;
}

/**
 * Sets opening balances as of a date (usually the day before the books start). Replaces any earlier opening
 * journal by reversing it. The difference goes to Opening balance equity.
 */
export function setOpeningBalances(db: Db, date: string, lines: OpeningLine[], actor: string): Journal | null {
  return transaction(db, () => {
    const prev = db
      .prepare(`SELECT id FROM acc_journals j WHERE source = 'opening' AND reverses_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM acc_journals r WHERE r.reverses_id = j.id)`)
      .all() as { id: number }[];
    for (const p of prev) reverseJournal(db, p.id, actor, undefined, 'opening balances replaced');
    const eq = accountByKey(db, 'opening_equity');
    const real = lines.filter((l) => (l.debit > 0 || l.credit > 0) && l.account_id !== eq.id);
    if (!real.length) return null;
    const diff = real.reduce((s, l) => s + l.debit - l.credit, 0);
    const all: JournalLineInput[] = [...real];
    if (diff > 0) all.push({ account_id: eq.id, debit: 0, credit: diff });
    if (diff < 0) all.push({ account_id: eq.id, debit: -diff, credit: 0 });
    return postJournal(db, { date, narration: 'Opening balances', lines: all }, actor, { source: 'opening' });
  });
}

// ---------- period lock ----------

export function setLockDate(db: Db, date: string | null, actor: string) {
  const before = lockDate(db);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'Date must look like 2026-12-31');
  transaction(db, () => {
    setSetting(db, LOCK_KEY, date ?? '');
    audit(db, actor, date && (!before || date > before) ? 'lock' : 'unlock', 'period', null, { before, after: date });
  });
}

// ---------- audit trail ----------

export function audit(db: Db, actor: string, action: string, entity: string, entityId: number | null, detail: unknown) {
  const last = db.prepare('SELECT hash FROM acc_audit ORDER BY id DESC LIMIT 1').get() as { hash: string } | undefined;
  const prev = last?.hash ?? 'genesis';
  const at = now();
  const body = JSON.stringify(detail ?? null);
  const hash = crypto.createHash('sha256').update([prev, at, actor, action, entity, entityId ?? '', body].join('|')).digest('hex');
  db.prepare('INSERT INTO acc_audit (at, actor, action, entity, entity_id, detail, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(at, actor, action, entity, entityId, body, prev, hash);
}

export function listAudit(db: Db, limit = 100, offset = 0): AuditEntry[] {
  return db
    .prepare('SELECT id, at, actor, action, entity, entity_id, detail FROM acc_audit ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(limit, offset) as unknown as AuditEntry[];
}

/** Recomputes the hash chain. False means a row was altered outside the app. */
export function verifyAudit(db: Db): boolean {
  let prev = 'genesis';
  for (const r of db.prepare('SELECT * FROM acc_audit ORDER BY id').iterate() as Iterable<Record<string, string | number | null>>) {
    const h = crypto.createHash('sha256').update([prev, r.at, r.actor, r.action, r.entity, r.entity_id ?? '', r.detail].join('|')).digest('hex');
    if (r.prev_hash !== prev || r.hash !== h) return false;
    prev = h;
  }
  return true;
}

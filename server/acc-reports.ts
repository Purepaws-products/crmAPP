// Financial statements from the ledger: profit and loss, balance sheet, cash flow (direct method).
// No closing entries are posted: earlier years' profit is shown in equity as "Profit and loss b/f".
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { financialYear, splitPeriods, type AccountSubtype, type AccountType, type Grain, type Report, type ReportColumn, type ReportRow } from '../shared/accounts.ts';

interface Agg {
  account_id: number;
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  date: string;
  net: number; // debit - credit
}

function movements(db: Db, from: string | null, to: string): Agg[] {
  return db
    .prepare(
      `SELECT a.id AS account_id, a.code, a.name, a.type, a.subtype, j.date, SUM(l.debit - l.credit) AS net
       FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
       WHERE (? IS NULL OR j.date >= ?) AND j.date <= ?
       GROUP BY a.id, j.date`,
    )
    .all(from, from, to) as unknown as Agg[];
}

const colIndex = (cols: ReportColumn[], date: string) => cols.findIndex((c) => date >= c.from && date <= c.to);
const sumRows = (rows: ReportRow[], n: number) => {
  const values = Array(n).fill(0);
  for (const r of rows) r.values.forEach((v, i) => (values[i] += v));
  return { values, total: values.reduce((s, v) => s + v, 0) };
};
const sub = (label: string, rows: ReportRow[], n: number, kind: ReportRow['kind'] = 'subtotal'): ReportRow => ({ kind, label, ...sumRows(rows, n) });
const minus = (label: string, a: ReportRow, b: ReportRow, kind: ReportRow['kind'] = 'subtotal'): ReportRow => {
  const values = a.values.map((v, i) => v - b.values[i]);
  return { kind, label, values, total: a.total - b.total };
};

function checkRange(from: string, to: string) {
  if (from > to) throw new HttpError(400, 'Start date is after end date');
}

/** Accounts in `pick`, one row each, valued per column with `sign` (1 = debit-positive, -1 = credit-positive). */
function accountRows(aggs: Agg[], cols: ReportColumn[], pick: (a: Agg) => boolean, sign: 1 | -1): ReportRow[] {
  const map = new Map<number, ReportRow>();
  for (const a of aggs) {
    if (!pick(a)) continue;
    const i = colIndex(cols, a.date);
    if (i < 0) continue;
    if (!map.has(a.account_id)) map.set(a.account_id, { kind: 'account', label: a.name, account_id: a.account_id, code: a.code, values: Array(cols.length).fill(0), total: 0 });
    const r = map.get(a.account_id)!;
    r.values[i] += sign * a.net;
    r.total += sign * a.net;
  }
  return [...map.values()].filter((r) => r.values.some((v) => v)).sort((a, b) => (a.code ?? '').localeCompare(b.code ?? ''));
}

export function profitAndLoss(db: Db, from: string, to: string, grain: Grain): Report {
  checkRange(from, to);
  const cols = splitPeriods(from, to, grain);
  const aggs = movements(db, from, to);
  const n = cols.length;
  const sales = accountRows(aggs, cols, (a) => a.subtype === 'sales', -1);
  const other = accountRows(aggs, cols, (a) => a.type === 'income' && a.subtype !== 'sales', -1);
  const cogs = accountRows(aggs, cols, (a) => a.subtype === 'cogs', 1);
  const opex = accountRows(aggs, cols, (a) => a.type === 'expense' && a.subtype !== 'cogs', 1);
  const revenue = sub('Total sales', sales, n);
  const cogsT = sub('Total cost of goods sold', cogs, n);
  const gross = minus('Gross profit', revenue, cogsT);
  const otherT = sub('Total other income', other, n);
  const opexT = sub('Total operating expenses', opex, n);
  const net = { ...minus('Net profit', { ...gross, values: gross.values.map((v, i) => v + otherT.values[i]), total: gross.total + otherT.total }, opexT), kind: 'total' as const };
  const rows: ReportRow[] = [
    { kind: 'heading', label: 'Sales', values: [], total: 0 }, ...sales, revenue,
    { kind: 'heading', label: 'Cost of goods sold', values: [], total: 0 }, ...cogs, cogsT,
    gross,
    ...(other.length ? [{ kind: 'heading' as const, label: 'Other income', values: [], total: 0 }, ...other, otherT] : []),
    { kind: 'heading', label: 'Operating expenses', values: [], total: 0 }, ...opex, opexT,
    net,
  ];
  const margin = revenue.total ? Math.round((gross.total / revenue.total) * 1000) / 10 : null;
  return {
    title: 'Profit and loss',
    subtitle: `${from} to ${to}`,
    columns: cols,
    rows,
    checks: margin == null ? [] : [{ ok: true, message: `Gross margin ${margin}%, net margin ${Math.round((net.total / revenue.total) * 1000) / 10}%` }],
  };
}

/** Balance sheet at each column's end date (with grain 'total', a single as-of date). */
export function balanceSheet(db: Db, asOf: string, grain: Grain = 'total', from?: string): Report {
  const cols = grain === 'total' || !from ? [{ key: asOf, label: `As on ${asOf}`, from: asOf, to: asOf }] : splitPeriods(from, asOf, grain);
  const aggs = movements(db, null, asOf);
  const n = cols.length;
  // Cumulative balance at each column's end.
  const cum = (pick: (a: Agg) => boolean, sign: 1 | -1): ReportRow[] => {
    const map = new Map<number, ReportRow>();
    for (const a of aggs) {
      if (!pick(a)) continue;
      if (!map.has(a.account_id)) map.set(a.account_id, { kind: 'account', label: a.name, account_id: a.account_id, code: a.code, values: Array(n).fill(0), total: 0 });
      const r = map.get(a.account_id)!;
      cols.forEach((c, i) => { if (a.date <= c.to) r.values[i] += sign * a.net; });
    }
    return [...map.values()].map((r) => ({ ...r, total: r.values[n - 1] })).filter((r) => r.values.some((v) => v)).sort((a, b) => (a.code ?? '').localeCompare(b.code ?? ''));
  };
  const last = <T extends { values: number[] }>(r: T): T & { total: number } => ({ ...r, total: r.values[n - 1] ?? 0 });
  const fixed = cum((a) => a.subtype === 'fixed_asset' || a.subtype === 'accum_depreciation', 1);
  const current = cum((a) => a.type === 'asset' && a.subtype !== 'fixed_asset' && a.subtype !== 'accum_depreciation', 1);
  const liab = cum((a) => a.type === 'liability', -1);
  const equity = cum((a) => a.type === 'equity', -1);
  // Profit: this FY up to the column date, and all earlier years.
  const pl = (picker: (date: string, colTo: string) => boolean) =>
    cols.map((c) => aggs.filter((a) => (a.type === 'income' || a.type === 'expense') && picker(a.date, c.to)).reduce((s, a) => s - a.net, 0));
  const bf = pl((d, to) => d < financialYear(to).from);
  const cy = pl((d, to) => d >= financialYear(to).from && d <= to);
  const fixedT = last(sub('Total fixed assets', fixed, n));
  const currentT = last(sub('Total current assets', current, n));
  const assets = { ...last(sub('Total assets', [fixedT, currentT] as ReportRow[], n)), kind: 'total' as const };
  const liabT = last(sub('Total liabilities', liab, n));
  const plRows = ([
    { kind: 'account', label: 'Profit and loss b/f (earlier years)', values: bf, total: bf[n - 1] },
    { kind: 'account', label: 'Profit this year', values: cy, total: cy[n - 1] },
  ] as ReportRow[]).filter((r) => r.values.some((v) => v));
  const equityT = last(sub('Total equity', [...equity, ...plRows], n));
  const le = { ...last(sub('Total liabilities and equity', [liabT, equityT] as ReportRow[], n)), kind: 'total' as const };
  const diffs = assets.values.map((v, i) => v - le.values[i]);
  return {
    title: 'Balance sheet',
    subtitle: `As on ${asOf}`,
    columns: cols,
    rows: [
      { kind: 'heading', label: 'Fixed assets', values: [], total: 0 }, ...fixed, fixedT,
      { kind: 'heading', label: 'Current assets', values: [], total: 0 }, ...current, currentT,
      assets,
      { kind: 'heading', label: 'Liabilities', values: [], total: 0 }, ...liab, liabT,
      { kind: 'heading', label: 'Equity', values: [], total: 0 }, ...equity, ...plRows, equityT,
      le,
    ],
    checks: [diffs.every((d) => d === 0) ? { ok: true, message: 'Assets equal liabilities plus equity' } : { ok: false, message: `Out of balance by ${diffs.find((d) => d) ?? 0} paise` }],
  };
}

/**
 * Cash flow (direct method): every journal that touches cash or bank is split by its other lines, so a
 * sale received into the bank is "Receipts: Sales", a rent payment "Payments: Rent". Transfers between
 * cash and bank cancel out.
 */
export function cashFlow(db: Db, from: string, to: string, grain: Grain): Report {
  checkRange(from, to);
  const cols = splitPeriods(from, to, grain);
  const n = cols.length;
  const lines = db
    .prepare(
      `SELECT j.date, a.id AS account_id, a.code, a.name, a.type, a.subtype, (l.credit - l.debit) AS cash_effect
       FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
       WHERE j.date >= ? AND j.date <= ? AND a.subtype NOT IN ('cash','bank')
         AND EXISTS (SELECT 1 FROM acc_lines c JOIN acc_accounts ca ON ca.id = c.account_id WHERE c.journal_id = j.id AND ca.subtype IN ('cash','bank'))`,
    )
    .all(from, to) as unknown as (Omit<Agg, 'net'> & { cash_effect: number })[];
  const section = (s: AccountSubtype, t: AccountType) =>
    s === 'fixed_asset' || s === 'accum_depreciation' ? 'investing' : s === 'loan' || t === 'equity' ? 'financing' : 'operating';
  const groups: Record<string, Map<number, ReportRow>> = { operating: new Map(), investing: new Map(), financing: new Map() };
  for (const l of lines) {
    const i = colIndex(cols, l.date);
    if (i < 0) continue;
    const g = groups[section(l.subtype, l.type)];
    if (!g.has(l.account_id)) g.set(l.account_id, { kind: 'account', label: l.name, account_id: l.account_id, code: l.code, values: Array(n).fill(0), total: 0 });
    const r = g.get(l.account_id)!;
    r.values[i] += l.cash_effect;
    r.total += l.cash_effect;
  }
  const cashAt = (date: string) =>
    (db.prepare(`SELECT COALESCE(SUM(l.debit - l.credit), 0) AS b FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
                 WHERE a.subtype IN ('cash','bank') AND j.date < ?`).get(date) as { b: number }).b;
  const opening = cols.map((c) => cashAt(c.from));
  const rows: ReportRow[] = [{ kind: 'account', label: 'Opening cash and bank', values: opening, total: opening[0] ?? 0 }];
  const totals: ReportRow[] = [];
  for (const [key, label] of [['operating', 'Operating activities'], ['investing', 'Investing activities'], ['financing', 'Financing activities']] as const) {
    const rs = [...groups[key].values()].filter((r) => r.values.some((v) => v)).sort((a, b) => a.total - b.total);
    if (!rs.length) continue;
    const t = sub(`Net cash from ${label.toLowerCase()}`, rs, n);
    totals.push(t);
    rows.push({ kind: 'heading', label, values: [], total: 0 }, ...rs, t);
  }
  const net = sub('Net change in cash', totals, n, 'total');
  const closing = opening.map((o, i) => o + net.values[i]);
  rows.push(net, { kind: 'total', label: 'Closing cash and bank', values: closing, total: closing[n - 1] ?? 0 });
  const actual = cashAt(addDay(to));
  return {
    title: 'Cash flow',
    subtitle: `${from} to ${to}`,
    columns: cols,
    rows,
    checks: [closing[n - 1] === actual ? { ok: true, message: 'Closing cash agrees with the ledger' } : { ok: false, message: 'Closing cash does not agree with the ledger' }],
  };
}

function addDay(d: string) {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + 1);
  return x.toISOString().slice(0, 10);
}

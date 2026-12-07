// GST composition scheme and TDS: preparation figures for the CA. Nothing here files a return.
//  CMP-08 (quarterly): tax = turnover × composition rate (1% for manufacturers), split CGST/SGST.
//  GSTR-4 (annual): the four quarters, inward supplies by supplier GSTIN, HSN summaries, limit checks.
//  TDS: what we deducted (by month and section, with due dates and deductee list for 26Q) and what
//  customers deducted from us (to tick against Form 26AS).
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { accountByKey, postJournal } from './accounts.ts';
import { financialYear, splitPeriods, type Cmp08, type Gstr4, type HsnRow, type InwardSupplier, type TdsSummary } from '../shared/accounts.ts';

const RATE_KEY = 'acc_comp_rate';
const HOME_STATE = '32'; // Kerala
const LIMIT = 150_00_000_00; // ₹1.5 crore in paise

export const compositionRate = (db: Db) => Number(getSetting(db, RATE_KEY) || 1);
export function setCompositionRate(db: Db, rate: number) {
  if (!(rate > 0 && rate <= 6)) throw new HttpError(400, 'Composition rate is between 0.5% and 6%');
  setSetting(db, RATE_KEY, String(rate));
}

const nextMonthDay = (date: string, day: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, day)).toISOString().slice(0, 10);
};

function turnover(db: Db, from: string, to: string) {
  return -(db
    .prepare(`SELECT COALESCE(SUM(l.debit - l.credit), 0) AS n FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.subtype = 'sales' AND j.date >= ? AND j.date <= ?`)
    .get(from, to) as { n: number }).n;
}

export function cmp08(db: Db, from: string, to: string, label: string): Cmp08 {
  const t = turnover(db, from, to);
  const rate = compositionRate(db);
  const half = Math.round((t * rate) / 200);
  const oos = db
    .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS v FROM orders
              WHERE stage <> 'cancelled' AND state IS NOT NULL AND lower(trim(state)) NOT IN ('kl', 'kerala', '32', '')
              AND substr(placed_at, 1, 10) >= ? AND substr(placed_at, 1, 10) <= ?`)
    .get(from, to) as { n: number; v: number };
  const booked = !!db.prepare("SELECT 1 FROM acc_journals j WHERE source = 'gst' AND source_ref = ? AND NOT EXISTS (SELECT 1 FROM acc_journals r WHERE r.reverses_id = j.id) AND j.reverses_id IS NULL").get(`cmp08:${from}`);
  return { label, from, to, turnover: t, rate, cgst: half, sgst: half, total: half * 2, booked, out_of_state: { count: oos.n, value: Math.round(oos.v * 100) }, due: nextMonthDay(to, 18) };
}

/** Books the quarter's composition tax: Dr GST on turnover (expense) / Cr GST payable. Once per quarter. */
export function bookCompositionTax(db: Db, quarterFrom: string, actor: string) {
  const fq = splitPeriods(financialYear(quarterFrom).from, financialYear(quarterFrom).to, 'quarter').find((c) => quarterFrom >= c.from && quarterFrom <= c.to)!;
  const c = cmp08(db, fq.from, fq.to, fq.label);
  if (c.booked) throw new HttpError(409, 'Already booked for this quarter');
  if (c.total <= 0) throw new HttpError(400, 'No tax for this quarter');
  return transaction(db, () =>
    postJournal(db, { date: fq.to, narration: `Composition GST ${fq.label} (CMP-08): ${c.rate}% of turnover`, lines: [
      { account_id: accountByKey(db, 'gst_expense').id, debit: c.total, credit: 0 },
      { account_id: accountByKey(db, 'gst_payable').id, debit: 0, credit: c.total },
    ] }, actor, { source: 'gst', source_ref: `cmp08:${fq.from}` }),
  );
}

function hsn(db: Db, kind: 'invoice' | 'bill', from: string, to: string): HsnRow[] {
  return db
    .prepare(`SELECT COALESCE(l.hsn, '(none)') AS hsn, MIN(l.description) AS description, SUM(l.qty) AS qty, SUM(l.taxable) AS taxable, SUM(l.tax) AS tax
              FROM acc_doc_lines l JOIN acc_docs d ON d.id = l.doc_id
              WHERE d.kind = ? AND d.status = 'posted' AND d.date >= ? AND d.date <= ? GROUP BY COALESCE(l.hsn, '(none)') ORDER BY taxable DESC`)
    .all(kind, from, to) as unknown as HsnRow[];
}

export function gstr4(db: Db, fyDate: string): Gstr4 {
  const fy = financialYear(fyDate);
  const quarters = splitPeriods(fy.from, fy.to, 'quarter').map((q) => cmp08(db, q.from, q.to, q.label));
  const total = quarters.reduce((s, q) => s + q.turnover, 0);
  const bills = db
    .prepare(`SELECT p.gstin, p.name, SUM(d.total - d.tax_total) AS taxable, SUM(d.tax_total) AS tax, COUNT(*) AS n
              FROM acc_docs d JOIN acc_parties p ON p.id = d.party_id
              WHERE d.kind = 'bill' AND d.status = 'posted' AND d.date >= ? AND d.date <= ? GROUP BY p.id`)
    .all(fy.from, fy.to) as { gstin: string | null; name: string; taxable: number; tax: number; n: number }[];
  const registered: InwardSupplier[] = bills
    .filter((b) => b.gstin)
    .map((b) => {
      const inter = b.gstin!.slice(0, 2) !== HOME_STATE;
      const half = Math.round(b.tax / 2);
      return { gstin: b.gstin!, name: b.name, inter_state: inter, bills: b.n, taxable: b.taxable, igst: inter ? b.tax : 0, cgst: inter ? 0 : half, sgst: inter ? 0 : b.tax - half };
    })
    .sort((a, b) => b.taxable - a.taxable);
  const unreg = bills.filter((b) => !b.gstin);
  const warnings: string[] = [];
  if (total > LIMIT * 0.8) warnings.push(`Turnover is ${Math.round((total / LIMIT) * 100)}% of the ₹1.5 crore composition limit. Talk to your CA about moving to the regular scheme.`);
  const oos = quarters.reduce((s, q) => s + q.out_of_state.count, 0);
  if (oos) warnings.push(`${oos} orders this year were shipped outside Kerala. Composition dealers may not make inter-state supplies of goods. Raise this with your CA.`);
  if (bills.some((b) => b.tax > 0 && !b.gstin)) warnings.push('Some bills with GST are from vendors with no GSTIN on file. Add their GSTIN so inward supplies are reported correctly.');
  return {
    fy: fy.label,
    quarters,
    turnover: total,
    limit: LIMIT,
    inward_registered: registered,
    inward_unregistered: { bills: unreg.reduce((s, b) => s + b.n, 0), taxable: unreg.reduce((s, b) => s + b.taxable, 0), tax: unreg.reduce((s, b) => s + b.tax, 0) },
    hsn_outward: hsn(db, 'invoice', fy.from, fy.to),
    hsn_inward: hsn(db, 'bill', fy.from, fy.to),
    warnings,
  };
}

// ---------- TDS ----------

const quarterOf = (date: string) => {
  const m = Number(date.slice(5, 7));
  return `Q${m >= 4 && m <= 6 ? 1 : m <= 9 && m >= 7 ? 2 : m >= 10 ? 3 : 4}`;
};

export function tdsSummary(db: Db, fyDate: string): TdsSummary {
  const fy = financialYear(fyDate);
  const rows = db
    .prepare(`SELECT x.date, x.amount, x.tds, COALESCE(x.tds_section, p.tds_section, '?') AS section, d.kind, p.name AS party, p.pan
              FROM acc_payments x JOIN acc_docs d ON d.id = x.doc_id JOIN acc_parties p ON p.id = d.party_id
              WHERE x.void_journal_id IS NULL AND x.tds > 0 AND x.date >= ? AND x.date <= ? ORDER BY x.date`)
    .all(fy.from, fy.to) as { date: string; amount: number; tds: number; section: string; kind: string; party: string; pan: string | null }[];
  const deductedMap = new Map<string, TdsSummary['deducted'][number]>();
  const deductees: TdsSummary['deductees'] = [];
  const receivedMap = new Map<string, TdsSummary['received'][number]>();
  for (const r of rows) {
    if (r.kind === 'bill') {
      const month = r.date.slice(0, 7);
      const k = `${month}|${r.section}`;
      const due = month.endsWith('-03') ? `${month.slice(0, 4)}-04-30` : nextMonthDay(`${month}-01`, 7);
      if (!deductedMap.has(k)) deductedMap.set(k, { month, section: r.section, payments: 0, paid: 0, tds: 0, due });
      const d = deductedMap.get(k)!;
      d.payments++;
      d.paid += r.amount;
      d.tds += r.tds;
      deductees.push({ party: r.party, pan: r.pan, section: r.section, date: r.date, paid: r.amount, tds: r.tds, quarter: quarterOf(r.date) });
    } else {
      const k = `${r.party}|${r.section}|${quarterOf(r.date)}`;
      if (!receivedMap.has(k)) receivedMap.set(k, { party: r.party, pan: r.pan, section: r.section, quarter: quarterOf(r.date), amount: 0, tds: 0 });
      const x = receivedMap.get(k)!;
      x.amount += r.amount;
      x.tds += r.tds;
    }
  }
  const payable = accountByKey(db, 'tds_payable').id;
  const dep = db.prepare('SELECT COALESCE(SUM(l.debit), 0) AS d FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id WHERE l.account_id = ? AND j.date >= ? AND j.date <= ?').get(payable, fy.from, fy.to) as { d: number };
  const bal = db.prepare('SELECT COALESCE(SUM(credit - debit), 0) AS b FROM acc_lines WHERE account_id = ?').get(payable) as { b: number };
  const warnings: string[] = [];
  if (deductees.some((d) => !d.pan)) warnings.push('Some deductees have no PAN on file. Without a PAN, TDS is at 20% and the return will show errors.');
  const today = new Date().toISOString().slice(0, 10);
  const overdue = [...deductedMap.values()].filter((d) => d.due < today);
  if (bal.b > 0 && overdue.length) warnings.push('TDS payable has a balance and some due dates have passed. Check that every month was deposited (challan 281).');
  // Vendors with a TDS section whose payments this year passed common limits, but nothing was deducted.
  const vendors = db
    .prepare(`SELECT p.name, p.tds_section, SUM(x.amount) AS paid, SUM(x.tds) AS tds FROM acc_payments x JOIN acc_docs d ON d.id = x.doc_id JOIN acc_parties p ON p.id = d.party_id
              WHERE d.kind = 'bill' AND x.void_journal_id IS NULL AND x.date >= ? AND x.date <= ? AND p.tds_section IS NOT NULL GROUP BY p.id`)
    .all(fy.from, fy.to) as { name: string; tds_section: string; paid: number; tds: number }[];
  const LIMITS: Record<string, number> = { '194C': 100_000_00, '194J': 30_000_00, '194I': 240_000_00, '194H': 15_000_00 };
  for (const v of vendors) if (LIMITS[v.tds_section] && v.paid > LIMITS[v.tds_section] && !v.tds) warnings.push(`${v.name}: paid ₹${Math.round(v.paid / 100).toLocaleString('en-IN')} under ${v.tds_section} this year with no TDS deducted.`);
  return {
    fy: fy.label,
    deducted: [...deductedMap.values()],
    deposited: dep.d,
    payable_balance: bal.b,
    deductees,
    received: [...receivedMap.values()],
    warnings,
  };
}

// Insights from the ledger and bank lines: trends, top categories and vendors, recurring payments,
// anomalies, possible duplicates, cash runway, month-on-month / year-on-year, and a plain-language summary.
import type { Db } from './db.ts';
import { counterparty } from './acc-rules.ts';
import { financialYear, type Insights } from '../shared/accounts.ts';

const DAY = 86_400_000;
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const monthStart = (d: string, back = 0) => {
  const x = new Date(`${d.slice(0, 7)}-01T00:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() - back);
  return x.toISOString().slice(0, 10);
};
const monthEnd = (start: string) => shift(monthStart(shift(start, 32)), -1);
const rupees = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
const pct = (a: number, b: number) => (b ? Math.round(((a - b) / Math.abs(b)) * 100) : null);

/** Income, expenses and net profit (paise, positive) between two dates. */
function pl(db: Db, from: string, to: string) {
  const r = db
    .prepare(`SELECT a.type, SUM(l.debit - l.credit) AS n FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.type IN ('income','expense') AND j.date >= ? AND j.date <= ? GROUP BY a.type`)
    .all(from, to) as { type: string; n: number }[];
  const income = -(r.find((x) => x.type === 'income')?.n ?? 0);
  const expenses = r.find((x) => x.type === 'expense')?.n ?? 0;
  return { income, expenses, net: income - expenses };
}

interface ExpLine { date: string; amount: number; account: string; who: string }

function expenseLines(db: Db, from: string, to: string): ExpLine[] {
  return (db
    .prepare(`SELECT j.date, l.debit - l.credit AS amount, a.name AS account, p.name AS party, j.narration, j.source
              FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id LEFT JOIN acc_parties p ON p.id = l.party_id
              WHERE a.type = 'expense' AND j.date >= ? AND j.date <= ? AND j.reverses_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM acc_journals r WHERE r.reverses_id = j.id) AND l.debit > 0`)
    .all(from, to) as { date: string; amount: number; account: string; party: string | null; narration: string; source: string }[])
    .map((r) => ({ date: r.date, amount: r.amount, account: r.account, who: r.party ?? (r.source === 'bank' ? counterparty(r.narration) : r.narration.split(' · ')[0]) }));
}

export function insights(db: Db, asOf: string): Insights {
  const thisM = monthStart(asOf);
  const lastM = monthStart(asOf, 1);
  const lyM = monthStart(asOf, 12);
  const cur = pl(db, thisM, asOf);
  const prev = pl(db, lastM, monthEnd(lastM));
  const ly = pl(db, lyM, monthEnd(lyM));
  const comparisons = (['income', 'expenses', 'net'] as const).map((k) => ({
    label: k === 'income' ? 'Income' : k === 'expenses' ? 'Expenses' : 'Net profit', current: cur[k], previous: prev[k], last_year: ly[k],
  }));
  const fy = financialYear(asOf);
  const daysIn = (Date.parse(asOf) - Date.parse(fy.from)) / DAY;
  const lfyFrom = shift(fy.from, -365);
  const ytdCur = pl(db, fy.from, asOf);
  const ytdPrev = pl(db, lfyFrom, shift(lfyFrom, daysIn));
  const ytd = (['income', 'expenses', 'net'] as const).map((k) => ({ label: k === 'income' ? 'Income' : k === 'expenses' ? 'Expenses' : 'Net profit', current: ytdCur[k], previous: ytdPrev[k] }));

  const trend = Array.from({ length: 12 }, (_, i) => {
    const s = monthStart(asOf, 11 - i);
    const p = pl(db, s, monthEnd(s));
    return { month: s.slice(0, 7), income: p.income, expenses: p.expenses };
  });

  // Categories and vendors: last 90 days, compared with the 90 days before.
  const recent = expenseLines(db, shift(asOf, -89), asOf);
  const before = expenseLines(db, shift(asOf, -179), shift(asOf, -90));
  const sumBy = (rows: ExpLine[], key: (r: ExpLine) => string) => {
    const m = new Map<string, { amount: number; count: number }>();
    for (const r of rows) {
      const k = key(r);
      const x = m.get(k) ?? { amount: 0, count: 0 };
      x.amount += r.amount;
      x.count++;
      m.set(k, x);
    }
    return m;
  };
  const catNow = sumBy(recent, (r) => r.account);
  const catBefore = sumBy(before, (r) => r.account);
  const top_categories = [...catNow].map(([name, v]) => ({ name, amount: v.amount, change: pct(v.amount, catBefore.get(name)?.amount ?? 0) })).sort((a, b) => b.amount - a.amount).slice(0, 8);
  const top_vendors = [...sumBy(recent, (r) => r.who)].filter(([n]) => n).map(([name, v]) => ({ name, ...v })).sort((a, b) => b.amount - a.amount).slice(0, 10);

  // Recurring: the same counterparty paid ≥3 times over the last year at regular gaps and similar amounts.
  const bank = db
    .prepare(`SELECT date, description, debit FROM acc_bank_lines WHERE debit > 0 AND status <> 'ignored' AND date >= ? AND date <= ? ORDER BY date`)
    .all(shift(asOf, -365), asOf) as { date: string; description: string; debit: number }[];
  const groups = new Map<string, { date: string; amount: number }[]>();
  for (const b of bank) {
    const k = counterparty(b.description);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push({ date: b.date, amount: b.debit });
  }
  const recurring: Insights['recurring'] = [];
  for (const [name, list] of groups) {
    if (list.length < 3) continue;
    const gaps = list.slice(1).map((x, i) => (Date.parse(x.date) - Date.parse(list[i].date)) / DAY).sort((a, b) => a - b);
    const gap = gaps[Math.floor(gaps.length / 2)];
    const amts = list.map((x) => x.amount);
    const mean = amts.reduce((s, v) => s + v, 0) / amts.length;
    const sd = Math.sqrt(amts.reduce((s, v) => s + (v - mean) ** 2, 0) / amts.length);
    const regular = gaps.every((g) => Math.abs(g - gap) <= Math.max(5, gap * 0.25));
    if (gap >= 6 && regular && sd / mean < 0.25) recurring.push({ name, amount: Math.round(mean), every_days: Math.round(gap), count: list.length, next: shift(list[list.length - 1].date, Math.round(gap)) });
  }
  recurring.sort((a, b) => b.amount - a.amount);

  // Anomalies: a payment far above that category's usual size (needs some history).
  const year = expenseLines(db, shift(asOf, -365), asOf);
  const byCat = new Map<string, number[]>();
  for (const r of year) byCat.set(r.account, [...(byCat.get(r.account) ?? []), r.amount]);
  const anomalies: Insights['anomalies'] = [];
  for (const r of recent) {
    const xs = byCat.get(r.account) ?? [];
    if (xs.length < 6) continue;
    const sorted = [...xs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    if (r.amount > median * 4 && r.amount > 500000) anomalies.push({ date: r.date, name: `${r.account}: ${r.who}`, amount: r.amount, reason: `${Math.round(r.amount / median)}× the usual ${rupees(median)}` });
  }
  anomalies.sort((a, b) => b.amount - a.amount).splice(10);

  // Possible duplicates: same amount to the same party within 3 days (bank debits and bills).
  const duplicates: Insights['duplicates'] = [];
  const recentBank = bank.filter((b) => b.date >= shift(asOf, -90));
  const seen = new Set<number>();
  recentBank.forEach((b, i) => {
    if (seen.has(i)) return;
    const who = counterparty(b.description);
    const same = recentBank.map((x, k) => ({ x, k })).filter(({ x, k }) => k !== i && !seen.has(k) && x.debit === b.debit && counterparty(x.description) === who && Math.abs(Date.parse(x.date) - Date.parse(b.date)) <= 3 * DAY);
    if (same.length) {
      same.forEach(({ k }) => seen.add(k));
      duplicates.push({ date: b.date, name: who, amount: b.debit, dates: [b.date, ...same.map(({ x }) => x.date)] });
    }
  });
  const bills = db
    .prepare(`SELECT d.date, p.name, d.total FROM acc_docs d JOIN acc_parties p ON p.id = d.party_id WHERE d.kind = 'bill' AND d.status = 'posted' AND d.date >= ? ORDER BY d.date`)
    .all(shift(asOf, -90)) as { date: string; name: string; total: number }[];
  bills.forEach((b, i) => {
    const twin = bills.find((x, k) => k > i && x.name === b.name && x.total === b.total && Math.abs(Date.parse(x.date) - Date.parse(b.date)) <= 7 * DAY);
    if (twin) duplicates.push({ date: b.date, name: `Bill from ${b.name}`, amount: b.total, dates: [b.date, twin.date] });
  });

  // Runway: cash and bank today ÷ average net cash outflow over the last 3 full months.
  const cash = (db.prepare(`SELECT COALESCE(SUM(l.debit - l.credit), 0) AS b FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id WHERE a.subtype IN ('cash','bank') AND j.date <= ?`).get(asOf) as { b: number }).b;
  const flow = (db.prepare(`SELECT COALESCE(SUM(l.debit - l.credit), 0) AS f FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
                            WHERE a.subtype IN ('cash','bank') AND j.date >= ? AND j.date <= ? AND j.source <> 'opening'`).get(monthStart(asOf, 3), shift(thisM, -1)) as { f: number }).f;
  const burn = flow < 0 ? Math.round(-flow / 3) : 0;
  const runway = { cash, monthly_burn: burn, months: burn ? Math.round((cash / burn) * 10) / 10 : null };

  // Plain-language summary.
  const summary: string[] = [];
  const mName = new Date(`${thisM}T00:00:00Z`).toLocaleString('en-IN', { month: 'long', timeZone: 'UTC' });
  const ch = pct(cur.income, prev.income);
  summary.push(`${mName} so far: income ${rupees(cur.income)}, expenses ${rupees(cur.expenses)}, ${cur.net >= 0 ? 'profit' : 'loss'} ${rupees(Math.abs(cur.net))}.`);
  if (ch != null) summary.push(`Last month's income was ${rupees(prev.income)}; this month is ${ch >= 0 ? 'up' : 'down'} ${Math.abs(ch)}% so far.`);
  const yo = pct(ytdCur.income, ytdPrev.income);
  if (yo != null) summary.push(`${fy.label} to date: income ${rupees(ytdCur.income)}, ${yo >= 0 ? 'up' : 'down'} ${Math.abs(yo)}% on the same period last year; net ${rupees(ytdCur.net)}.`);
  if (top_categories[0]) summary.push(`Biggest cost in the last 90 days: ${top_categories[0].name} (${rupees(top_categories[0].amount)}${top_categories[0].change != null ? `, ${top_categories[0].change >= 0 ? '+' : ''}${top_categories[0].change}% on the 90 days before` : ''}).`);
  if (runway.months != null) summary.push(`Cash and bank ${rupees(cash)}: about ${runway.months} months at the recent burn of ${rupees(burn)} a month.`);
  else if (cash) summary.push(`Cash and bank ${rupees(cash)}; cash grew over the last three months.`);
  if (duplicates.length) summary.push(`${duplicates.length} possible duplicate payment${duplicates.length > 1 ? 's' : ''} to check.`);
  if (anomalies.length) summary.push(`${anomalies.length} unusually large payment${anomalies.length > 1 ? 's' : ''} in the last 90 days.`);
  const unposted = (db.prepare("SELECT COUNT(*) AS n FROM acc_bank_lines WHERE status IN ('new','categorized')").get() as { n: number }).n;
  if (unposted) summary.push(`${unposted} bank lines are not in the books yet. Categorise and post them for complete figures.`);

  return { as_of: asOf, summary, comparisons, ytd, trend, top_categories, top_vendors, recurring: recurring.slice(0, 15), anomalies, duplicates: duplicates.slice(0, 15), runway };
}

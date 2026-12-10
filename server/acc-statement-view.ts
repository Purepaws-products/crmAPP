// Month-by-month picture of a bank account, straight from its imported statement lines.
// It reads only the bank lines, so it works before anything is posted to the books. Lines marked "ignored"
// are included: they are history for the ledger, but the money still moved.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { autoCategorize, categoryFor, counterparty, loadRules, saveRule } from './acc-rules.ts';
import { getBankAccount } from './acc-bank.ts';
import type { StatementMonth, StatementPayee, StatementView } from '../shared/accounts.ts';

interface Row { id: number; date: string; description: string; debit: number; credit: number; balance: number | null; category_id: number | null; status: string }
interface Line extends Row { who: string; cat: number | null }

const rupees = (p: number) => `${p < 0 ? '-' : ''}₹${Math.round(Math.abs(p) / 100).toLocaleString('en-IN')}`;
const monthEnd = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
const addMonths = (m: string, n: number) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const dayName = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const sum = (ls: Line[], k: 'debit' | 'credit') => ls.reduce((s, l) => s + l[k], 0);

const openingOf = (ls: Line[]) => (ls[0]?.balance == null ? null : ls[0].balance - ls[0].credit + ls[0].debit);
const closingOf = (ls: Line[]) => ls.at(-1)?.balance ?? null;

function lowest(ls: Line[]) {
  let low: { date: string; balance: number } | null = null;
  for (const l of ls) if (l.balance != null && (!low || l.balance < low.balance)) low = { date: l.date, balance: l.balance };
  return low;
}

/** A month is complete once later lines exist, or its own lines reach the last few days. */
const isComplete = (m: string, last: string) => last.slice(0, 7) > m || last >= `${m}-${String(Number(monthEnd(m).slice(8)) - 3).padStart(2, '0')}`;

/** `month` is YYYY-MM, 'all' for everything imported, or empty for the latest month. */
export function statementView(db: Db, bankId: number, month: string | null, today: string): StatementView {
  getBankAccount(db, bankId);
  const rows = db
    .prepare('SELECT id, date, description, debit, credit, balance, category_id, status FROM acc_bank_lines WHERE bank_account_id = ? ORDER BY date, id')
    .all(bankId) as unknown as Row[];
  if (!rows.length) return { months: [], month: null, detail: null, due: null };

  const rules = loadRules(db);
  const names = new Map((db.prepare('SELECT id, name FROM acc_accounts').all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
  const lines: Line[] = rows.map((r) => ({ ...r, who: counterparty(r.description) || 'Unknown', cat: r.category_id ?? categoryFor(rules, r) }));
  const last = lines[lines.length - 1].date;

  const byMonth = new Map<string, Line[]>();
  for (const l of lines) {
    const m = l.date.slice(0, 7);
    const list = byMonth.get(m);
    if (list) list.push(l);
    else byMonth.set(m, [l]);
  }
  let before: number | null = null;
  const months: StatementMonth[] = [...byMonth].map(([m, ls]) => {
    const opening = openingOf(ls);
    const closing = closingOf(ls);
    // The previous month's last balance should be where this month starts. If not, some lines were never imported.
    const gap = before != null && opening != null && before !== opening;
    before = closing;
    return { month: m, money_in: sum(ls, 'credit'), money_out: sum(ls, 'debit'), opening, closing, count: ls.length, complete: isComplete(m, last), gap };
  });

  const all = month === 'all';
  const picked = all ? 'all' : month && byMonth.has(month) ? month : last.slice(0, 7);
  const sel = all ? lines : byMonth.get(picked)!;

  // Compare with the month before, like for like: a part month is set against the same days.
  const cur = months.find((m) => m.month === picked);
  const prevMonth = all ? null : addMonths(picked, -1);
  let prevLines = prevMonth ? byMonth.get(prevMonth) ?? null : null;
  const upto = cur && !cur.complete ? last.slice(8) : null;
  if (prevLines && upto) prevLines = prevLines.filter((l) => l.date.slice(8) <= upto);

  const categories = (k: 'debit' | 'credit') => {
    const m = new Map<number | null, { amount: number; count: number }>();
    for (const l of sel) if (l[k]) {
      const x = m.get(l.cat) ?? { amount: 0, count: 0 };
      x.amount += l[k];
      x.count++;
      m.set(l.cat, x);
    }
    return [...m]
      .map(([id, v]) => ({ account_id: id, name: id == null ? 'Not sorted yet' : names.get(id) ?? '?', ...v, previous: prevLines ? sum(prevLines.filter((l) => l.cat === id), k) : null }))
      .sort((a, b) => b.amount - a.amount);
  };
  const payees = (k: 'debit' | 'credit', only?: (l: Line) => boolean): StatementPayee[] => {
    const m = new Map<string, StatementPayee>();
    for (const l of sel) if (l[k] && (!only || only(l))) {
      const x = m.get(l.who) ?? { name: l.who, direction: k, amount: 0, count: 0, account_id: l.cat, category: l.cat == null ? null : names.get(l.cat) ?? null };
      x.amount += l[k];
      x.count++;
      if (x.account_id !== l.cat) (x.account_id = null, x.category = 'Mixed');
      m.set(l.who, x);
    }
    return [...m.values()].sort((a, b) => b.amount - a.amount);
  };

  const unsorted = [...payees('debit', (l) => l.cat == null), ...payees('credit', (l) => l.cat == null)].sort((a, b) => b.amount - a.amount);
  const money_in = sum(sel, 'credit');
  const money_out = sum(sel, 'debit');
  const out_categories = categories('debit');
  const paid = payees('debit');
  const received = payees('credit');
  const low = lowest(sel);
  const opening = openingOf(sel);
  const closing = closingOf(sel);
  const previous = prevLines?.length ? { money_in: sum(prevLines, 'credit'), money_out: sum(prevLines, 'debit') } : null;
  const period = { from: sel[0].date, to: sel[sel.length - 1].date };
  const against = previous && prevMonth ? (upto ? `the same days of ${monthName(prevMonth)}` : monthName(prevMonth)) : null;

  // ---------- in plain words ----------
  const label = all
    ? `From ${dayName(period.from)} ${period.from.slice(0, 4)} to ${dayName(period.to)} ${period.to.slice(0, 4)}`
    : cur?.complete ? `In ${monthName(picked)}` : `So far in ${monthName(picked)} (to ${dayName(last)})`;
  const net = money_in - money_out;
  const summary = [
    `${label}, ${rupees(money_in)} came in and ${rupees(money_out)} went out${closing == null ? '' : `, so the balance ${net >= 0 ? 'rose' : 'fell'} by ${rupees(Math.abs(net))} to ${rupees(closing)}`}.`,
  ];
  if (previous) {
    const move = (a: number, b: number) => (!b ? 'up from nothing' : a === b ? 'the same' : `${a > b ? 'up' : 'down'} ${Math.round((Math.abs(a - b) / b) * 100)}%`);
    summary.push(`Against ${against}, money in is ${move(money_in, previous.money_in)} and money out is ${move(money_out, previous.money_out)}.`);
  }
  const share = (a: number, b: number) => `${Math.round((a / b) * 100)}%`;
  const topCost = out_categories.find((c) => c.account_id != null);
  if (topCost) summary.push(`The biggest sorted use of money is ${topCost.name}, at ${rupees(topCost.amount)} (${share(topCost.amount, money_out)} of money out).`);
  if (received[0]) summary.push(`${received[0].name} paid in the most: ${rupees(received[0].amount)}, ${share(received[0].amount, money_in)} of money in.`);
  if (low) summary.push(`The balance was lowest on ${dayName(low.date)}, at ${rupees(low.balance)}.`);

  // Balance at the end of each day that had a transaction.
  const daily = new Map<string, number>();
  for (const l of sel) if (l.balance != null) daily.set(l.date, l.balance);

  const lastFull = addMonths(today.slice(0, 7), -1);
  return {
    months,
    month: picked,
    due: isComplete(lastFull, last) ? null : lastFull,
    detail: {
      ...period, money_in, money_out, opening, closing, count: sel.length, lowest: low, previous, previous_label: against, summary,
      in_categories: categories('credit'),
      out_categories,
      paid: paid.slice(0, 12),
      received: received.slice(0, 12),
      unsorted,
      largest: [...sel].sort((a, b) => b.debit + b.credit - (a.debit + a.credit)).slice(0, 10)
        .map((l) => ({ id: l.id, date: l.date, name: l.who, debit: l.debit, credit: l.credit, category: l.cat == null ? null : names.get(l.cat) ?? null })),
      daily: [...daily].map(([date, balance]) => ({ date, balance })),
    },
  };
}

/** Puts every line of one payee in a category and remembers it for later statements. Posted lines stay as they are. */
export function sortPayee(db: Db, bankId: number, input: { name: string; direction: 'debit' | 'credit'; account_id: number }, actor: string) {
  const bank = getBankAccount(db, bankId);
  const acc = db.prepare('SELECT archived FROM acc_accounts WHERE id = ?').get(input.account_id) as { archived: number } | undefined;
  if (!acc || acc.archived || input.account_id === bank.account_id) throw new HttpError(400, 'Pick another active account');
  const mine = (db
    .prepare(`SELECT id, description FROM acc_bank_lines WHERE bank_account_id = ? AND ${input.direction === 'debit' ? 'debit' : 'credit'} > 0 AND status IN ('new','categorized','ignored')`)
    .all(bankId) as { id: number; description: string }[]).filter((l) => (counterparty(l.description) || 'Unknown') === input.name);
  if (!mine.length) throw new HttpError(404, 'No lines for that name can be changed');
  if (input.name !== 'Unknown') saveRule(db, { pattern: input.name, direction: input.direction, account_id: input.account_id }, actor);
  const rule = db.prepare('SELECT id FROM acc_rules WHERE pattern = ? AND direction = ?').get(input.name, input.direction) as { id: number } | undefined;
  transaction(db, () => {
    const set = db.prepare("UPDATE acc_bank_lines SET category_id = ?, rule_id = ?, status = CASE WHEN status = 'ignored' THEN status ELSE 'categorized' END WHERE id = ?");
    for (const l of mine) set.run(input.account_id, rule?.id ?? null, l.id);
  });
  autoCategorize(db); // the new rule may also cover the same name written differently
  return { updated: mine.length };
}

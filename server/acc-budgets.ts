// Monthly budgets for income and expense accounts, compared with actuals from the ledger.
import { transaction, type Db } from './db.ts';
import { audit } from './accounts.ts';
import { financialYear, type BudgetRow } from '../shared/accounts.ts';

export function fyMonths(fyStart: string) {
  const y = Number(financialYear(fyStart).from.slice(0, 4));
  return Array.from({ length: 12 }, (_, i) => {
    const m = (i + 3) % 12;
    return `${m < 3 ? y + 1 : y}-${String(m + 1).padStart(2, '0')}`;
  });
}

export function budgetVsActual(db: Db, fyDate: string): BudgetRow[] {
  const fy = financialYear(fyDate);
  const months = fyMonths(fy.from);
  const accounts = db.prepare("SELECT id, code, name, type FROM acc_accounts WHERE type IN ('income','expense') AND archived = 0 ORDER BY code").all() as { id: number; code: string; name: string; type: 'income' | 'expense' }[];
  const budgets = db.prepare('SELECT account_id, month, amount FROM acc_budgets WHERE month >= ? AND month <= ?').all(months[0], months[11]) as { account_id: number; month: string; amount: number }[];
  const actuals = db
    .prepare(`SELECT l.account_id, substr(j.date, 1, 7) AS month, SUM(l.debit - l.credit) AS net FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id
              WHERE j.date >= ? AND j.date <= ? GROUP BY l.account_id, month`)
    .all(fy.from, fy.to) as { account_id: number; month: string; net: number }[];
  return accounts
    .map((a) => {
      const sign = a.type === 'income' ? -1 : 1;
      const budget = months.map((m) => budgets.find((b) => b.account_id === a.id && b.month === m)?.amount ?? 0);
      const actual = months.map((m) => sign * (actuals.find((x) => x.account_id === a.id && x.month === m)?.net ?? 0));
      return { account_id: a.id, code: a.code, name: a.name, type: a.type, months, budget, actual };
    })
    .filter((r) => r.budget.some((v) => v) || r.actual.some((v) => v));
}

export function setBudgets(db: Db, rows: { account_id: number; month: string; amount: number }[], actor: string) {
  transaction(db, () => {
    const up = db.prepare('INSERT INTO acc_budgets (account_id, month, amount) VALUES (?, ?, ?) ON CONFLICT(account_id, month) DO UPDATE SET amount = excluded.amount');
    for (const r of rows) up.run(r.account_id, r.month, r.amount);
    audit(db, actor, 'set', 'budgets', null, { count: rows.length });
  });
}

/** Fills a year's budget from last year's actuals, raised by `upliftPct` percent. Existing figures are replaced. */
export function budgetFromLastYear(db: Db, fyDate: string, upliftPct: number, actor: string) {
  const fy = financialYear(fyDate);
  const last = budgetVsActual(db, `${Number(fy.from.slice(0, 4)) - 1}-06-01`);
  const months = fyMonths(fy.from);
  const rows = last.flatMap((r) => r.actual.map((v, i) => ({ account_id: r.account_id, month: months[i], amount: Math.max(0, Math.round(v * (1 + upliftPct / 100))) })));
  setBudgets(db, rows, actor);
  return rows.length;
}

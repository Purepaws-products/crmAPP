// Money screen: balances, safe-to-spend, cash forecast, this month's plan and the profit/growth rules,
// all read from the Accounts ledger.
import { getSetting, setSetting, type Db } from './db.ts';
import { audit } from './accounts.ts';
import { insights } from './acc-insights.ts';
import { listDocs } from './acc-docs.ts';
import { matchLine } from './acc-recon.ts';
import { autopostFrom } from './acc-autopost.ts';
import { compositionRate } from './acc-tax.ts';
import { DEFAULT_RULES, type Bucket, type BucketKey, type MoneyOverview, type MoneyRules, type RuleResult, type RuleSuggestion } from '../shared/money.ts';

const KEY = 'money_rules';
const DAY = 86_400_000;
const shift = (d: string, days: number) => new Date(Date.parse(`${d}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const monthStart = (d: string, back = 0) => {
  const x = new Date(`${d.slice(0, 7)}-01T00:00:00Z`);
  x.setUTCMonth(x.getUTCMonth() - back);
  return x.toISOString().slice(0, 10);
};
const rupees = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
const pct = (part: number, whole: number) => Math.round((part / whole) * 100);

/** Today in India, where the business is. */
export const todayIST = () => new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);

export function getRules(db: Db): MoneyRules {
  const saved = getSetting(db, KEY);
  return { ...DEFAULT_RULES, ...(saved ? (JSON.parse(saved) as Partial<MoneyRules>) : {}) };
}

export function setRules(db: Db, rules: MoneyRules, actor: string) {
  setSetting(db, KEY, JSON.stringify(rules));
  audit(db, actor, 'set', 'money_rules', null, rules);
}

// Entries that were reversed, and the reversals themselves, are left out of every flow.
const LIVE = `j.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM acc_journals x WHERE x.reverses_id = j.id) AND j.source <> 'opening'`;

const balanceOf = (db: Db, subtypes: string[], asOf: string) =>
  db
    .prepare(`SELECT a.name, COALESCE(SUM(l.debit - l.credit), 0) AS balance FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.subtype IN (${subtypes.map(() => '?').join(',')}) AND j.date <= ? GROUP BY a.id ORDER BY a.code`)
    .all(...subtypes, asOf) as { name: string; balance: number }[];
const total = (rows: { balance: number }[]) => rows.reduce((s, r) => s + r.balance, 0);

/** Money into and out of cash and bank. Transfers between our own accounts cancel out. */
function cashFlows(db: Db, from: string, to: string) {
  const rows = db
    .prepare(`SELECT SUM(l.debit - l.credit) AS n FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.subtype IN ('cash','bank') AND j.date >= ? AND j.date <= ? AND ${LIVE} GROUP BY j.id`)
    .all(from, to) as { n: number }[];
  return {
    money_in: rows.reduce((s, r) => s + Math.max(0, r.n), 0),
    money_out: rows.reduce((s, r) => s + Math.max(0, -r.n), 0),
  };
}

interface Totals extends Record<BucketKey, number> { sales: number }

/** Sales and spending by bucket between two dates (as booked, whether or not paid yet). */
function totals(db: Db, from: string, to: string): Totals {
  const rows = db
    .prepare(`SELECT a.type, a.subtype, a.system_key, SUM(l.debit - l.credit) AS n FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.type IN ('income','expense') AND j.date >= ? AND j.date <= ? GROUP BY a.id`)
    .all(from, to) as { type: string; subtype: string; system_key: string | null; n: number }[];
  const t: Totals = { sales: 0, materials: 0, delivery: 0, ads: 0, running: 0, tax: 0 };
  for (const r of rows) {
    if (r.type === 'income') {
      if (r.subtype === 'sales') t.sales -= r.n;
    } else if (r.subtype === 'depreciation') continue;
    else if (r.system_key === 'advertising') t.ads += r.n;
    else if (r.system_key === 'shipping_expense' || r.system_key === 'gateway_fees') t.delivery += r.n;
    else if (r.system_key === 'gst_expense') t.tax += r.n;
    else if (r.subtype === 'cogs') t.materials += r.n;
    else t.running += r.n;
  }
  return t;
}

/** The last three full months that had sales, added up. */
function history(db: Db, asOf: string) {
  const months = [1, 2, 3].map((back) => {
    const from = monthStart(asOf, back);
    return totals(db, from, shift(monthStart(asOf, back - 1), -1));
  });
  const used = months.filter((m) => m.sales > 0);
  const sum: Totals = { sales: 0, materials: 0, delivery: 0, ads: 0, running: 0, tax: 0 };
  for (const m of used) for (const k of Object.keys(sum) as (keyof Totals)[]) sum[k] += m[k];
  return { months, used: used.length, sum };
}

/** Sales needed per rupee of ads just to break even, from the other costs that grow with each sale. */
const breakEven = (materials: number, delivery: number) => {
  const margin = 100 - materials - delivery;
  return margin > 0 ? 100 / margin : null;
};

export function suggestRules(db: Db, asOf: string): RuleSuggestion {
  const { used, sum } = history(db, asOf);
  if (!used) return { rules: DEFAULT_RULES, months: 0, reasons: ['There is no full month of sales in the books yet, so these are general starting targets, not your numbers.'] };
  const reasons: string[] = [];
  // Aim a little better than today, never asking for more than 3 points of improvement at a time.
  const tighten = (label: string, actual: number, usual: number) => {
    const target = actual > usual ? actual - Math.min(3, actual - usual) : actual;
    reasons.push(actual > usual
      ? `${label} took ${actual}% of sales. Target ${target}%, a step towards ${usual}%.`
      : `${label} took ${actual}% of sales. Target: hold it there.`);
    return Math.min(90, Math.max(0, target));
  };
  const materials_pct = tighten('Materials and packaging', pct(sum.materials, sum.sales), DEFAULT_RULES.materials_pct);
  const delivery_pct = tighten('Delivery and payment fees', pct(sum.delivery, sum.sales), DEFAULT_RULES.delivery_pct);
  const ads_pct = tighten('Ads', pct(sum.ads, sum.sales), DEFAULT_RULES.ads_pct);
  const running_pct = tighten('Running costs', pct(sum.running, sum.sales), DEFAULT_RULES.running_pct);
  const left = 100 - materials_pct - delivery_pct - ads_pct - running_pct - Math.round(compositionRate(db));
  const profit_pct = Math.max(5, Math.min(30, left));
  reasons.push(left >= 5
    ? `That leaves about ${left}% to keep. Profit target ${profit_pct}%.`
    : `Those costs leave only ${left}% of sales. The profit target is set to ${profit_pct}%: raise prices or cut a cost to reach it.`);
  if (used < 3) reasons.push(`Worked out from only ${used} full month${used > 1 ? 's' : ''}, so check again later.`);
  return { rules: { ...getRules(db), materials_pct, delivery_pct, ads_pct, running_pct, profit_pct }, months: used, reasons };
}

function checkRules(db: Db, asOf: string, rules: MoneyRules, cash: number, cushion: number, overdue: number): RuleResult[] {
  const { months, used, sum } = history(db, asOf);
  const out: RuleResult[] = [];
  const unknown = (key: string, title: string, detail = 'Needs a full month of sales in the books.') => out.push({ key, title, status: 'unknown', detail, action: null });
  const limit = (key: string, title: string, spent: number, max: number, action: string) => {
    if (!used) return unknown(key, title);
    const now = pct(spent, sum.sales);
    out.push({ key, title, status: now <= max ? 'ok' : 'broken', detail: `Now ${now}% of sales (limit ${max}%).`, action: now <= max ? null : `${action} That is about ${rupees(Math.round((spent - (sum.sales * max) / 100) / used))} a month over.` });
  };

  const profitTitle = `Keep at least ${rules.profit_pct}% of sales as profit`;
  if (!used) unknown('profit', profitTitle);
  else {
    const kept = pct(sum.sales - sum.materials - sum.delivery - sum.ads - sum.running - sum.tax, sum.sales);
    out.push({ key: 'profit', title: profitTitle, status: kept >= rules.profit_pct ? 'ok' : 'broken', detail: `Now keeping ${kept}%.`, action: kept >= rules.profit_pct ? null : 'Fix the cost rules below, or raise the price of your best seller.' });
  }
  limit('materials', 'Keep materials and packaging in check', sum.materials, rules.materials_pct, 'Re-quote meat, spices and pouches, and check batch wastage.');
  limit('delivery', 'Keep delivery and payment fees in check', sum.delivery, rules.delivery_pct, 'Raise the free-shipping minimum or compare courier rates.');
  limit('ads', 'Keep ad spend in check', sum.ads, rules.ads_pct, 'Pause the weakest campaigns before adding any budget.');
  limit('running', 'Keep running costs in check', sum.running, rules.running_pct, 'Look through regular payments for ones you no longer need.');

  const need = used ? breakEven(pct(sum.materials, sum.sales), pct(sum.delivery, sum.sales)) : null;
  const roasTitle = 'Spend more on ads only when they pay for themselves';
  if (!used || !sum.ads) unknown('ad_return', roasTitle, 'Needs a full month with both sales and ad spend in the books.');
  else {
    const got = sum.sales / sum.ads;
    const good = need != null && got >= need;
    out.push({ key: 'ad_return', title: roasTitle, status: good ? 'ok' : 'broken', detail: `All sales are ${got.toFixed(1)}× ad spend${need ? `; break-even is ${need.toFixed(1)}×` : ''}. This counts every sale, not only those the ads brought.`, action: good ? null : 'Do not raise ad budgets. Cut the ads that bring no orders.' });
  }

  const growTitle = `Grow sales by ${rules.growth_pct}% a month`;
  if (!months[0].sales || !months[1].sales) unknown('growth', growTitle, 'Needs two full months of sales in the books.');
  else {
    const g = pct(months[0].sales - months[1].sales, months[1].sales);
    out.push({ key: 'growth', title: growTitle, status: g >= rules.growth_pct ? 'ok' : 'broken', detail: `Last month ${rupees(months[0].sales)}, ${g >= 0 ? 'up' : 'down'} ${Math.abs(g)}%.`, action: g >= rules.growth_pct ? null : 'Send a reorder offer to past customers and chase open shop leads.' });
  }

  const resTitle = `Hold ${rules.cushion_months} months of running costs in reserve`;
  if (!cushion) unknown('cushion', resTitle, 'No running costs in the books for the last three months.');
  else out.push({ key: 'cushion', title: resTitle, status: cash >= cushion ? 'ok' : 'broken', detail: `Cash ${rupees(cash)}, reserve needed ${rupees(cushion)}.`, action: cash >= cushion ? null : 'Put profit into the reserve first; hold back on equipment and extra ads.' });

  out.push({ key: 'collect', title: 'Collect money that is overdue', status: overdue ? 'broken' : 'ok', detail: overdue ? `${rupees(overdue)} is past its due date.` : 'Nothing overdue.', action: overdue ? 'Send payment reminders before taking new credit orders.' : null });
  return out;
}

export function moneyOverview(db: Db, asOf: string): MoneyOverview {
  const rules = getRules(db);
  const accounts = balanceOf(db, ['cash', 'bank'], asOf);
  const cash = total(accounts);
  const on_the_way = Math.max(0, total(balanceOf(db, ['clearing'], asOf)));
  const month = cashFlows(db, monthStart(asOf), asOf);

  const open = (kind: 'invoice' | 'bill') => listDocs(db, { kind, to: asOf, open: true });
  const sum = (docs: { outstanding: number }[]) => docs.reduce((s, d) => s + d.outstanding, 0);
  const invoices = open('invoice');
  const bills = open('bill');
  const overdue = sum(invoices.filter((d) => d.due_date < asOf));
  const in30 = shift(asOf, 30);
  const due30 = bills.filter((d) => d.due_date <= in30);
  const tax = Math.max(0, -total(balanceOf(db, ['tax'], asOf)));

  // Regular payments seen on the bank statement that fall in the next 30 days, skipping ones already billed.
  const billed = bills.map((b) => b.party_name.toLowerCase());
  const regular_items: { name: string; amount: number; date: string }[] = [];
  for (const r of insights(db, asOf).recurring) {
    const name = r.name.toLowerCase();
    if (/\b(gst|tds)\b/.test(name) || billed.some((b) => b.includes(name) || name.includes(b))) continue;
    if (r.next < shift(asOf, -10)) continue; // stopped: long past its usual date
    for (let d = r.next; d <= in30; d = shift(d, Math.max(6, r.every_days))) regular_items.push({ name: r.name, amount: r.amount, date: d < asOf ? asOf : d });
  }
  const regular = regular_items.reduce((s, r) => s + r.amount, 0);

  const past = history(db, asOf);
  const runningMonths = past.months.filter((m) => m.running > 0);
  const runningAvg = runningMonths.length ? runningMonths.reduce((s, m) => s + m.running, 0) / runningMonths.length : 0;
  const cushion = Math.round(runningAvg * rules.cushion_months);

  const safeAmount = cash + on_the_way - sum(due30) - tax - regular - cushion;

  // Forecast: "no new sales" takes away only what is already committed; "usual" follows the last 90 days.
  const first = (db.prepare(`SELECT MIN(j.date) AS d FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id WHERE a.subtype IN ('cash','bank') AND ${LIVE}`).get() as { d: string | null }).d;
  const days = first ? Math.min(90, Math.floor((Date.parse(asOf) - Date.parse(first)) / DAY) + 1) : 0;
  const flow = days ? cashFlows(db, shift(asOf, 1 - days), asOf) : null;
  const daily = flow && days >= 14 ? (flow.money_in - flow.money_out) / days : null;
  const forecast = [0, 7, 14, 21, 30].map((n) => {
    const date = shift(asOf, n);
    const committed = sum(due30.filter((b) => b.due_date <= date)) + regular_items.filter((r) => r.date <= date).reduce((s, r) => s + r.amount, 0) + (n >= 30 ? tax : 0);
    return { date, usual: daily == null ? null : Math.round(cash + daily * n), no_sales: cash + (n >= 7 ? on_the_way : 0) - committed };
  });

  // This month's plan: expected sales shared out by the rule targets.
  const mtd = totals(db, monthStart(asOf), asOf);
  const expected_sales = past.used ? Math.round(past.sum.sales / past.used) : mtd.sales;
  const basis = past.used ? `average of the last ${past.used} full month${past.used > 1 ? 's' : ''}` : 'sales so far this month (no full month yet)';
  const shares: [BucketKey, string, number][] = [
    ['materials', 'Materials and packaging', rules.materials_pct],
    ['delivery', 'Delivery and payment fees', rules.delivery_pct],
    ['ads', 'Ads', rules.ads_pct],
    ['running', 'Running costs', rules.running_pct],
    ['tax', 'GST', compositionRate(db)],
  ];
  const buckets: Bucket[] = shares.map(([key, label, p]) => ({ key, label, pct: p, planned: Math.round((expected_sales * p) / 100), spent: mtd[key] }));
  const keep = expected_sales - buckets.reduce((s, b) => s + b.planned, 0);
  const to_reserve = Math.max(0, Math.min(keep, cushion - cash));
  const to_growth = Math.max(0, keep - to_reserve);

  const results = checkRules(db, asOf, rules, cash, cushion, overdue);

  const warnings: string[] = [];
  if (safeAmount < 0) warnings.push(`You are ${rupees(-safeAmount)} short of covering bills, tax, regular payments and the reserve. Hold back new spending.`);
  const low = forecast.find((f) => f.usual != null && f.usual < 0);
  if (low) warnings.push(`At your usual pace, cash runs out around ${low.date}.`);
  for (const b of buckets) if (b.planned > 0 && b.spent > b.planned) warnings.push(`${b.label}: ${rupees(b.spent)} spent, ${rupees(b.spent - b.planned)} over this month's plan.`);

  const gaps: string[] = [];
  if (!autopostFrom(db)) gaps.push('Orders and purchases are not being booked. Set the books start date in Accounts, under Opening & lock.');
  const banks = db.prepare('SELECT a.name, MAX(l.date) AS last FROM acc_bank_accounts b JOIN acc_accounts a ON a.id = b.account_id LEFT JOIN acc_bank_lines l ON l.bank_account_id = b.id GROUP BY b.id').all() as { name: string; last: string | null }[];
  if (!banks.length) gaps.push('No bank statement has been uploaded, so the bank balance may be wrong.');
  for (const b of banks) if (b.last && b.last < shift(asOf, -10)) gaps.push(`${b.name} statement only goes up to ${b.last}. Upload a newer one.`);
  const unposted = (db.prepare("SELECT COUNT(*) AS n FROM acc_bank_lines WHERE status IN ('new','categorized')").get() as { n: number }).n;
  if (unposted) gaps.push(`${unposted} bank line${unposted > 1 ? 's are' : ' is'} not in the books yet.`);

  return {
    as_of: asOf, accounts, cash, on_the_way, month,
    to_collect: { total: sum(invoices), overdue },
    to_pay: { total: sum(bills), due_30: sum(due30) },
    safe: { amount: safeAmount, per_week: Math.max(0, Math.round((safeAmount * 7) / 30)), bills: sum(due30), tax, regular, cushion, regular_items },
    forecast,
    plan: { expected_sales, basis, buckets, keep, to_reserve, to_growth },
    rules, results, warnings, gaps,
  };
}

/** Entries already in the books for the same amount around the same day: a likely double entry. */
export function similarPayments(db: Db, amount: number, date: string) {
  return db
    .prepare(`SELECT j.date, j.narration FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id JOIN acc_accounts a ON a.id = l.account_id
              WHERE a.subtype IN ('cash','bank','credit_card','loan') AND l.credit = ? AND j.date >= ? AND j.date <= ? AND ${LIVE} ORDER BY j.date DESC LIMIT 5`)
    .all(amount, shift(date, -3), shift(date, 3)) as { date: string; narration: string }[];
}

/**
 * Before statement lines are posted: a withdrawal that was already typed in as an expense is matched to
 * that entry, so the same money is not booked twice.
 */
export function matchTypedExpenses(db: Db, lineIds: number[], actor: string) {
  let matched = 0;
  const line = db.prepare(`SELECT l.date, l.debit, b.account_id FROM acc_bank_lines l JOIN acc_bank_accounts b ON b.id = l.bank_account_id WHERE l.id = ? AND l.status = 'categorized' AND l.debit > 0`);
  const entry = db.prepare(`SELECT l.id FROM acc_lines l JOIN acc_journals j ON j.id = l.journal_id
    WHERE l.account_id = ? AND l.credit = ? AND j.source = 'expense' AND j.date >= ? AND j.date <= ? AND ${LIVE}
      AND NOT EXISTS (SELECT 1 FROM acc_recon r WHERE r.ledger_line_id = l.id)
    ORDER BY ABS(julianday(j.date) - julianday(?)), j.id LIMIT 1`);
  for (const id of lineIds) {
    const b = line.get(id) as { date: string; debit: number; account_id: number } | undefined;
    if (!b) continue;
    const e = entry.get(b.account_id, b.debit, shift(b.date, -3), shift(b.date, 3), b.date) as { id: number } | undefined;
    if (!e) continue;
    matchLine(db, id, e.id, 'auto', actor);
    matched++;
  }
  return matched;
}

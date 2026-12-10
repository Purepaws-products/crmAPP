// Accounts module: shared types. All money is in paise (integer) to avoid rounding drift.

export const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'income', 'expense'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** Finer grouping used by reports and automation. */
export const ACCOUNT_SUBTYPES = [
  'cash', 'bank', 'receivable', 'clearing', 'inventory', 'current_asset', 'fixed_asset', 'accum_depreciation',
  'payable', 'tax', 'current_liability', 'loan', 'credit_card',
  'equity', 'retained', 'opening',
  'sales', 'other_income',
  'cogs', 'expense', 'depreciation', 'suspense',
] as const;
export type AccountSubtype = (typeof ACCOUNT_SUBTYPES)[number];

export interface Account {
  id: number;
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  system_key: string | null;
  archived: boolean;
}

export interface JournalLineInput {
  account_id: number;
  debit: number; // paise
  credit: number; // paise
  memo?: string | null;
  party_id?: number | null;
}

export interface JournalInput {
  date: string; // YYYY-MM-DD
  narration: string;
  lines: JournalLineInput[];
}

export interface JournalLine extends JournalLineInput {
  id: number;
  account_code: string;
  account_name: string;
}

export interface Journal {
  id: number;
  date: string;
  narration: string;
  source: string;
  source_ref: string | null;
  reverses_id: number | null;
  reversed_by_id: number | null;
  created_at: string;
  created_by: string;
  total: number;
  lines: JournalLine[];
}

export interface TrialBalanceRow {
  account_id: number;
  code: string;
  name: string;
  type: AccountType;
  subtype: AccountSubtype;
  debit: number;
  credit: number;
  /** debit - credit */
  balance: number;
}

export interface LedgerEntry {
  journal_id: number;
  date: string;
  narration: string;
  source: string;
  memo: string | null;
  debit: number;
  credit: number;
  running: number;
}

export interface AccountLedger {
  account: Account;
  opening: number;
  closing: number;
  entries: LedgerEntry[];
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  entity: string;
  entity_id: number | null;
  detail: string;
}

export interface AccountsSettings {
  lock_date: string | null;
  fy_start_month: number; // 4 = April
  gst_scheme: 'composition';
  audit_ok: boolean;
}

export const toPaise = (rupees: number) => Math.round(rupees * 100);
export const fromPaise = (paise: number) => paise / 100;

/** Indian financial year (April–March) containing the date: returns e.g. { from: '2026-04-01', to: '2027-03-31' }. */
export function financialYear(date: string) {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return { from: `${start}-04-01`, to: `${start + 1}-03-31`, label: `FY ${start}-${String((start + 1) % 100).padStart(2, '0')}` };
}

// ---------- bank ----------

export const BANKS = [
  { id: 'hdfc', name: 'HDFC Bank' },
  { id: 'generic', name: 'Other bank (generic reader)' },
] as const;

export interface BankAccount {
  id: number;
  account_id: number;
  bank: string;
  number_last4: string | null;
  feed: string;
  name: string;
  code: string;
  ledger_balance: number;
  statement_balance: number | null;
  last_line_date: string | null;
  unposted: number;
}

export interface Statement {
  id: number;
  original_name: string | null;
  mime: string;
  size: number;
  parser: string;
  period_from: string | null;
  period_to: string | null;
  lines_total: number;
  lines_new: number;
  balance_breaks: number;
  imported_at: string;
}

export interface ImportResult {
  statement_id: number;
  parser: string;
  period_from: string;
  period_to: string;
  total: number;
  added: number;
  duplicates: number;
  balance_breaks: number;
  warnings: string[];
  /** Lines the rules categorised straight after import. */
  categorized?: number;
}

export interface StatementMonth { month: string; money_in: number; money_out: number; opening: number | null; closing: number | null; count: number; complete: boolean; gap: boolean }
export interface StatementPayee { name: string; direction: 'debit' | 'credit'; amount: number; count: number; account_id: number | null; category: string | null }
export interface StatementCategory { account_id: number | null; name: string; amount: number; count: number; previous: number | null }
export interface StatementDetail {
  from: string;
  to: string;
  money_in: number;
  money_out: number;
  opening: number | null;
  closing: number | null;
  count: number;
  lowest: { date: string; balance: number } | null;
  previous: { money_in: number; money_out: number } | null;
  previous_label: string | null;
  summary: string[];
  in_categories: StatementCategory[];
  out_categories: StatementCategory[];
  paid: StatementPayee[];
  received: StatementPayee[];
  unsorted: StatementPayee[];
  largest: { id: number; date: string; name: string; debit: number; credit: number; category: string | null }[];
  daily: { date: string; balance: number }[];
}
/** Monthly analysis of a bank account's statements. `due` is the last full month if its statement isn't in yet. */
export interface StatementView { months: StatementMonth[]; month: string | null; due: string | null; detail: StatementDetail | null }

export const BANK_LINE_STATUSES = ['new', 'categorized', 'posted', 'matched', 'ignored'] as const;
export type BankLineStatus = (typeof BANK_LINE_STATUSES)[number];

export interface BankLine {
  id: number;
  bank_account_id: number;
  date: string;
  value_date: string | null;
  description: string;
  ref: string | null;
  debit: number;
  credit: number;
  balance: number | null;
  status: BankLineStatus;
  category_id: number | null;
  category_name: string | null;
  party_id: number | null;
  rule_id: number | null;
  journal_id: number | null;
}

export interface Rule {
  id: number;
  pattern: string;
  direction: 'any' | 'debit' | 'credit';
  min_amount: number | null;
  max_amount: number | null;
  account_id: number;
  account_code: string;
  account_name: string;
  origin: 'builtin' | 'learned' | 'manual';
  active: boolean;
  hits: number;
}

// ---------- reports ----------

export const GRAINS = ['week', 'month', 'quarter', 'year'] as const;
export type Grain = (typeof GRAINS)[number] | 'total';

export interface ReportColumn {
  key: string;
  label: string;
  from: string;
  to: string;
}

export interface ReportRow {
  kind: 'heading' | 'account' | 'subtotal' | 'total';
  label: string;
  account_id?: number;
  code?: string;
  /** One value per column (paise), then `total`. Signs are already "natural" (income and expenses positive). */
  values: number[];
  total: number;
}

export interface Report {
  title: string;
  subtitle: string;
  columns: ReportColumn[];
  rows: ReportRow[];
  /** e.g. "Balance sheet balances" or a warning when it doesn't. */
  checks: { ok: boolean; message: string }[];
}

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Splits from..to into weeks (Mon–Sun), months, Indian FY quarters (Q1 = Apr–Jun) or financial years. */
export function splitPeriods(from: string, to: string, grain: Grain): ReportColumn[] {
  if (grain === 'total') return [{ key: 'total', label: 'Total', from, to }];
  const out: ReportColumn[] = [];
  let d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end) {
    let s: Date;
    let e: Date;
    let label: string;
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth();
    if (grain === 'week') {
      s = new Date(d);
      s.setUTCDate(s.getUTCDate() - ((s.getUTCDay() + 6) % 7));
      e = new Date(s);
      e.setUTCDate(e.getUTCDate() + 6);
      label = `${s.getUTCDate()} ${MON[s.getUTCMonth()]}`;
    } else if (grain === 'month') {
      s = new Date(Date.UTC(y, m, 1));
      e = new Date(Date.UTC(y, m + 1, 0));
      label = `${MON[m]} ${String(y).slice(2)}`;
    } else if (grain === 'quarter') {
      const fq = Math.floor(((m + 9) % 12) / 3); // 0 = Apr–Jun … 3 = Jan–Mar
      const fyStart = m >= 3 ? y : y - 1;
      s = new Date(Date.UTC(fq === 3 ? fyStart + 1 : fyStart, (fq * 3 + 3) % 12, 1));
      e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth() + 3, 0));
      label = `Q${fq + 1} ${String(fyStart).slice(2)}-${String(fyStart + 1).slice(2)}`;
    } else {
      const fy = m >= 3 ? y : y - 1;
      s = new Date(Date.UTC(fy, 3, 1));
      e = new Date(Date.UTC(fy + 1, 2, 31));
      label = `FY ${fy}-${String(fy + 1).slice(2)}`;
    }
    const cs = iso(s) < from ? from : iso(s);
    const ce = iso(e) > to ? to : iso(e);
    out.push({ key: cs, label, from: cs, to: ce });
    d = new Date(e);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// ---------- reconciliation ----------

export interface ReconCandidate {
  ledger_line_id: number;
  journal_id: number;
  date: string;
  narration: string;
  amount: number;
  days_apart: number;
  score: number;
}

export interface ReconSummary {
  as_of: string;
  statement_balance: number | null;
  books_balance: number;
  /** Statement lines not yet posted or matched (net, deposits positive). */
  bank_only: { count: number; net: number };
  /** Book entries on the bank account with no statement line (e.g. cheques not yet cleared). */
  books_only: { ledger_line_id: number; journal_id: number; date: string; narration: string; amount: number }[];
  books_only_net: number;
  /** Should be 0. Anything else means a missing statement or a wrong entry. */
  unexplained: number | null;
}

// ---------- parties, invoices, bills ----------

export interface Party {
  id: number;
  kind: 'customer' | 'vendor' | 'both';
  name: string;
  gstin: string | null;
  pan: string | null;
  phone: string | null;
  email: string | null;
  state_code: string | null;
  tds_section: string | null;
  notes: string | null;
  receivable: number; // outstanding on invoices (paise)
  payable: number; // outstanding on bills
}
export type PartyInput = Omit<Party, 'id' | 'receivable' | 'payable'>;

export interface DocLineInput {
  description: string;
  hsn?: string | null;
  qty: number;
  rate: number; // paise
  gst_rate?: number; // bills only
  account_id: number;
}

export interface DocInput {
  kind: 'invoice' | 'bill';
  number?: string | null; // invoices: blank = next number
  party_id: number;
  date: string;
  due_date?: string | null;
  notes?: string | null;
  lines: DocLineInput[];
}

export interface DocLine extends DocLineInput {
  id: number;
  taxable: number;
  tax: number;
}

export interface Doc {
  id: number;
  kind: 'invoice' | 'bill';
  number: string;
  party_id: number;
  party_name: string;
  date: string;
  due_date: string;
  status: 'posted' | 'void';
  total: number;
  tax_total: number;
  paid: number;
  outstanding: number;
  notes: string | null;
  source: string | null;
  journal_id: number | null;
  lines?: DocLine[];
  payments?: Payment[];
}

export interface PaymentInput {
  date: string;
  amount: number;
  tds?: number;
  tds_section?: string | null;
  account_id: number;
  reference?: string | null;
}

export interface Payment extends Required<Omit<PaymentInput, 'reference' | 'tds_section'>> {
  id: number;
  doc_id: number;
  reference: string | null;
  tds_section: string | null;
  journal_id: number | null;
  void: boolean;
}

export const AGE_BUCKETS = ['Not due', '1–30', '31–60', '61–90', '90+'] as const;
export interface AgeingRow {
  party_id: number;
  party_name: string;
  buckets: number[]; // one per AGE_BUCKETS
  total: number;
}

export interface AutopostResult {
  from: string | null; // null: books start date not set, nothing booked
  orders: number;
  purchases: number;
  reversed: number;
  errors: string[];
}

// ---------- expenses ----------

export interface ExpenseInput {
  date: string;
  party_id?: number | null;
  account_id: number;
  paid_from_id: number;
  amount: number;
  tax?: number;
  description: string;
  reference?: string | null;
}

export interface Attachment {
  id: number;
  original_name: string | null;
  mime: string;
  size: number;
}

export interface Expense extends Required<Omit<ExpenseInput, 'party_id' | 'reference'>> {
  id: number;
  party_id: number | null;
  party_name: string | null;
  account_name: string;
  paid_from_name: string;
  reference: string | null;
  journal_id: number | null;
  void: boolean;
  attachments: Attachment[];
}

// ---------- fixed assets ----------

/** Income-tax Act WDV rates by block (percent a year). Half rate when put to use for under 180 days in the year. */
export const WDV_RATES: Record<string, number> = { '1510': 15, '1520': 10, '1530': 40, '1540': 15 };

export interface AssetInput {
  name: string;
  account_id: number;
  purchase_date: string;
  put_to_use?: string | null;
  cost: number;
  salvage?: number;
  method: 'wdv' | 'slm';
  rate: number;
  /** Post the purchase now from this account (bank/cash/payable). Leave out when it's already in the books. */
  paid_from_id?: number | null;
  notes?: string | null;
}

export interface Asset {
  id: number;
  name: string;
  account_id: number;
  account_name: string;
  purchase_date: string;
  put_to_use: string;
  cost: number;
  salvage: number;
  method: 'wdv' | 'slm';
  rate: number;
  accumulated: number;
  book_value: number;
  disposed_on: string | null;
  notes: string | null;
}

export interface DepreciationLine {
  asset_id: number;
  name: string;
  opening: number;
  amount: number;
  half_year: boolean;
  posted: boolean;
}

// ---------- budgets ----------

export interface BudgetRow {
  account_id: number;
  code: string;
  name: string;
  type: 'income' | 'expense';
  months: string[]; // YYYY-MM, April → March
  budget: number[];
  actual: number[];
}

// ---------- GST (composition) and TDS: preparation figures for the CA, not filings ----------

export interface Cmp08 {
  label: string; // Q1 26-27
  from: string;
  to: string;
  turnover: number; // outward supplies (sales accounts, net of reversals)
  rate: number; // percent, e.g. 1 for manufacturers
  cgst: number;
  sgst: number;
  total: number;
  booked: boolean; // tax entry posted to the ledger
  out_of_state: { count: number; value: number }; // orders shipped outside Kerala: not allowed for composition dealers
  due: string; // 18th of the month after the quarter
}

export interface InwardSupplier {
  gstin: string;
  name: string;
  inter_state: boolean;
  bills: number;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
}

export interface HsnRow { hsn: string; description: string; qty: number; taxable: number; tax: number }

export interface Gstr4 {
  fy: string;
  quarters: Cmp08[];
  turnover: number;
  limit: number; // ₹1.5 crore
  inward_registered: InwardSupplier[];
  inward_unregistered: { bills: number; taxable: number; tax: number };
  hsn_outward: HsnRow[];
  hsn_inward: HsnRow[];
  warnings: string[];
}

export interface TdsDeducted {
  month: string; // YYYY-MM
  section: string;
  payments: number;
  paid: number; // gross amount paid/credited
  tds: number;
  due: string; // 7th of next month (30 April for March)
}

export interface TdsDeductee { party: string; pan: string | null; section: string; date: string; paid: number; tds: number; quarter: string }

export interface TdsSummary {
  fy: string;
  deducted: TdsDeducted[];
  deposited: number; // debits to TDS payable in the year
  payable_balance: number;
  deductees: TdsDeductee[];
  received: { party: string; pan: string | null; section: string; quarter: string; amount: number; tds: number }[];
  warnings: string[];
}

// ---------- insights ----------

export interface Insights {
  as_of: string;
  summary: string[]; // plain-language sentences
  comparisons: { label: string; current: number; previous: number; last_year: number }[]; // this month vs last month vs same month last year
  ytd: { label: string; current: number; previous: number }[]; // FY to date vs same period last FY
  trend: { month: string; income: number; expenses: number }[]; // last 12 months
  top_categories: { name: string; amount: number; change: number | null }[]; // last 90 days vs the 90 before
  top_vendors: { name: string; amount: number; count: number }[];
  recurring: { name: string; amount: number; every_days: number; count: number; next: string }[];
  anomalies: { date: string; name: string; amount: number; reason: string }[];
  duplicates: { date: string; name: string; amount: number; dates: string[] }[];
  runway: { cash: number; monthly_burn: number; months: number | null };
}

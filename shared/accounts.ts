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

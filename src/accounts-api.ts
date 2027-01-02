// React Query hooks for /api/accounts.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api.ts';
import type { StatementPayee, StatementView, Insights, Gstr4, TdsSummary, Asset, AssetInput, BudgetRow, DepreciationLine, Attachment, Expense, ExpenseInput, AutopostResult, AgeingRow, Doc, DocInput, Party, PartyInput, PaymentInput, Account, AccountLedger, AccountsSettings, AuditEntry, BankAccount, BankLine, ImportResult, Journal, JournalInput, ReconCandidate, ReconSummary, Report, Rule, Statement, TrialBalanceRow } from '../shared/accounts.ts';

const qs = (o: Record<string, string | number | null | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v != null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

export const useAccSettings = () => useQuery({ queryKey: ['acc', 'settings'], queryFn: () => request<AccountsSettings>('/accounts/settings') });
export const useAccounts = () => useQuery({ queryKey: ['acc', 'accounts'], queryFn: () => request<Account[]>('/accounts/accounts') });
export const useTrialBalance = (from: string | null, to: string | null) =>
  useQuery({ queryKey: ['acc', 'tb', from, to], queryFn: () => request<TrialBalanceRow[]>(`/accounts/trial-balance${qs({ from, to })}`) });
export const useJournals = (f: { from?: string; to?: string; q?: string; offset?: number }) =>
  useQuery({ queryKey: ['acc', 'journals', f], queryFn: () => request<{ total: number; journals: Journal[] }>(`/accounts/journals${qs(f)}`) });
export const useLedger = (id: number | null, from: string, to: string) =>
  useQuery({ queryKey: ['acc', 'ledger', id, from, to], enabled: id != null, queryFn: () => request<AccountLedger>(`/accounts/ledger/${id}${qs({ from, to })}`) });
export const useAudit = () => useQuery({ queryKey: ['acc', 'audit'], queryFn: () => request<AuditEntry[]>('/accounts/audit') });

function useAccMutation<V, R>(fn: (v: V) => Promise<R>) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: () => qc.invalidateQueries({ queryKey: ['acc'] }) });
}

export const usePostJournal = () => useAccMutation((j: JournalInput) => request<Journal>('/accounts/journals', json('POST', j)));
export const useReverseJournal = () =>
  useAccMutation((v: { id: number; date?: string | null; reason?: string }) => request<Journal>(`/accounts/journals/${v.id}/reverse`, json('POST', v)));
export const useSetLock = () => useAccMutation((date: string | null) => request<{ lock_date: string | null }>('/accounts/lock', json('PUT', { date })));
export const useCreateAccount = () =>
  useAccMutation((a: Pick<Account, 'code' | 'name' | 'type' | 'subtype'>) => request<Account>('/accounts/accounts', json('POST', a)));
export const useUpdateAccount = () =>
  useAccMutation(({ id, ...a }: Partial<Account> & { id: number }) => request<Account>(`/accounts/accounts/${id}`, json('PATCH', a)));
export const useSetOpening = () =>
  useAccMutation((v: { date: string; lines: { account_id: number; debit: number; credit: number }[] }) => request<Journal | null>('/accounts/opening', json('PUT', v)));

// ---------- bank ----------
export const useBanks = () => useQuery({ queryKey: ['acc', 'banks'], queryFn: () => request<BankAccount[]>('/accounts/banks') });
export const useStatements = (bankId: number | null) =>
  useQuery({ queryKey: ['acc', 'statements', bankId], enabled: bankId != null, queryFn: () => request<Statement[]>(`/accounts/banks/${bankId}/statements`) });
export const useBankLines = (f: { bank_account_id?: number | null; status?: string; q?: string; offset?: number }) =>
  useQuery({ queryKey: ['acc', 'bank-lines', f], queryFn: () => request<{ total: number; lines: BankLine[] }>(`/accounts/bank-lines${qs(f)}`) });
export const useCreateBank = () =>
  useAccMutation((b: { name: string; bank: string; number_last4?: string | null }) => request<BankAccount>('/accounts/banks', json('POST', b)));
export const useImportStatement = () =>
  useAccMutation(async (v: { bankId: number; file: File; password?: string }) => {
    const res = await fetch(`/api/accounts/banks/${v.bankId}/statements?name=${encodeURIComponent(v.file.name)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', ...(v.password ? { 'x-pdf-password': v.password } : {}) },
      body: v.file,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? res.statusText);
    return body as ImportResult;
  });
export const useStatementView = (bankId: number | null, month: string | null) =>
  useQuery({
    queryKey: ['acc', 'statement-view', bankId, month],
    enabled: bankId != null,
    placeholderData: (prev: StatementView | undefined) => prev,
    queryFn: () => request<StatementView>(`/accounts/banks/${bankId}/analysis${qs({ month })}`),
  });
export const useSortPayee = () =>
  useAccMutation((v: { bankId: number; account_id: number } & Pick<StatementPayee, 'name' | 'direction'>) =>
    request<{ updated: number }>(`/accounts/banks/${v.bankId}/payee`, json('POST', { name: v.name, direction: v.direction, account_id: v.account_id })));
export const statementUrl = (id: number) => `/api/accounts/statements/${id}/file`;

// ---------- categorisation ----------
type CatResult = { updated: number; skipped_posted: number; rules_learned: number; similar_updated: number };
export const useAutoCategorize = () => useAccMutation(() => request<{ updated: number }>('/accounts/bank-lines/auto', json('POST', {})));
export const useSetCategory = () =>
  useAccMutation((v: { ids: number[]; account_id: number; learn: boolean }) => request<CatResult>('/accounts/bank-lines/categorize', json('POST', v)));
export const useIgnoreLines = () => useAccMutation((v: { ids: number[]; ignore: boolean }) => request<{ updated: number }>('/accounts/bank-lines/ignore', json('POST', v)));
export const usePostLines = () =>
  useAccMutation((v: { ids?: number[]; bank_account_id?: number }) => request<{ posted: number; matched: number; errors: { id: number; error: string }[] }>('/accounts/bank-lines/post', json('POST', v)));
export const useUnpostLine = () => useAccMutation((id: number) => request<void>(`/accounts/bank-lines/${id}/unpost`, json('POST', {})));
export const useRules = () => useQuery({ queryKey: ['acc', 'rules'], queryFn: () => request<Rule[]>('/accounts/rules') });
export const useSaveRule = () =>
  useAccMutation(({ id, ...r }: { id?: number; pattern: string; direction: Rule['direction']; account_id: number; active?: boolean }) =>
    request<Rule[]>(id ? `/accounts/rules/${id}` : '/accounts/rules', json(id ? 'PUT' : 'POST', r)));

// ---------- reports ----------
export const useReport = (kind: 'pl' | 'bs' | 'cf' | 'tb', from: string, to: string, grain: string) =>
  useQuery({ queryKey: ['acc', 'report', kind, from, to, grain], queryFn: () => request<Report>(`/accounts/reports/${kind}${qs({ from, to, grain })}`) });

// ---------- reconciliation ----------
export const useRecon = (bankId: number | null, asOf: string) =>
  useQuery({
    queryKey: ['acc', 'recon', bankId, asOf],
    enabled: bankId != null,
    queryFn: () => request<{ summary: ReconSummary; suggestions: { bank_line_id: number; candidates: ReconCandidate[] }[] }>(`/accounts/banks/${bankId}/recon${qs({ as_of: asOf })}`),
  });
export const useAutoMatch = () => useAccMutation((bankId: number) => request<{ matched: number }>(`/accounts/banks/${bankId}/recon/auto`, json('POST', {})));
export const useMatchLine = () =>
  useAccMutation((v: { bankLineId: number; ledger_line_id: number }) => request<void>(`/accounts/bank-lines/${v.bankLineId}/match`, json('POST', { ledger_line_id: v.ledger_line_id })));
export const useUnmatchLine = () => useAccMutation((id: number) => request<void>(`/accounts/bank-lines/${id}/unmatch`, json('POST', {})));

// ---------- parties, invoices, bills ----------
export const useParties = () => useQuery({ queryKey: ['acc', 'parties'], queryFn: () => request<Party[]>('/accounts/parties') });
export const useSaveParty = () =>
  useAccMutation(({ id, ...p }: PartyInput & { id?: number }) => request<Party>(id ? `/accounts/parties/${id}` : '/accounts/parties', json(id ? 'PUT' : 'POST', p)));
export const useDocs = (f: { kind: 'invoice' | 'bill'; open?: string }) =>
  useQuery({ queryKey: ['acc', 'docs', f], queryFn: () => request<Doc[]>(`/accounts/docs${qs(f)}`) });
export const useDoc = (id: number | null) => useQuery({ queryKey: ['acc', 'doc', id], enabled: id != null, queryFn: () => request<Doc>(`/accounts/docs/${id}`) });
export const useCreateDoc = () => useAccMutation((d: DocInput) => request<Doc>('/accounts/docs', json('POST', d)));
export const useVoidDoc = () => useAccMutation((v: { id: number; reason?: string }) => request<Doc>(`/accounts/docs/${v.id}/void`, json('POST', { reason: v.reason })));
export const useAddPayment = () => useAccMutation(({ docId, ...p }: PaymentInput & { docId: number }) => request<Doc>(`/accounts/docs/${docId}/payments`, json('POST', p)));
export const useVoidPayment = () => useAccMutation((id: number) => request<void>(`/accounts/payments/${id}/void`, json('POST', {})));
export const useAgeing = (kind: 'invoice' | 'bill') => useQuery({ queryKey: ['acc', 'ageing', kind], queryFn: () => request<AgeingRow[]>(`/accounts/ageing${qs({ kind })}`) });

// ---------- auto-posting ----------
export const useAutopost = () => useAccMutation(() => request<AutopostResult>('/accounts/autopost', json('POST', {})));
export const useAutopostFrom = () => useQuery({ queryKey: ['acc', 'autopost-from'], queryFn: () => request<{ from: string | null }>('/accounts/autopost/from') });
export const useSetAutopostFrom = () => useAccMutation((from: string) => request<{ from: string }>('/accounts/autopost/from', json('PUT', { from })));

// ---------- expenses and attachments ----------
export const useExpenses = () => useQuery({ queryKey: ['acc', 'expenses'], queryFn: () => request<Expense[]>('/accounts/expenses') });
export const useCreateExpense = () => useAccMutation((e: ExpenseInput) => request<Expense>('/accounts/expenses', json('POST', e)));
export const useVoidExpense = () => useAccMutation((id: number) => request<Expense>(`/accounts/expenses/${id}/void`, json('POST', {})));
export const useDocAttachments = (id: number | null) =>
  useQuery({ queryKey: ['acc', 'doc-attachments', id], enabled: id != null, queryFn: () => request<Attachment[]>(`/accounts/docs/${id}/attachments`) });
export const useUploadAttachment = () =>
  useAccMutation(async (v: { entity: 'expenses' | 'docs'; id: number; file: File }) => {
    const res = await fetch(`/api/accounts/${v.entity}/${v.id}/attachments?name=${encodeURIComponent(v.file.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: v.file });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? res.statusText);
    return body as Attachment;
  });
export const attachmentUrl = (id: number) => `/api/accounts/attachments/${id}/file`;

// ---------- fixed assets, budgets ----------
export const useAssets = () => useQuery({ queryKey: ['acc', 'assets'], queryFn: () => request<Asset[]>('/accounts/assets') });
export const useCreateAsset = () => useAccMutation((a: AssetInput) => request<Asset>('/accounts/assets', json('POST', a)));
export const useDepreciation = (fy: string) => useQuery({ queryKey: ['acc', 'dep', fy], queryFn: () => request<DepreciationLine[]>(`/accounts/depreciation${qs({ fy })}`) });
export const usePostDepreciation = () => useAccMutation((fy: string) => request<{ posted: number }>('/accounts/depreciation', json('POST', { fy })));
export const useBudgets = (fy: string) => useQuery({ queryKey: ['acc', 'budgets', fy], queryFn: () => request<BudgetRow[]>(`/accounts/budgets${qs({ fy })}`) });
export const useSetBudgets = () => useAccMutation((rows: { account_id: number; month: string; amount: number }[]) => request<void>('/accounts/budgets', json('PUT', rows)));
export const useBudgetFromLastYear = () => useAccMutation((v: { fy: string; uplift: number }) => request<{ rows: number }>('/accounts/budgets/from-last-year', json('POST', v)));

// ---------- GST and TDS prep ----------
export const useGst = (fy: string) => useQuery({ queryKey: ['acc', 'gst', fy], queryFn: () => request<Gstr4>(`/accounts/gst${qs({ fy })}`) });
export const useTds = (fy: string) => useQuery({ queryKey: ['acc', 'tds', fy], queryFn: () => request<TdsSummary>(`/accounts/tds${qs({ fy })}`) });
export const useCompRate = () => useQuery({ queryKey: ['acc', 'comp-rate'], queryFn: () => request<{ rate: number }>('/accounts/gst/rate') });
export const useSetCompRate = () => useAccMutation((rate: number) => request<{ rate: number }>('/accounts/gst/rate', json('PUT', { rate })));
export const useBookGst = () => useAccMutation((quarter_from: string) => request<Journal>('/accounts/gst/book', json('POST', { quarter_from })));

// ---------- insights, exports ----------
export const useInsights = () => useQuery({ queryKey: ['acc', 'insights'], queryFn: () => request<Insights>('/accounts/insights') });
export const exportUrl = (kind: string, format: 'xlsx' | 'pdf', from: string, to: string, grain: string) => `/api/accounts/export/report${qs({ kind, format, from, to, grain })}`;
export const caPacketUrl = (fy: string) => `/api/accounts/export/ca-packet${qs({ fy })}`;

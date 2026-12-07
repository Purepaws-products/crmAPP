// React Query hooks for /api/accounts.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api.ts';
import type { Account, AccountLedger, AccountsSettings, AuditEntry, BankAccount, BankLine, ImportResult, Journal, JournalInput, Statement, TrialBalanceRow } from '../shared/accounts.ts';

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
export const statementUrl = (id: number) => `/api/accounts/statements/${id}/file`;

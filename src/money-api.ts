// React Query hooks for the Money screen. Keys start with 'acc' so any accounts change refreshes it.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api.ts';
import type { MoneyOverview, MoneyRules, RuleSuggestion } from '../shared/money.ts';

export const useMoney = () => useQuery({ queryKey: ['acc', 'money'], queryFn: () => request<MoneyOverview>('/accounts/money') });
export const useSuggestRules = () => useMutation({ mutationFn: () => request<RuleSuggestion>('/accounts/money/suggest') });
export const similarPayments = (amount: number, date: string) => request<{ date: string; narration: string }[]>(`/accounts/money/similar?amount=${amount}&date=${date}`);
export function useSaveRules() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (r: MoneyRules) => request<void>('/accounts/money/rules', { method: 'PUT', body: JSON.stringify(r) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['acc', 'money'] }),
  });
}

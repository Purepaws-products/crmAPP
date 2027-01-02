// Data for Ads → Insights (src/pages/AdIntel.tsx).
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { request } from './api.ts';
import type { AudienceIntel, Grain, IdeaList, IncomeMap, Performance } from '../shared/ad-intel.ts';
import type { AreaTier } from '../shared/google-plan.ts';
import type { GeoPick } from '../shared/ad-tests.ts';

export const usePerformance = (grain: Grain) =>
  useQuery({ queryKey: ['intel-performance', grain], queryFn: () => request<Performance>(`/marketing/intel/performance?grain=${grain}`), placeholderData: keepPreviousData });
export const useAudienceIntel = (months: number) =>
  useQuery({ queryKey: ['intel-audience', months], queryFn: () => request<AudienceIntel>(`/marketing/intel/audience?months=${months}`), placeholderData: keepPreviousData });
export const useIncomeMap = () => useQuery({ queryKey: ['intel-map'], queryFn: () => request<IncomeMap>('/marketing/intel/map') });
export const useAdIdeaList = (enabled = true) => useQuery({ queryKey: ['intel-ideas'], queryFn: () => request<IdeaList>('/marketing/intel/ideas'), enabled });

export function useClaudeIdeas() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<IdeaList>('/marketing/intel/ideas/claude', { method: 'POST' }),
    onSuccess: (r) => qc.setQueryData(['intel-ideas'], r),
  });
}

export function useSortPincode() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ pincode, tier }: { pincode: string; tier: AreaTier | null }) => request(`/marketing/google/plan/areas/${pincode}`, { method: 'PUT', body: JSON.stringify({ tier }) }),
    onSuccess: () => Promise.all([['intel-map'], ['intel-ideas'], ['google-plan']].map((queryKey) => qc.invalidateQueries({ queryKey }))),
  });
}

export const fetchStatePlaces = (states: string[]) => request<GeoPick[]>(`/marketing/intel/places?states=${encodeURIComponent(states.join('|'))}`);

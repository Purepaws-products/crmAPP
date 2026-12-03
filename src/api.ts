import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Activity,
  Analytics,
  EmailStatus,
  Workflow,
  WorkflowDetail,
  WorkflowInput,
  WorkflowStep,
  Lead,
  LeadWithActivities,
  Meta,
  Source,
  Stage,
  StoreSyncStatus,
} from '../shared/domain.ts';

export class ApiError extends Error {
  status: number;
  fieldErrors: Record<string, string[] | undefined>;
  constructor(status: number, message: string, fieldErrors: Record<string, string[] | undefined> = {}) {
    super(message);
    this.status = status;
    this.fieldErrors = fieldErrors;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Session expired or missing: let the app show the sign-in screen.
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('crm:unauthorized'));
    throw new ApiError(res.status, body.error ?? res.statusText, body.details?.fieldErrors);
  }
  if (res.status === 204) return undefined as T;
  return res.json() as Promise<T>;
}

export interface LeadFilters {
  search?: string;
  stage?: Stage | '';
  source?: Source | '';
  owner?: string;
  sort?: string;
  order?: 'asc' | 'desc';
}

export type LeadInput = {
  first_name: string;
  last_name: string;
  email: string;
  phone: string | null;
  company: string;
  title: string | null;
  source: Source;
  stage: Stage;
  value: number;
  owner: string;
  notes: string | null;
  expected_close_date: string | null;
};

const toQuery = (f: LeadFilters) => {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) params.set(k, String(v));
  const s = params.toString();
  return s ? `?${s}` : '';
};

// ---------- auth ----------

export const useAuth = () =>
  useQuery({
    queryKey: ['auth'],
    queryFn: () => request<{ required: boolean; authenticated: boolean }>('/auth/me'),
    staleTime: Infinity,
  });

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (password: string) => request('/auth/login', { method: 'POST', body: JSON.stringify({ password }) }),
    onSuccess: () => qc.invalidateQueries(),
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request('/auth/logout', { method: 'POST' }),
    onSuccess: () => {
      qc.clear();
      qc.invalidateQueries({ queryKey: ['auth'] });
    },
  });
}

// ---------- online store ----------

export const useStoreSync = () =>
  useQuery({
    queryKey: ['store-sync'],
    queryFn: () => request<StoreSyncStatus>('/integrations/woocommerce'),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  });

export function useRunStoreSync() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<StoreSyncStatus>('/integrations/woocommerce/sync', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries(),
  });
}

// ---------- queries ----------

export const useMeta = () => useQuery({ queryKey: ['meta'], queryFn: () => request<Meta>('/meta') });

export const useLeads = (filters: LeadFilters = {}) =>
  useQuery({
    queryKey: ['leads', filters],
    queryFn: () => request<Lead[]>(`/leads${toQuery(filters)}`),
    placeholderData: keepPreviousData,
  });

export const useLead = (id: number | null) =>
  useQuery({
    queryKey: ['lead', id],
    queryFn: () => request<LeadWithActivities>(`/leads/${id}`),
    enabled: id != null,
  });

export const useAnalytics = () =>
  useQuery({ queryKey: ['analytics'], queryFn: () => request<Analytics>('/analytics') });

// ---------- mutations ----------

function useInvalidateAll() {
  const qc = useQueryClient();
  return (leadId?: number) => {
    qc.invalidateQueries({ queryKey: ['leads'] });
    qc.invalidateQueries({ queryKey: ['analytics'] });
    qc.invalidateQueries({ queryKey: ['meta'] });
    if (leadId != null) qc.invalidateQueries({ queryKey: ['lead', leadId] });
  };
}

export function useCreateLead() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: (input: LeadInput) => request<Lead>('/leads', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export function useUpdateLead() {
  const qc = useQueryClient();
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: ({ id, patch }: { id: number; patch: Partial<LeadInput> }) =>
      request<Lead>(`/leads/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    // Optimistically update every cached lead list so drag-and-drop feels instant.
    onMutate: async ({ id, patch }) => {
      await qc.cancelQueries({ queryKey: ['leads'] });
      const snapshots = qc.getQueriesData<Lead[]>({ queryKey: ['leads'] });
      qc.setQueriesData<Lead[]>({ queryKey: ['leads'] }, (old) =>
        old?.map((l) => (l.id === id ? { ...l, ...patch } : l)),
      );
      return { snapshots };
    },
    onError: (_err, _vars, ctx) => {
      ctx?.snapshots.forEach(([key, data]) => qc.setQueryData(key, data));
    },
    onSettled: (_data, _err, { id }) => invalidate(id),
  });
}

export function useDeleteLead() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: (id: number) => request<void>(`/leads/${id}`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
  });
}

export function useAddActivity() {
  const invalidate = useInvalidateAll();
  return useMutation({
    mutationFn: ({ leadId, type, description }: { leadId: number; type: string; description: string }) =>
      request<Activity>(`/leads/${leadId}/activities`, {
        method: 'POST',
        body: JSON.stringify({ type, description }),
      }),
    onSuccess: (_d, { leadId }) => invalidate(leadId),
  });
}

export function useUnsubscribeLead() {
  const invalidate = useInvalidateAll();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => request<Lead>(`/leads/${id}/unsubscribe`, { method: 'POST' }),
    onSuccess: (_d, id) => {
      invalidate(id);
      qc.invalidateQueries({ queryKey: ['workflows'] });
      qc.invalidateQueries({ queryKey: ['workflow'] });
    },
  });
}

// ---------- workflows ----------

export const useEmailStatus = () =>
  useQuery({
    queryKey: ['email-status'],
    queryFn: () => request<EmailStatus>('/email/status'),
    refetchInterval: (q) => (q.state.data?.running ? 3000 : false),
  });

function useInvalidateWorkflows() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ['workflows'] });
    qc.invalidateQueries({ queryKey: ['workflow'] });
    qc.invalidateQueries({ queryKey: ['email-status'] });
  };
}

export function useRunWorkflows() {
  const invalidate = useInvalidateWorkflows();
  const invalidateLeads = useInvalidateAll();
  return useMutation({
    mutationFn: () => request<EmailStatus>('/email/run', { method: 'POST' }),
    onSettled: () => {
      invalidate();
      invalidateLeads();
    },
  });
}

export const useWorkflows = () => useQuery({ queryKey: ['workflows'], queryFn: () => request<Workflow[]>('/workflows') });

export const useWorkflow = (id: number | null) =>
  useQuery({
    queryKey: ['workflow', id],
    queryFn: () => request<WorkflowDetail>(`/workflows/${id}`),
    enabled: id != null,
  });

export function useSaveWorkflow() {
  const invalidate = useInvalidateWorkflows();
  return useMutation({
    mutationFn: ({ id, input }: { id: number | null; input: WorkflowInput }) =>
      id == null
        ? request<Workflow>('/workflows', { method: 'POST', body: JSON.stringify(input) })
        : request<Workflow>(`/workflows/${id}`, { method: 'PUT', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export function useSetWorkflowStatus() {
  const invalidate = useInvalidateWorkflows();
  return useMutation({
    mutationFn: ({ id, status }: { id: number; status: 'active' | 'paused' }) =>
      request<Workflow>(`/workflows/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
    onSuccess: () => invalidate(),
  });
}

export function useDeleteWorkflow() {
  const invalidate = useInvalidateWorkflows();
  return useMutation({
    mutationFn: (id: number) => request<void>(`/workflows/${id}`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
  });
}

export function useRemoveEnrollment() {
  const invalidate = useInvalidateWorkflows();
  return useMutation({
    mutationFn: ({ workflowId, enrollmentId }: { workflowId: number; enrollmentId: number }) =>
      request<void>(`/workflows/${workflowId}/enrollments/${enrollmentId}/remove`, { method: 'POST' }),
    onSuccess: () => invalidate(),
  });
}

export const useEmailPreview = (
  workflowId: number | null,
  step: Pick<WorkflowStep, 'subject' | 'body' | 'button_label'> | null,
  firstName?: string,
) =>
  useQuery({
    queryKey: ['email-preview', workflowId, step, firstName],
    queryFn: () =>
      request<{ subject: string; html: string }>('/email/preview', {
        method: 'POST',
        body: JSON.stringify({ step, first_name: firstName, workflow_id: workflowId }),
      }),
    enabled: !!step && !!step.subject.trim() && !!step.body.trim(),
    placeholderData: keepPreviousData,
  });

export function useSendTestEmail() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ workflowId, position, to }: { workflowId: number; position: number; to: string }) =>
      request<{ ok: true }>(`/workflows/${workflowId}/test`, { method: 'POST', body: JSON.stringify({ position, to }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-status'] }),
  });
}

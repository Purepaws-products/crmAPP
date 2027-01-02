import type { ErrorEntry } from '../shared/error-log.ts';
import type { HealthReport } from '../shared/health.ts';
import type { Overview } from '../shared/overview.ts';
import type { CompetitorInput, CompetitorReport } from '../shared/competitors.ts';
import type { SegmentCampaignInput, SegmentReport } from '../shared/segments.ts';
import type { CustomerReport } from '../shared/customers.ts';
import type { FunnelReport, RecoveryReport } from '../shared/funnel.ts';
import type { GoogleAdInput, GooglePlace, GoogleTest, GoogleTestInput, GoogleTestSuggestions } from '../shared/google-tests.ts';
import type { PackingList } from '../shared/packing.ts';
import type { GoogleInsights } from '../shared/google-insights.ts';
import type { AreaTier, GooglePlan, GooglePlanDraftInput } from '../shared/google-plan.ts';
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
import type {
  AdjustmentInput,
  Batch,
  BatchCompleteInput,
  BatchDetail,
  BatchStartInput,
  BatchStatus,
  Recipe,
  RecipeInput,
  RecipeSummary,
  BackupInfo,
  InventoryAlert,
  Item,
  ItemDetail,
  ItemStage,
  ItemSummary,
  Purchase,
  PurchaseBill,
  PurchaseInput,
  StockEntry,
  StockEntryInput,
  StockOverview,
  StockRow,
  Supplier,
} from '../shared/erp.ts';
import type { AdBalance } from '../shared/ad-balance.ts';
import type {
  AwbMatchResult,
  ManualDispatchResult,
  BulkAction,
  BulkResult,
  HomeStats,
  OfflineOrderInput,
  OrderBoard,
  OrderChannel,
  OrderDetail,
  OrderListPage,
  OrderScope,
  OrderSettings,
  OrderStage,
  QuarterlySales,
  SalesAnalytics,
  ShipPlan,
  ZohoSyncResult,
} from '../shared/orders.ts';
import type { ShippingStatus, ShippingSyncResult } from '../shared/shipping.ts';
import type { AdPlatform, AdReportStatus, AudienceKey, AudienceStatus, MarketingAnalysis, MarketingOverview, MarketingSettings, MetaAdsStatus } from '../shared/marketing.ts';
import type { AudienceProfile } from '../shared/audience.ts';
import type { AdAction, AdTest, AdTestInput, AdVariantInput, AdVariantWords, GeoPick, MetaAssets } from '../shared/ad-tests.ts';
import type {
  WaAudience,
  WaAutomation,
  WaBroadcast,
  WaBroadcastInput,
  WaChat,
  WaContact,
  WaThread,
  WaMessage,
  WaSettings,
  WaShopStatus,
  WaStatus,
} from '../shared/whatsapp.ts';
import type { SocialChannel, SocialChat, SocialSettings, SocialStatus, SocialThread, SocialTry } from '../shared/social.ts';
import type { OwnerSummaryStatus } from '../shared/owner-summary.ts';
import type { ProfitReport, ChargeImport } from '../shared/profit.ts';
import type { MaterialForecast, MaterialSettings } from '../shared/material-forecast.ts';
import type { B2bShop, B2bShopInput } from '../shared/b2b.ts';
import type { BuyerInsights, OutreachCampaign, OutreachReply, OutreachSettings, OutreachStatus, OutreachStep, Prospect, ProspectSearchInput } from '../shared/prospects.ts';
import type { BotChannel, BotContent, BotStatus, BotTryResult } from '../shared/bot.ts';

export class ApiError extends Error {
  status: number;
  fieldErrors: Record<string, string[] | undefined>;
  /** The server's details (e.g. Google's minimum budget), when it sent any. */
  details: Record<string, unknown> | null;
  constructor(status: number, message: string, fieldErrors: Record<string, string[] | undefined> = {}, details: Record<string, unknown> | null = null) {
    super(message);
    this.status = status;
    this.fieldErrors = fieldErrors;
    this.details = details;
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    // Session expired or missing: let the app show the sign-in screen.
    if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('crm:unauthorized'));
    throw new ApiError(res.status, body.error ?? res.statusText, body.details?.fieldErrors, body.details && typeof body.details === 'object' ? body.details : null);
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

// ---------- ERP: inventory, suppliers, purchases ----------

export type ItemInput = Partial<
  Pick<
    Item,
    | 'sku' | 'name' | 'stage' | 'category' | 'unit' | 'purchase_unit' | 'purchase_factor' | 'reorder_level'
    | 'regulated' | 'cold_storage' | 'shelf_life_days' | 'pack_grams' | 'sale_price' | 'is_bundle' | 'notes' | 'active'
  >
> & { components?: { component_id: number; quantity: number }[] };

export type SupplierInput = Pick<Supplier, 'name' | 'contact' | 'phone' | 'email' | 'gstin' | 'notes'>;

function useInvalidateErp() {
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ['erp'] });
}

export const useItems = (stage?: ItemStage) =>
  useQuery({
    queryKey: ['erp', 'items', stage ?? 'all'],
    queryFn: () => request<ItemSummary[]>(`/erp/items${stage ? `?stage=${stage}` : ''}`),
  });

export const useItem = (id: number | null) =>
  useQuery({
    queryKey: ['erp', 'item', id],
    queryFn: () => request<ItemDetail>(`/erp/items/${id}`),
    enabled: id != null,
  });

export const useInventoryAlerts = () =>
  useQuery({ queryKey: ['erp', 'alerts'], queryFn: () => request<InventoryAlert[]>('/erp/alerts') });

export function useSaveItem() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, input }: { id: number | null; input: ItemInput }) =>
      id == null
        ? request<Item>('/erp/items', { method: 'POST', body: JSON.stringify(input) })
        : request<ItemDetail>(`/erp/items/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

// ---------- stock app ----------

export const useStockOverview = (opts: { enabled?: boolean } = {}) =>
  useQuery({
    queryKey: ['erp', 'stock'],
    queryFn: () => request<StockOverview>('/erp/stock'),
    enabled: opts.enabled ?? true,
    refetchInterval: 60_000,
  });

export const useStockEntries = (filter: { itemId?: number; flagged?: boolean } = {}) =>
  useQuery({
    queryKey: ['erp', 'stock-entries', filter.itemId ?? 'all', !!filter.flagged],
    queryFn: () =>
      request<StockEntry[]>(
        `/erp/stock/entries?${new URLSearchParams({ ...(filter.itemId ? { item_id: String(filter.itemId) } : {}), ...(filter.flagged ? { flagged: '1' } : {}) })}`,
      ),
  });

export function useStockEntry() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (input: StockEntryInput) => request<StockEntry>('/erp/stock/entries', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: invalidate,
  });
}

export function useUndoStockEntry() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, by }: { id: number; by: string }) =>
      request<StockEntry>(`/erp/stock/entries/${id}/undo`, { method: 'POST', body: JSON.stringify({ by }) }),
    onSuccess: invalidate,
  });
}

export function useReviewStockEntry() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (id: number) => request<StockEntry>(`/erp/stock/entries/${id}/review`, { method: 'POST' }),
    onSuccess: invalidate,
  });
}

export function useSetAlertLevel() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, reorder_level }: { id: number; reorder_level: number | null }) =>
      request<StockRow | null>(`/erp/stock/items/${id}/level`, { method: 'PUT', body: JSON.stringify({ reorder_level }) }),
    onSuccess: invalidate,
  });
}

export function useAdjustStock() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, input }: { id: number; input: AdjustmentInput }) =>
      request<ItemDetail>(`/erp/items/${id}/adjust`, { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export const useSuppliers = () =>
  useQuery({ queryKey: ['erp', 'suppliers'], queryFn: () => request<Supplier[]>('/erp/suppliers') });

export function useSaveSupplier() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, input }: { id: number | null; input: SupplierInput }) =>
      id == null
        ? request<Supplier>('/erp/suppliers', { method: 'POST', body: JSON.stringify(input) })
        : request<Supplier>(`/erp/suppliers/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export function useDeleteSupplier() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (id: number) => request<void>(`/erp/suppliers/${id}`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
  });
}

export const usePurchases = (filter: { itemId?: number } = {}) =>
  useQuery({
    queryKey: ['erp', 'purchases', filter.itemId ?? 'all'],
    queryFn: () => request<Purchase[]>(`/erp/purchases${filter.itemId ? `?item_id=${filter.itemId}` : ''}`),
  });

export const usePurchase = (id: number | null) =>
  useQuery({
    queryKey: ['erp', 'purchase', id],
    queryFn: () => request<Purchase>(`/erp/purchases/${id}`),
    enabled: id != null,
  });

export function useRecordPurchase() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (input: PurchaseInput) => request<Purchase>('/erp/purchases', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export const useBackups = () =>
  useQuery({ queryKey: ['erp', 'backups'], queryFn: () => request<BackupInfo[]>('/erp/backups') });

export function useBackupNow() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: () => request<BackupInfo[]>('/erp/backups', { method: 'POST' }),
    onSuccess: () => invalidate(),
  });
}

// ---------- bills ----------

/** Sends a bill photo/PDF as the raw request body. */
export async function uploadBill(file: Blob, name: string): Promise<PurchaseBill> {
  const res = await fetch('/api/erp/bills', {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(name) },
    body: file,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) window.dispatchEvent(new Event('crm:unauthorized'));
    throw new ApiError(res.status, body.error ?? (res.status === 413 ? 'That file is too large' : res.statusText));
  }
  return res.json() as Promise<PurchaseBill>;
}

export const billUrl = (id: number) => `/api/erp/bills/${id}`;

export function useDeleteBill() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (id: number) => request<void>(`/erp/bills/${id}`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
  });
}

export function useAttachBills() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ purchaseId, ids }: { purchaseId: number; ids: number[] }) =>
      request<PurchaseBill[]>(`/erp/purchases/${purchaseId}/bills`, { method: 'POST', body: JSON.stringify({ bill_ids: ids }) }),
    onSuccess: () => invalidate(),
  });
}

// ---------- production: recipes and batches ----------

export const useRecipes = () =>
  useQuery({ queryKey: ['erp', 'recipes'], queryFn: () => request<RecipeSummary[]>('/erp/recipes') });

export const useRecipe = (productId: number | null) =>
  useQuery({
    queryKey: ['erp', 'recipe', productId],
    queryFn: () => request<Recipe | null>(`/erp/recipes/${productId}`),
    enabled: productId != null,
  });

export function useSaveRecipe() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ productId, input }: { productId: number; input: RecipeInput }) =>
      request<Recipe>(`/erp/recipes/${productId}`, { method: 'PUT', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export const useBatches = (open?: boolean) =>
  useQuery({
    queryKey: ['erp', 'batches', open ?? 'all'],
    queryFn: () => request<Batch[]>(`/erp/batches${open === undefined ? '' : `?open=${open ? 1 : 0}`}`),
  });

export const useBatch = (id: number | null) =>
  useQuery({
    queryKey: ['erp', 'batch', id],
    queryFn: () => request<BatchDetail>(`/erp/batches/${id}`),
    enabled: id != null,
  });

export function useStartBatch() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: (input: BatchStartInput) => request<BatchDetail>('/erp/batches', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export function useBatchStatus() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, status, note }: { id: number; status: BatchStatus; note?: string | null }) =>
      request<BatchDetail>(`/erp/batches/${id}/status`, { method: 'POST', body: JSON.stringify({ status, note: note ?? null }) }),
    onSuccess: () => invalidate(),
  });
}

export function useCompleteBatch() {
  const invalidate = useInvalidateErp();
  return useMutation({
    mutationFn: ({ id, input }: { id: number; input: BatchCompleteInput }) =>
      request<BatchDetail>(`/erp/batches/${id}/complete`, { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

// ---------- orders ----------

function useInvalidateOrders() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ['orders'] });
    qc.invalidateQueries({ queryKey: ['erp'] });
    qc.invalidateQueries({ queryKey: ['home'] });
  };
}

export const useOrders = (filter: { channel?: OrderChannel | ''; search?: string }) =>
  useQuery({
    queryKey: ['orders', 'board', filter],
    queryFn: () => {
      const p = new URLSearchParams();
      if (filter.channel) p.set('channel', filter.channel);
      if (filter.search?.trim()) p.set('search', filter.search.trim());
      return request<OrderBoard>(`/orders${p.size ? `?${p}` : ''}`);
    },
    placeholderData: keepPreviousData,
    refetchInterval: 60_000, // ages, timers and store updates stay fresh
  });

/** Ships orders handed to a courier counter by hand: no AWB yet. */
export function useManualDispatch() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (ids: number[]) => request<ManualDispatchResult>('/orders/manual-dispatch', { method: 'POST', body: JSON.stringify({ ids }) }),
    onSettled: invalidate,
  });
}
/** Moves, marks packed or cancels the selected orders; the server says which it left alone and why. */
export function useBulkOrders() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (v: { ids: number[]; action: BulkAction }) => request<BulkResult>('/orders/bulk', { method: 'POST', body: JSON.stringify(v) }),
    onSettled: invalidate,
  });
}
/** Text read from courier receipts or booking lists: sure matches are saved by the server. */
export function useMatchAwbs() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (texts: string[]) => request<AwbMatchResult>('/orders/awbs/match', { method: 'POST', body: JSON.stringify({ texts }) }),
    onSettled: invalidate,
  });
}
export const useAwbReader = () => useQuery({ queryKey: ['orders', 'awb-reader'], queryFn: () => request<{ ready: boolean }>('/orders/awbs/reader'), staleTime: 300_000 });
/** One receipt photo to the server, where Claude reads the slips on it. */
export async function readAwbPhoto(photo: Blob): Promise<{ slips: import('../shared/orders.ts').AwbSlip[] }> {
  const res = await fetch('/api/orders/awbs/photo', { method: 'POST', headers: { 'content-type': photo.type || 'image/jpeg' }, body: photo });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) window.dispatchEvent(new Event('crm:unauthorized'));
    throw new ApiError(res.status, body.error ?? res.statusText);
  }
  return res.json();
}
export function useMatchSlips() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: ({ slips, courier }: { slips: import('../shared/orders.ts').AwbSlip[]; courier: string | null }) =>
      request<import('../shared/orders.ts').AwbSlipResult>('/orders/awbs/match-slips', { method: 'POST', body: JSON.stringify({ slips, courier }) }),
    onSettled: invalidate,
  });
}
export function useApplyAwbs() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (picks: { order_id: number; awb: string; courier: string | null; photo?: string | null }[]) => request<{ saved: string[] }>('/orders/awbs/apply', { method: 'POST', body: JSON.stringify({ picks }) }),
    onSettled: invalidate,
  });
}

export const usePacking = () => useQuery({ queryKey: ['orders', 'packing'], queryFn: () => request<PackingList>('/orders/packing'), refetchInterval: 60_000 });
/** New → Packing for several orders at once; each customer is told their order is being packed. */
export function useStartPacking() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (ids: number[]) => request<{ moved: number; skipped: number }>('/orders/start-packing', { method: 'POST', body: JSON.stringify({ ids }) }),
    onSettled: invalidate,
  });
}

export function useSetPacked() {
  const qc = useQueryClient();
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (v: { ids: number[]; packed: boolean }) => request<PackingList>('/orders/packed', { method: 'POST', body: JSON.stringify(v) }),
    onSuccess: (list) => {
      qc.setQueryData(['orders', 'packing'], list);
      invalidate();
    },
    onError: () => qc.invalidateQueries({ queryKey: ['orders', 'packing'] }),
  });
}

export const useOrderList = (q: { scope: OrderScope; search: string; stage: OrderStage | ''; page: number }) =>
  useQuery({
    queryKey: ['orders', 'list', q],
    queryFn: () => {
      const p = new URLSearchParams({ page: String(q.page) });
      if (q.scope !== 'all') p.set('scope', q.scope);
      if (q.stage) p.set('stage', q.stage);
      if (q.search.trim()) p.set('search', q.search.trim());
      return request<OrderListPage>(`/orders/list?${p}`);
    },
    placeholderData: keepPreviousData,
  });

export const useQuarterSales = (q?: string) =>
  useQuery({
    queryKey: ['orders', 'sales', 'quarter', q ?? 'current'],
    queryFn: () => request<QuarterlySales>(`/orders/sales/quarter${q ? `?q=${q}` : ''}`),
    placeholderData: (prev) => prev,
  });
export const useSales = () => useQuery({ queryKey: ['orders', 'sales'], queryFn: () => request<SalesAnalytics>('/orders/sales') });

export const useOrder = (id: number | null) =>
  useQuery({ queryKey: ['orders', 'one', id], queryFn: () => request<OrderDetail>(`/orders/${id}`), enabled: id != null });

export const useShipPlan = (id: number | null) =>
  useQuery({ queryKey: ['orders', 'plan', id], queryFn: () => request<ShipPlan>(`/orders/${id}/ship-plan`), enabled: id != null });

export const useOrderSettings = () =>
  useQuery({ queryKey: ['orders', 'settings'], queryFn: () => request<OrderSettings>('/orders/settings') });

export type OrderActionName = 'ship' | 'deliver' | 'exception' | 'confirm-payment' | 'cancel' | 'tracking' | 'move';

export function useOrderAction() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: ({ id, action, body }: { id: number; action: OrderActionName; body?: unknown }) =>
      request<OrderDetail>(`/orders/${id}/${action}`, { method: action === 'tracking' ? 'PATCH' : 'POST', body: JSON.stringify(body ?? {}) }),
    onSuccess: () => invalidate(),
  });
}

export function useCreateOrder() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (input: OfflineOrderInput) => request<OrderDetail>('/orders', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => invalidate(),
  });
}

export function useSyncOrders() {
  const invalidate = useInvalidateOrders();
  return useMutation({ mutationFn: () => request<{ ok: true }>('/orders/sync', { method: 'POST' }), onSuccess: () => invalidate() });
}

export function useZohoSync() {
  const invalidate = useInvalidateOrders();
  return useMutation({ mutationFn: () => request<ZohoSyncResult>('/orders/zoho-sync', { method: 'POST' }), onSettled: () => invalidate() });
}

// ---------- shipping ----------

export const useShippingStatus = () =>
  useQuery({ queryKey: ['orders', 'shipping'], queryFn: () => request<ShippingStatus>('/orders/shipping') });

export function useShippingSync() {
  const invalidate = useInvalidateOrders();
  return useMutation({ mutationFn: () => request<ShippingSyncResult>('/orders/shipping/sync', { method: 'POST' }), onSettled: () => invalidate() });
}

export function useOrderEmailsSwitch() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (on: boolean) => request<{ on: boolean }>('/orders/shipping/emails', { method: 'PUT', body: JSON.stringify({ on }) }),
    onSuccess: () => invalidate(),
  });
}

/** Sends a photo of the courier slip as the raw request body. */
export async function uploadTrackingPhoto(orderId: number, file: Blob): Promise<OrderDetail> {
  const res = await fetch(`/api/orders/${orderId}/tracking-photo`, {
    method: 'POST',
    headers: { 'content-type': file.type || 'application/octet-stream' },
    body: file,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    if (res.status === 401) window.dispatchEvent(new Event('crm:unauthorized'));
    throw new ApiError(res.status, body.error ?? (res.status === 413 ? 'That photo is too large' : res.statusText));
  }
  return res.json() as Promise<OrderDetail>;
}

export const trackingPhotoUrl = (orderId: number, v?: string | number) => `/api/orders/${orderId}/tracking-photo${v ? `?v=${encodeURIComponent(String(v))}` : ''}`;

export function useRemoveTrackingPhoto() {
  const invalidate = useInvalidateOrders();
  return useMutation({
    mutationFn: (orderId: number) => request<OrderDetail>(`/orders/${orderId}/tracking-photo`, { method: 'DELETE' }),
    onSuccess: () => invalidate(),
  });
}

export const useHomeStats = () =>
  useQuery({ queryKey: ['home'], queryFn: () => request<HomeStats>('/home'), refetchInterval: 120_000 });

// ---------- WhatsApp ----------

export const useWaStatus = () =>
  useQuery({ queryKey: ['wa', 'status'], queryFn: () => request<WaStatus>('/whatsapp/status'), refetchInterval: 60_000 });

function useWaMutation<I, O>(fn: (input: I) => Promise<O>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => {
      if (data && typeof data === 'object' && 'automations' in data) qc.setQueryData(['wa', 'status'], data);
      qc.invalidateQueries({ queryKey: ['wa'] });
    },
  });
}

export const useWaAutomation = () =>
  useWaMutation(({ name, on }: { name: WaAutomation; on: boolean }) =>
    request<WaStatus>(`/whatsapp/automations/${name}`, { method: 'PUT', body: JSON.stringify({ on }) }),
  );

export interface WaAssistantTry {
  reply: string;
  action: 'reply' | 'send_catalog' | 'handoff' | 'contact';
  handoff_reason: string | null;
  contact_card: boolean;
}
export const useWaAssistantTry = () =>
  useMutation({
    mutationFn: (b: { message: string; phone?: string | null }) => request<WaAssistantTry>('/whatsapp/assistant/try', { method: 'POST', body: JSON.stringify(b) }),
  });

export const useWaSettings = () =>
  useWaMutation((s: Partial<WaSettings>) => request<WaStatus>('/whatsapp/settings', { method: 'PUT', body: JSON.stringify(s) }));

export const useWaRefreshTemplates = () => useWaMutation(() => request<WaStatus>('/whatsapp/templates/refresh', { method: 'POST' }));

export const useWaRegisterWebhook = () => useWaMutation(() => request<{ ok: true }>('/whatsapp/webhook/register', { method: 'POST' }));

export const useWaTest = () =>
  useWaMutation((b: { phone: string; template: string }) => request<{ ok: true; id: string }>('/whatsapp/test', { method: 'POST', body: JSON.stringify(b) }));

export const useWaMessages = (status: '' | 'problems') =>
  useQuery({
    queryKey: ['wa', 'messages', status],
    queryFn: () => request<WaMessage[]>(`/whatsapp/messages${status ? `?status=${status}` : ''}`),
    refetchInterval: 60_000,
  });

export const useWaContacts = (filter: 'opted_in' | 'opted_out') =>
  useQuery({ queryKey: ['wa', 'contacts', filter], queryFn: () => request<WaContact[]>(`/whatsapp/contacts?filter=${filter}`) });

export const useWaContact = (phone: string | null | undefined) =>
  useQuery({
    queryKey: ['wa', 'contact', phone],
    queryFn: () => request<WaContact | null>(`/whatsapp/contact?phone=${encodeURIComponent(phone!)}`),
    enabled: !!phone,
  });

export const useWaSetOptIn = () =>
  useWaMutation((b: { phone: string; name?: string | null; opt_in: boolean }) =>
    request<WaContact>('/whatsapp/contact', { method: 'PUT', body: JSON.stringify(b) }),
  );

export const useWaAudience = (audience: WaAudience, days: number) =>
  useQuery({
    queryKey: ['wa', 'audience', audience, days],
    queryFn: () => request<{ count: number }>(`/whatsapp/audience?audience=${audience}${audience === 'lapsed' ? `&days=${days}` : ''}`),
  });

export const useWaBroadcasts = () => useQuery({ queryKey: ['wa', 'broadcasts'], queryFn: () => request<WaBroadcast[]>('/whatsapp/broadcasts') });

export const useWaCreateBroadcast = () =>
  useWaMutation((b: WaBroadcastInput) => request<WaBroadcast>('/whatsapp/broadcasts', { method: 'POST', body: JSON.stringify(b) }));

export const useWaSubmitTemplates = () =>
  useWaMutation(() => request<{ results: { name: string; ok: boolean; error?: string }[]; status: WaStatus }>('/whatsapp/templates/submit', { method: 'POST' }));

export const useWaChats = (search: string) =>
  useQuery({
    queryKey: ['wa', 'chats', search],
    queryFn: () => request<WaChat[]>(`/whatsapp/chats${search.trim() ? `?search=${encodeURIComponent(search.trim())}` : ''}`),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });

export const useWaThread = (phone: string | null) =>
  useQuery({
    queryKey: ['wa', 'thread', phone],
    queryFn: () => request<WaThread>(`/whatsapp/chats/${encodeURIComponent(phone!)}`),
    enabled: !!phone,
    refetchInterval: 10_000,
  });

export function useWaMarkRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (phone: string) => request<{ ok: true }>(`/whatsapp/chats/${encodeURIComponent(phone)}/read`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['wa', 'chats'] });
      qc.invalidateQueries({ queryKey: ['home'] });
    },
  });
}

export function useWaReply() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ phone, text }: { phone: string; text: string }) =>
      request<WaThread>(`/whatsapp/chats/${encodeURIComponent(phone)}/reply`, { method: 'POST', body: JSON.stringify({ text }) }),
    onSuccess: (t) => {
      qc.setQueryData(['wa', 'thread', t.phone], t);
      qc.invalidateQueries({ queryKey: ['wa', 'chats'] });
      qc.invalidateQueries({ queryKey: ['home'] });
    },
  });
}

// ---------- WhatsApp shop ----------

export const useWaShop = () => useQuery({ queryKey: ['wa', 'shop'], queryFn: () => request<WaShopStatus>('/whatsapp/shop'), refetchInterval: 60_000 });

function useShopMutation<I>(fn: (input: I) => Promise<WaShopStatus>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => {
      qc.setQueryData(['wa', 'shop'], data);
      qc.invalidateQueries({ queryKey: ['orders'] });
    },
  });
}

export const useWaShopSave = () =>
  useShopMutation((b: { catalog_id?: string | null; pay_config?: string | null; on?: boolean }) =>
    request<WaShopStatus>('/whatsapp/shop', { method: 'PUT', body: JSON.stringify(b) }),
  );
export const useWaShopSync = () => useShopMutation(() => request<WaShopStatus>('/whatsapp/shop/sync', { method: 'POST' }));
export const useWaStorePush = () =>
  useShopMutation((on: boolean) => request<WaShopStatus>('/whatsapp/shop/store-push', { method: 'PUT', body: JSON.stringify({ on }) }));
export const useWaShopShipping = () => useShopMutation(() => request<WaShopStatus>('/whatsapp/shop/shipping', { method: 'POST' }));
export const useWaShopShow = () => useMutation({ mutationFn: () => request<{ ok: true }>('/whatsapp/shop/show', { method: 'POST' }) });
export const useWaCartPay = () => useShopMutation((id: number) => request<WaShopStatus>(`/whatsapp/carts/${id}/pay`, { method: 'POST' }));

export function useWaSendShop() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (phone: string) => request<WaThread>(`/whatsapp/chats/${encodeURIComponent(phone)}/shop`, { method: 'POST' }),
    onSuccess: (t) => qc.setQueryData(['wa', 'thread', t.phone], t),
  });
}

// ---------- marketing ----------

export const useMarketingStatus = () =>
  useQuery({
    queryKey: ['marketing-status'],
    queryFn: () => request<MetaAdsStatus>('/marketing/status'),
    refetchInterval: (q) => (q.state.data?.running ? 4000 : false),
  });

export const useAdAnalytics = (from: string, to: string) =>
  useQuery({
    queryKey: ['ad-analytics', from, to],
    queryFn: () => request<import('../shared/ad-analytics.ts').AdAnalytics>(`/marketing/analytics?from=${from}&to=${to}`),
    placeholderData: keepPreviousData,
  });
export const useMarketingOverview = (from: string, to: string, platform: AdPlatform = 'meta') =>
  useQuery({
    queryKey: ['marketing-overview', from, to, platform],
    queryFn: () => request<MarketingOverview>(`/marketing/overview?from=${from}&to=${to}&platform=${platform}`),
    placeholderData: keepPreviousData,
  });

export const useGoogleAdsStatus = () =>
  useQuery({
    queryKey: ['google-ads-status'],
    queryFn: () => request<MetaAdsStatus>('/marketing/google/status'),
    refetchInterval: (q) => (q.state.data?.running ? 4000 : false),
  });
export function useSyncGoogleAds() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<MetaAdsStatus>('/marketing/google/sync', { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(['google-ads-status'], s),
    onSettled: () => qc.invalidateQueries({ queryKey: ['marketing-overview'] }),
  });
}

export function useSyncMetaAds() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<MetaAdsStatus>('/marketing/meta/sync', { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(['marketing-status'], s),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['marketing-overview'] });
      qc.invalidateQueries({ queryKey: ['who-buys'] });
    },
  });
}

export function useSaveMarketingSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: MarketingSettings) => request<MarketingSettings>('/marketing/settings', { method: 'PUT', body: JSON.stringify(s) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-overview'] }),
  });
}

export function useSetCampaignCoupon() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, code, platform = 'meta' }: { id: string; code: string | null; platform?: 'meta' | 'google' }) =>
      request<{ ok: true }>(`/marketing/campaigns/${encodeURIComponent(id)}/coupon`, { method: 'PUT', body: JSON.stringify({ code, platform }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-overview'] }),
  });
}

export function useWriteAdAnalysis() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: { from: string; to: string; platform?: 'meta' | 'google' }) => request<MarketingAnalysis>('/marketing/analysis', { method: 'POST', body: JSON.stringify(p) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['marketing-overview'] }),
  });
}

export const useAdReport = () => useQuery({ queryKey: ['ads-report'], queryFn: () => request<AdReportStatus>('/marketing/report') });

export function useSaveAdReport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: { enabled: boolean; emails: string[]; phones: string[]; alerts: boolean }) =>
      request<AdReportStatus>('/marketing/report', { method: 'PUT', body: JSON.stringify(s) }),
    onSuccess: (s) => qc.setQueryData(['ads-report'], s),
  });
}

export const useSendTestAdReport = () =>
  useMutation({ mutationFn: () => request<{ sent: string[]; text: string }>('/marketing/report/test', { method: 'POST' }) });

export const useAudiences = () => useQuery({ queryKey: ['meta-audiences'], queryFn: () => request<AudienceStatus[]>('/marketing/audiences') });

export const useGoogleAudiences = () => useQuery({ queryKey: ['google-audiences'], queryFn: () => request<AudienceStatus[]>('/marketing/google/audiences') });
export function useSendGoogleAudience() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: AudienceKey) => request<AudienceStatus[]>(`/marketing/google/audiences/${key}/send`, { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(['google-audiences'], s),
  });
}

export function useSendAudience() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (key: AudienceKey | 'lookalike') =>
      request<AudienceStatus[]>(key === 'lookalike' ? '/marketing/audiences/lookalike' : `/marketing/audiences/${key}/send`, { method: 'POST' }),
    onSuccess: (s) => qc.setQueryData(['meta-audiences'], s),
  });
}

// ---------- Who buys ----------

/** syncedAt: the last Google sync, so the details reload once a sync finishes. */
export const useGoogleInsights = (syncedAt: string | null) =>
  useQuery({ queryKey: ['google-insights', syncedAt], queryFn: () => request<GoogleInsights>('/marketing/google/insights') });
// The Google planner: why it isn't selling, who buys, and the settings the app picks.
export const useGooglePlan = (syncedAt: string | null) => useQuery({ queryKey: ['google-plan', syncedAt], queryFn: () => request<GooglePlan>('/marketing/google/plan') });
function usePlanChange<V, R>(fn: (v: V) => Promise<R>, plan: (r: R) => GooglePlan) {
  const qc = useQueryClient();
  return useMutation({ mutationFn: fn, onSuccess: (r) => qc.setQueriesData({ queryKey: ['google-plan'] }, plan(r)) });
}
export const useSetAreaTier = () =>
  usePlanChange(({ pincode, tier }: { pincode: string; tier: AreaTier | null }) => request<GooglePlan>(`/marketing/google/plan/areas/${pincode}`, { method: 'PUT', body: JSON.stringify({ tier }) }), (p) => p);
export const useConfirmPurchase = () => usePlanChange((on: boolean) => request<GooglePlan>('/marketing/google/plan/purchase', { method: 'PUT', body: JSON.stringify({ on }) }), (p) => p);
export const useBlockSearches = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (terms: string[]) => request<{ blocked: number; campaigns: number; plan: GooglePlan }>('/marketing/google/plan/block', { method: 'POST', body: JSON.stringify({ terms }) }),
    onSuccess: (r) => {
      qc.setQueriesData({ queryKey: ['google-plan'] }, r.plan);
      qc.invalidateQueries({ queryKey: ['google-insights'] });
    },
  });
};
export const usePlanDraft = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: GooglePlanDraftInput) => request<{ test: GoogleTest; missing: string[] }>('/marketing/google/plan/draft', { method: 'POST', body: JSON.stringify(v) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['google-tests'] });
      qc.invalidateQueries({ queryKey: ['google-plan'] });
    },
  });
};
export const useWhoBuys = () => useQuery({ queryKey: ['who-buys'], queryFn: () => request<AudienceProfile>('/marketing/who-buys') });
/** The suggested states as Meta location keys (empty: all India). */
export const fetchWhoBuysPlaces = () => request<GeoPick[]>('/marketing/who-buys/places');

// ---------- Creative tests (Ads step 4) ----------

type TestWithActions = AdTest & { actions: AdAction[] };
const testKey = (id: number) => ['ad-test', id];

export const useAdTests = () => useQuery({ queryKey: ['ad-tests'], queryFn: () => request<AdTest[]>('/marketing/tests') });
export const useAdTest = (id: number) => useQuery({ queryKey: testKey(id), queryFn: () => request<TestWithActions>(`/marketing/tests/${id}`), enabled: id > 0 });
export const useMetaAssets = (enabled = true) =>
  useQuery({ queryKey: ['meta-assets'], queryFn: () => request<MetaAssets>('/marketing/meta/assets'), enabled, staleTime: 10 * 60_000, retry: false });
export const useMetaLocations = (q: string) =>
  useQuery({ queryKey: ['meta-locations', q], queryFn: () => request<GeoPick[]>(`/marketing/meta/locations?q=${encodeURIComponent(q)}`), enabled: q.trim().length >= 2, staleTime: 60 * 60_000 });

export async function uploadAdImage(file: File) {
  const res = await fetch('/api/marketing/meta/images', { method: 'POST', headers: { 'content-type': file.type }, body: file });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? res.statusText);
  }
  return res.json() as Promise<{ hash: string; url: string | null }>;
}

/** A picture already cut to Google's size, added to the Google Ads asset library. */
export async function uploadGoogleImage(blob: Blob, kind: 'landscape' | 'square' | 'logo') {
  const res = await fetch(`/api/marketing/google/images?kind=${kind}`, { method: 'POST', headers: { 'content-type': blob.type || 'image/jpeg' }, body: blob });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? res.statusText);
  }
  return res.json() as Promise<{ asset: string }>;
}

/** Any change to one test: the server returns the test, which refreshes the list too. */
function useTestMutation<V>(fn: (v: V) => Promise<AdTest>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (t) => {
      qc.invalidateQueries({ queryKey: ['ad-tests'] });
      qc.invalidateQueries({ queryKey: testKey(t.id) });
    },
  });
}

export const useCreateAdTest = () => useTestMutation((s: AdTestInput) => request<AdTest>('/marketing/tests', { method: 'POST', body: JSON.stringify(s) }));
export const useUpdateAdTest = (id: number) => useTestMutation((s: AdTestInput) => request<AdTest>(`/marketing/tests/${id}`, { method: 'PUT', body: JSON.stringify(s) }));
export const useAddVariant = (id: number) => useTestMutation((v: AdVariantInput) => request<AdTest>(`/marketing/tests/${id}/variants`, { method: 'POST', body: JSON.stringify(v) }));
export const useUpdateVariant = (id: number) =>
  useTestMutation(({ variant, words }: { variant: number; words: AdVariantWords }) => request<AdTest>(`/marketing/tests/${id}/variants/${variant}`, { method: 'PUT', body: JSON.stringify(words) }));
export const useRemoveVariant = (id: number) => useTestMutation((variant: number) => request<AdTest>(`/marketing/tests/${id}/variants/${variant}`, { method: 'DELETE' }));
export const useTestAction = (id: number) =>
  useTestMutation((action: 'create' | 'start' | 'stop') => request<AdTest>(`/marketing/tests/${id}/${action}`, { method: 'POST' }));
export const usePauseVariant = (id: number) =>
  useTestMutation(({ variant, pause }: { variant: number; pause: boolean }) =>
    request<AdTest>(`/marketing/tests/${id}/variants/${variant}/pause`, { method: 'POST', body: JSON.stringify({ pause }) }),
  );
export const useSetAutopilot = (id: number) => useTestMutation((on: boolean) => request<AdTest>(`/marketing/tests/${id}/autopilot`, { method: 'PUT', body: JSON.stringify({ on }) }));

export function useDeleteAdTest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => request<{ ok: true }>(`/marketing/tests/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ad-tests'] }),
  });
}

// ---------- Google creative tests ----------

type GoogleTestWithActions = GoogleTest & { actions: AdAction[] };
const gTestKey = (id: number) => ['google-test', id];

export const useGoogleTests = () => useQuery({ queryKey: ['google-tests'], queryFn: () => request<GoogleTest[]>('/marketing/google/tests') });
export const useGoogleTest = (id: number) => useQuery({ queryKey: gTestKey(id), queryFn: () => request<GoogleTestWithActions>(`/marketing/google/tests/${id}`), enabled: id > 0 });
export const useGoogleTestSuggestions = () => useQuery({ queryKey: ['google-test-suggestions'], queryFn: () => request<GoogleTestSuggestions>('/marketing/google/tests/suggestions') });
export const useGooglePlaces = () => useQuery({ queryKey: ['google-places'], queryFn: () => request<GooglePlace[]>('/marketing/google/places'), staleTime: 60 * 60_000, retry: false });

function useGoogleTestMutation<V>(fn: (v: V) => Promise<GoogleTest>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (t) => {
      qc.invalidateQueries({ queryKey: ['google-tests'] });
      qc.invalidateQueries({ queryKey: gTestKey(t.id) });
    },
    // A refusal is saved on the test and in the error log: show both.
    onError: () => {
      qc.invalidateQueries({ queryKey: ['google-test'] });
      qc.invalidateQueries({ queryKey: ['google-test-suggestions'] });
      qc.invalidateQueries({ queryKey: ['errors'] });
    },
  });
}
const gt = (id: number) => `/marketing/google/tests/${id}`;
export const useChangeGoogleBudget = (id: number) =>
  useGoogleTestMutation((v: { daily_budget: number; max_cpc: number }) => request<GoogleTest>(`${gt(id)}/budget`, { method: 'POST', body: JSON.stringify(v) }));
export const useCreateGoogleTest = () => useGoogleTestMutation((s: GoogleTestInput) => request<GoogleTest>('/marketing/google/tests', { method: 'POST', body: JSON.stringify(s) }));
export const useUpdateGoogleTest = (id: number) => useGoogleTestMutation((s: GoogleTestInput) => request<GoogleTest>(gt(id), { method: 'PUT', body: JSON.stringify(s) }));
export const useAddGoogleAd = (id: number) => useGoogleTestMutation((a: GoogleAdInput) => request<GoogleTest>(`${gt(id)}/ads`, { method: 'POST', body: JSON.stringify(a) }));
export const useUpdateGoogleAd = (id: number) =>
  useGoogleTestMutation(({ ad, input }: { ad: number; input: GoogleAdInput }) => request<GoogleTest>(`${gt(id)}/ads/${ad}`, { method: 'PUT', body: JSON.stringify(input) }));
export const useRemoveGoogleAd = (id: number) => useGoogleTestMutation((ad: number) => request<GoogleTest>(`${gt(id)}/ads/${ad}`, { method: 'DELETE' }));
export const useGoogleTestAction = (id: number) => useGoogleTestMutation((action: 'create' | 'start' | 'stop') => request<GoogleTest>(`${gt(id)}/${action}`, { method: 'POST' }));
export const usePauseGoogleAd = (id: number) =>
  useGoogleTestMutation(({ ad, pause }: { ad: number; pause: boolean }) => request<GoogleTest>(`${gt(id)}/ads/${ad}/pause`, { method: 'POST', body: JSON.stringify({ pause }) }));
export const useSetGoogleAutopilot = (id: number) => useGoogleTestMutation((on: boolean) => request<GoogleTest>(`${gt(id)}/autopilot`, { method: 'PUT', body: JSON.stringify({ on }) }));
/** Claude writes search ads into a draft Google test. */
export function useGoogleAdIdeas(id: number) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { count: number; brief: string }) =>
      request<{ summary: string; test: GoogleTest; notes: string[] }>('/content/google-ad-ideas', { method: 'POST', body: JSON.stringify({ test_id: id, ...v }) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['google-tests'] });
      qc.invalidateQueries({ queryKey: gTestKey(id) });
    },
  });
}
export function useDeleteGoogleTest() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number) => request<{ ok: true }>(gt(id), { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['google-tests'] }),
  });
}

// ---------- Instagram and Facebook chats ----------

export const useSocialStatus = () =>
  useQuery({ queryKey: ['social', 'status'], queryFn: () => request<SocialStatus>('/social/status'), refetchInterval: 60_000 });

function useSocialMutation<I, O>(fn: (input: I) => Promise<O>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data) => {
      if (data && typeof data === 'object' && 'settings' in data) qc.setQueryData(['social', 'status'], data);
      qc.invalidateQueries({ queryKey: ['social'] });
    },
  });
}

export const useSocialSettings = () =>
  useSocialMutation((s: Partial<SocialSettings>) => request<SocialStatus>('/social/settings', { method: 'PUT', body: JSON.stringify(s) }));
export const useSocialConnect = () => useSocialMutation(() => request<SocialStatus>('/social/connect', { method: 'POST' }));
export const useSocialTry = () =>
  useMutation({
    mutationFn: (b: { message: string; channel: SocialChannel }) => request<SocialTry>('/social/assistant/try', { method: 'POST', body: JSON.stringify(b) }),
  });

export const useSocialChats = (search: string) =>
  useQuery({
    queryKey: ['social', 'chats', search],
    queryFn: () => request<SocialChat[]>(`/social/chats${search.trim() ? `?search=${encodeURIComponent(search.trim())}` : ''}`),
    placeholderData: keepPreviousData,
    refetchInterval: 15_000,
  });

const chatPath = (channel: SocialChannel, userId: string) => `/social/chats/${channel}/${encodeURIComponent(userId)}`;

export const useSocialThread = (channel: SocialChannel | null, userId: string | null) =>
  useQuery({
    queryKey: ['social', 'thread', channel, userId],
    queryFn: () => request<SocialThread>(chatPath(channel!, userId!)),
    enabled: !!channel && !!userId,
    refetchInterval: 10_000,
  });

export function useSocialMarkRead() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ channel, userId }: { channel: SocialChannel; userId: string }) => request<{ ok: true }>(`${chatPath(channel, userId)}/read`, { method: 'POST' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['social', 'chats'] });
      qc.invalidateQueries({ queryKey: ['social', 'status'] });
    },
  });
}

export function useSocialReply() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ channel, userId, text }: { channel: SocialChannel; userId: string; text: string }) =>
      request<SocialThread>(`${chatPath(channel, userId)}/reply`, { method: 'POST', body: JSON.stringify({ text }) }),
    onSuccess: (t) => {
      qc.setQueryData(['social', 'thread', t.channel, t.user_id], t);
      qc.invalidateQueries({ queryKey: ['social', 'chats'] });
    },
  });
}

// ---------- chat menu (WhatsApp, Instagram, Facebook) ----------

export const useBot = () => useQuery({ queryKey: ['bot'], queryFn: () => request<BotStatus>('/bot') });
export function useBotSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (c: Partial<BotContent>) => request<BotStatus>('/bot', { method: 'PUT', body: JSON.stringify(c) }),
    onSuccess: (s) => qc.setQueryData(['bot'], s),
  });
}
export const useChatOrder = () => useQuery({ queryKey: ['bot', 'chat-order'], queryFn: () => request<{ on: boolean; problem: string | null }>('/bot/chat-order') });
export function useChatOrderSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => request<{ on: boolean; problem: string | null }>('/bot/chat-order', { method: 'PUT', body: JSON.stringify({ on }) }),
    onSuccess: (s) => qc.setQueryData(['bot', 'chat-order'], s),
  });
}
export interface BotUnanswered {
  id: number;
  channel: BotChannel;
  text: string;
  created_at: string;
}
export const useBotUnanswered = () => useQuery({ queryKey: ['bot', 'unanswered'], queryFn: () => request<BotUnanswered[]>('/bot/unanswered') });
export function useBotUnansweredDone() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: number[]) => request<{ ok: true }>('/bot/unanswered/done', { method: 'POST', body: JSON.stringify({ ids }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['bot', 'unanswered'] }),
  });
}
export const useBotTry = () =>
  useMutation({
    mutationFn: (b: { key: string; channel: BotChannel; text?: string | null; payload?: string | null; phone?: string | null; reset?: boolean }) =>
      request<BotTryResult>('/bot/try', { method: 'POST', body: JSON.stringify(b) }),
  });

// ---------- error log ----------

export const useErrors = (openOnly: boolean) =>
  useQuery({ queryKey: ['errors', openOnly], queryFn: () => request<{ open: number; errors: ErrorEntry[] }>(`/errors${openOnly ? '?open=1' : ''}`) });
export const useErrorCount = () => useQuery({ queryKey: ['errors', 'count'], queryFn: () => request<{ open: number }>('/errors/count'), refetchInterval: 120_000 });
export function useResolveError() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: number | 'all') => request<{ ok: true }>(`/errors/${id}/resolve`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['errors'] }),
  });
}
export function useClearResolvedErrors() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<{ ok: true }>('/errors/resolved', { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['errors'] }),
  });
}

// ---------- ad account balances ----------

/** Money left in the Meta and Google ad accounts. */
export const useAdBalances = () =>
  useQuery({ queryKey: ['ad-balances'], queryFn: () => request<AdBalance[]>('/marketing/balances'), refetchInterval: 15 * 60_000, staleTime: 5 * 60_000 });
export function useRefreshAdBalances() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<AdBalance[]>('/marketing/balances?refresh=1'),
    onSuccess: (b) => qc.setQueryData(['ad-balances'], b),
  });
}
export function useSetGoogleBalance() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (amount: number) => request<{ ok: true }>('/marketing/balances/google', { method: 'POST', body: JSON.stringify({ amount }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ad-balances'] }),
  });
}

// ---------- business: morning summary, profit, raw materials, B2B shops ----------

export const useOwnerSummary = () => useQuery({ queryKey: ['business', 'summary'], queryFn: () => request<OwnerSummaryStatus>('/business/summary') });
export function useOwnerSummaryOn() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => request<OwnerSummaryStatus>('/business/summary', { method: 'PUT', body: JSON.stringify({ on }) }),
    onSuccess: (s) => qc.setQueryData(['business', 'summary'], s),
  });
}
export const useSendSummary = () => useMutation({ mutationFn: () => request<{ ok: true; to: number }>('/business/summary/send', { method: 'POST' }) });
export const useProfit = (from: string, to: string) =>
  useQuery({ queryKey: ['business', 'profit', from, to], queryFn: () => request<ProfitReport>(`/business/profit?from=${from}&to=${to}`) });
const useProfitChange = () => {
  const qc = useQueryClient();
  return () => void qc.invalidateQueries({ queryKey: ['business'] });
};
export const useImportCharges = () => {
  const changed = useProfitChange();
  return useMutation({
    mutationFn: (b: { text: string; save: boolean }) => request<ChargeImport>('/business/courier-charges', { method: 'POST', body: JSON.stringify(b) }),
    onSuccess: (r) => r.saved && changed(),
  });
};
export const useCourierCost = () => {
  const changed = useProfitChange();
  return useMutation({
    mutationFn: (b: { id: number; amount: number | null }) => request<{ ok: true }>(`/business/orders/${b.id}/courier-cost`, { method: 'PUT', body: JSON.stringify({ amount: b.amount }) }),
    onSuccess: changed,
  });
};

export const useHealth = () => useQuery({ queryKey: ['business', 'health'], queryFn: () => request<HealthReport>('/business/health'), refetchInterval: 60_000 });

export const useCustomerReport = (shops: boolean) =>
  useQuery({ queryKey: ['insights', 'customers', shops], queryFn: () => request<CustomerReport>(`/insights/customers?shops=${shops ? 1 : 0}`) });

export const useFunnel = (days: number) =>
  useQuery({ queryKey: ['insights', 'funnel', days], queryFn: () => request<{ funnel: FunnelReport; recovery: RecoveryReport }>(`/insights/funnel?days=${days}`) });
export const useSegments = () => useQuery({ queryKey: ['insights', 'segments'], queryFn: () => request<SegmentReport>('/insights/segments') });
export const useStartCampaign = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (c: SegmentCampaignInput) => request<SegmentReport>('/insights/segments', { method: 'POST', body: JSON.stringify(c) }),
    onSuccess: (data) => qc.setQueryData(['insights', 'segments'], data),
  });
};

export const useRecoverySettings = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: { email_on?: boolean; cart_hours?: number }) => request<RecoveryReport>('/insights/recovery', { method: 'PUT', body: JSON.stringify(s) }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['insights', 'funnel'] }),
  });
};

export const useMaterials = () => useQuery({ queryKey: ['business', 'materials'], queryFn: () => request<MaterialForecast>('/business/materials') });
export function useMaterialSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: MaterialSettings) => request<MaterialForecast>('/business/materials/settings', { method: 'PUT', body: JSON.stringify(s) }),
    onSuccess: (f) => qc.setQueryData(['business', 'materials'], f),
  });
}
export const useShops = () => useQuery({ queryKey: ['business', 'shops'], queryFn: () => request<{ shops: B2bShop[]; reminders_on: boolean; template_ok: boolean }>('/business/shops') });
export function useShopReminders() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => request<{ ok: true }>('/business/shops/reminders', { method: 'PUT', body: JSON.stringify({ on }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['business', 'shops'] }),
  });
}
export function useSaveShop() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...b }: { id: number } & B2bShopInput) => request<B2bShop>(`/business/shops/${id}`, { method: 'PUT', body: JSON.stringify(b) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['business', 'shops'] }),
  });
}
export const useShopPriceList = () => useMutation({ mutationFn: (id: number) => request<{ text: string }>(`/business/shops/${id}/price-list`) });
export function useShopInvoice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...b }: { id: number; date: string; qty: Record<string, number> }) => request<{ number: string }>(`/business/shops/${id}/invoice`, { method: 'POST', body: JSON.stringify(b) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['business', 'shops'] });
      qc.invalidateQueries({ queryKey: ['accounts'] });
    },
  });
}
export function useRemindInvoice() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (docId: number) => request<{ ok: true }>(`/business/invoices/${docId}/remind`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['business', 'shops'] }),
  });
}

// ---------- prospecting: businesses, outreach, replies, buyers ----------

export const useOutreachStatus = () => useQuery({ queryKey: ['outreach', 'status'], queryFn: () => request<OutreachStatus>('/outreach/status') });
export function useOutreachSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (s: Partial<OutreachSettings>) => request<OutreachStatus>('/outreach/settings', { method: 'PUT', body: JSON.stringify(s) }),
    onSuccess: (s) => qc.setQueryData(['outreach', 'status'], s),
  });
}
export const useGmailConnect = () => useMutation({ mutationFn: () => request<{ url: string }>('/outreach/gmail/connect') });
export function useGmailDisconnect() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: () => request<OutreachStatus>('/outreach/gmail/disconnect', { method: 'POST' }), onSuccess: (s) => qc.setQueryData(['outreach', 'status'], s) });
}
export function useOutreachRun() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: () => request<{ sent: number; replies: number }>('/outreach/run', { method: 'POST' }), onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach'] }) });
}
export function usePlacesCheck() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => request<{ ok: boolean; error: string | null }>('/outreach/places/check', { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['outreach'] }),
  });
}
export const useProspects = (f: { status?: string; category?: string; q?: string }) =>
  useQuery({
    queryKey: ['outreach', 'prospects', f],
    queryFn: () => request<{ prospects: Prospect[]; searches: { id: number; category: string; query: string; place: string; found: number; new_count: number; error: string | null; created_at: string }[] }>(
      `/outreach/prospects?${new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][])}`,
    ),
  });
export function useProspectSearch() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: ProspectSearchInput) => request<{ found: number; new: number; errors: string[] }>('/outreach/prospects/search', { method: 'POST', body: JSON.stringify(b) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach', 'prospects'] }),
  });
}
export function useProspectSkip() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (b: { ids: number[]; skip?: boolean }) => request('/outreach/prospects/skip', { method: 'POST', body: JSON.stringify(b) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach', 'prospects'] }) });
}
export function useProspectsToLeads() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { ids: number[]; campaign_id?: number }) => request<{ leads: number; enrolled: { added: number; skipped: string[] } | null }>('/outreach/prospects/to-leads', { method: 'POST', body: JSON.stringify(b) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['outreach'] });
      qc.invalidateQueries({ queryKey: ['leads'] });
    },
  });
}
export const useCampaigns = () => useQuery({ queryKey: ['outreach', 'campaigns'], queryFn: () => request<OutreachCampaign[]>('/outreach/campaigns') });
export function useSaveCampaign() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...b }: { id?: number; name: string; status: 'active' | 'paused'; steps: OutreachStep[] }) =>
      request<{ id: number }>(id ? `/outreach/campaigns/${id}` : '/outreach/campaigns', { method: id ? 'PUT' : 'POST', body: JSON.stringify(b) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach', 'campaigns'] }),
  });
}
export const useReplies = () => useQuery({ queryKey: ['outreach', 'replies'], queryFn: () => request<OutreachReply[]>('/outreach/replies') });
export function useSendReply() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: ({ id, text }: { id: number; text: string }) => request(`/outreach/replies/${id}/send`, { method: 'POST', body: JSON.stringify({ text }) }), onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach'] }) });
}
export function useDismissReply() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: number) => request(`/outreach/replies/${id}/dismiss`, { method: 'POST' }), onSuccess: () => qc.invalidateQueries({ queryKey: ['outreach'] }) });
}
export function useBookMeeting() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { lead_id: number; start: string }) => request<{ id: string; link: string | null }>('/outreach/meetings', { method: 'POST', body: JSON.stringify(b) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['outreach'] });
      qc.invalidateQueries({ queryKey: ['leads'] });
    },
  });
}
export const useMeetings = () => useQuery({ queryKey: ['outreach', 'meetings'], queryFn: () => request<{ id: number; lead_id: number; company: string; start_at: string; link: string | null }[]>('/outreach/meetings') });
export const useBuyers = () => useQuery({ queryKey: ['outreach', 'buyers'], queryFn: () => request<BuyerInsights>('/outreach/buyers') });
export const useAnalyseBuyers = () =>
  useMutation({
    mutationFn: () =>
      request<{ headline: string; psychology: { pattern: string; why: string }[]; actions: { action: string; where: string; expected: string }[] }>('/outreach/buyers/analyse', { method: 'POST' }),
  });

const privacy = <T>(action: string, body: object) => request<T>(`/insights/privacy/${action}`, { method: 'POST', body: JSON.stringify(body) });
export const exportPerson = (lead_id: number) => privacy<object>('export', { lead_id });
export const erasePreview = (lead_id: number) => privacy<{ names: string[]; emails: string[]; phones: string[]; orders: number }>('preview', { lead_id });
export const erasePerson = (lead_id: number) => privacy<{ orders: number; customers: number }>('erase', { lead_id, confirm: 'ERASE' });

export const useCompetitors = () =>
  useQuery({
    queryKey: ['insights', 'competitors'],
    queryFn: () => request<CompetitorReport>('/insights/competitors'),
    // Keeps refreshing while new pages are still being read.
    refetchInterval: (q) => (q.state.data?.products.some((p) => !p.checked_at) ? 5000 : false),
  });
export type CompetitorAction =
  | { add: CompetitorInput }
  | { shop: { name: string; url: string } }
  | { shopGrams: number; grams: number }
  | { removeShop: number }
  | { setGrams: number; grams: number | null }
  | { check: number }
  | { remove: number };
export const useCompetitorChange = () => {
  const qc = useQueryClient();
  const send = (method: string, path: string, body?: object) => request<CompetitorReport>(`/insights/competitors${path}`, { method, body: body && JSON.stringify(body) });
  return useMutation({
    mutationFn: (c: CompetitorAction) => {
      if ('add' in c) return send('POST', '', c.add);
      if ('shop' in c) return send('POST', '/shops', c.shop);
      if ('shopGrams' in c) return send('PUT', `/shops/${c.shopGrams}`, { grams: c.grams });
      if ('removeShop' in c) return send('DELETE', `/shops/${c.removeShop}`);
      if ('setGrams' in c) return send('PUT', `/${c.setGrams}`, { grams: c.grams });
      if ('check' in c) return send('POST', `/${c.check}/check`);
      return send('DELETE', `/${c.remove}`);
    },
    onSuccess: (data) => qc.setQueryData(['insights', 'competitors'], data),
  });
};

export const useOverview = () => useQuery({ queryKey: ['insights', 'overview'], queryFn: () => request<Overview>('/insights/overview') });

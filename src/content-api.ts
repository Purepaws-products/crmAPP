// Hooks for the content studio (/api/content).
import type { AdIdeasInput, AdIdeasResult } from '../shared/ad-ideas.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, request } from './api.ts';
import type { Asset, AssetKind, BrandKit, ContentStatus, ImageSettings, ImagesInfo, MetaPage, PlanInput, PlanResult, Post, PostInput, ShotDirection, ShotInput, ShotResult, StoreProductInfo, UploadKind } from '../shared/content.ts';

export type PostWithBlockers = Post & { blockers: string[] };

const put = (body: unknown) => ({ method: 'PUT', body: JSON.stringify(body) });
const post = (body?: unknown) => ({ method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });

export const useContentStatus = () => useQuery({ queryKey: ['content-status'], queryFn: () => request<ContentStatus>('/content/status') });
export const useBrand = () => useQuery({ queryKey: ['content-brand'], queryFn: () => request<BrandKit>('/content/brand') });
export const useProducts = () => useQuery({ queryKey: ['content-products'], queryFn: () => request<StoreProductInfo[]>('/content/products'), staleTime: 5 * 60_000 });
export const useAssets = (kind?: AssetKind) =>
  useQuery({ queryKey: ['content-assets', kind ?? 'all'], queryFn: () => request<Asset[]>(`/content/assets${kind ? `?kind=${kind}` : ''}`) });
export const usePosts = (from: string, to: string) => useQuery({ queryKey: ['content-posts', from, to], queryFn: () => request<Post[]>(`/content/posts?from=${from}&to=${to}`) });
export const usePost = (id: number) => useQuery({ queryKey: ['content-post', id], queryFn: () => request<PostWithBlockers>(`/content/posts/${id}`), enabled: id > 0 });
export const useMetaPages = (enabled: boolean) =>
  useQuery({ queryKey: ['content-pages'], queryFn: () => request<MetaPage[]>('/content/meta/pages'), enabled, retry: false, staleTime: 10 * 60_000 });

function useInvalidate() {
  const qc = useQueryClient();
  return (...keys: string[]) => keys.forEach((k) => qc.invalidateQueries({ queryKey: [k] }));
}

export function useSaveBrand() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (b: BrandKit) => request<BrandKit>('/content/brand', put(b)), onSuccess: () => inv('content-brand') });
}
export function useSaveConnection() {
  const inv = useInvalidate();
  return useMutation({
    mutationFn: (c: { page_id: string | null; page_name: string | null; instagram_id: string | null; instagram_name: string | null }) => request('/content/meta/connection', put(c)),
    onSuccess: () => inv('content-status', 'content-post'),
  });
}

export async function uploadAsset(file: Blob, q: { kind: UploadKind; sku?: string | null; label?: string; source?: 'upload' | 'ai' }) {
  const params = new URLSearchParams({ kind: q.kind, ...(q.sku ? { sku: q.sku } : {}), ...(q.label ? { label: q.label } : {}), ...(q.source ? { source: q.source } : {}) });
  const res = await fetch(`/api/content/assets?${params}`, { method: 'POST', headers: { 'content-type': file.type || 'image/jpeg' }, body: file });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
  return res.json() as Promise<Asset>;
}
export function useUploadAssets() {
  const inv = useInvalidate();
  return useMutation({
    mutationFn: async (v: { files: File[]; kind: UploadKind; sku: string | null }) => {
      for (const f of v.files) await uploadAsset(f, { kind: v.kind, sku: v.sku, label: f.name.replace(/\.[a-z]+$/i, '') });
    },
    onSettled: () => inv('content-assets', 'content-status'),
  });
}
export function useImportStore() {
  const inv = useInvalidate();
  return useMutation({
    mutationFn: () => request<{ products: number; added: number; failed: number }>('/content/assets/import', post()),
    onSettled: () => inv('content-assets', 'content-status', 'content-products'),
  });
}
export function useUpdateAsset() {
  const inv = useInvalidate();
  return useMutation({
    mutationFn: (v: { id: number; kind?: AssetKind; sku?: string | null; label?: string }) => request<Asset>(`/content/assets/${v.id}`, { method: 'PATCH', body: JSON.stringify(v) }),
    onSettled: () => inv('content-assets'),
  });
}
export function useDeleteAsset() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (id: number) => request(`/content/assets/${id}`, { method: 'DELETE' }), onSettled: () => inv('content-assets', 'content-status') });
}

export function useCreatePost() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (p?: PostInput) => request<Post>('/content/posts', post(p ?? {})), onSuccess: () => inv('content-posts') });
}
export function useDuplicatePost() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (id: number) => request<Post>(`/content/posts/${id}/duplicate`, post()), onSuccess: () => inv('content-posts') });
}
export function useDeletePost() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (id: number) => request(`/content/posts/${id}`, { method: 'DELETE' }), onSuccess: () => inv('content-posts') });
}
export function usePlan() {
  const inv = useInvalidate();
  return useMutation({ mutationFn: (p: PlanInput) => request<PlanResult>('/content/plan', post(p)), onSuccess: () => inv('content-posts') });
}

/** Actions on one post; each refreshes it and the calendar. */
export function usePostAction<V>(fn: (v: V) => Promise<unknown>) {
  const inv = useInvalidate();
  return useMutation({ mutationFn: fn, onSettled: () => inv('content-post', 'content-posts') });
}
export const savePost = (id: number, p: PostInput) => request<Post>(`/content/posts/${id}`, put(p));
export async function uploadSlide(id: number, jpg: Blob) {
  const res = await fetch(`/api/content/posts/${id}/images`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: jpg });
  if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.statusText);
  return ((await res.json()) as Asset).id;
}
export const setImages = (id: number, ids: number[]) => request<Post>(`/content/posts/${id}/images`, put({ ids }));
export const schedule = (id: number, at: string) => request<Post>(`/content/posts/${id}/schedule`, post({ at }));
export const unschedule = (id: number) => request<Post>(`/content/posts/${id}/unschedule`, post());
export const publish = (id: number) => request<Post>(`/content/posts/${id}/publish`, post());
export const statusShared = (id: number) => request<Post>(`/content/posts/${id}/status-shared`, post());
export const useImages = () => useQuery({ queryKey: ['content-images'], queryFn: () => request<ImagesInfo>('/content/images') });
export function useSaveImageSettings() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (s: ImageSettings) => request<ImagesInfo>('/content/images/settings', put(s)), onSuccess: (d) => qc.setQueryData(['content-images'], d) });
}
export const shotDirection = (v: ShotInput) => request<ShotDirection>('/content/images/direction', post(v));
export const makeShot = (v: Omit<ShotInput, 'brief'> & { prompt: string; refs: number[]; provider?: string; character?: string }) => request<ShotResult>('/content/images/make', post(v));
export const review = (id: number) => request<Post>(`/content/posts/${id}/review`, post());
export const overrideReview = (id: number) => request<Post>(`/content/posts/${id}/review/override`, post());
export const rewrite = (id: number, instruction: string) => request<Post>(`/content/posts/${id}/rewrite`, post({ instruction }));
export const adIdeas = (v: AdIdeasInput) => request<AdIdeasResult>('/content/ad-ideas', post(v));

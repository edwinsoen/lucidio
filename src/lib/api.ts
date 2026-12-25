import type {
  AuthSessionResponse,
  GenerationControls,
  GenerationMedia,
  GenerationProgress,
  GenerationProviderTask,
  GenerationReferenceSelection,
  GenerationStatus,
  GenerationUsage,
  JobRecoveryHint,
  ModelsResponse,
  PostGenerationStage,
  PresignAssetRole,
  ProviderQuotasResponse,
  ReferenceMedia,
  StoredMediaAsset
} from '../types';
import { ClientHttpError } from './retry';

export interface GenerateResponse { ok: boolean; jobId: string; status: GenerationStatus; }
export interface GenerateStatusResponse {
  ok: true;
  jobId: string;
  status: GenerationStatus;
  progress?: GenerationProgress;
  error?: string;
  retryable?: boolean;
  failedStage?: PostGenerationStage;
  recovery?: JobRecoveryHint;
  providerTask?: GenerationProviderTask;
  usage?: GenerationUsage;
  result?: { media: GenerationMedia; usage?: GenerationUsage };
  createdAt: string;
  updatedAt: string;
}
export interface PresignResponse { ok: true; url: string; expiresAt: string; contentType?: string; filename?: string; }
export interface OpenRouterGenerationUsageResponse { ok: true; id: string; found: boolean; usage?: GenerationUsage; }
export interface ApiErrorPayload { ok?: false; error?: string; details?: string; code?: string; }

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  const method = init?.method ?? 'GET';
  try {
    res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }, ...init });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`No HTTP response from ${method} ${url}: ${message}. Check that the API server is running and that the Vite proxy can reach it.`);
  }
  if (!res.ok) {
    let payload: ApiErrorPayload | null = null;
    try { payload = await res.json() as ApiErrorPayload; } catch { payload = null; }
    const message = payload?.details ? `${payload.error ?? res.statusText}: ${payload.details}` : payload?.error ?? `${res.status} ${res.statusText}`;
    throw new ClientHttpError(message, res.status, payload?.code);
  }
  return res.json() as Promise<T>;
}

async function blobFetch(url: string, init?: RequestInit): Promise<Blob> {
  let res: Response;
  const method = init?.method ?? 'GET';
  try {
    res = await fetch(url, { credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }, ...init });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`No HTTP response from ${method} ${url}: ${message}. Check that the API server is running and that the Vite proxy can reach it.`);
  }
  if (!res.ok) {
    let payload: ApiErrorPayload | null = null;
    try { payload = await res.json() as ApiErrorPayload; } catch { payload = null; }
    const message = payload?.details ? `${payload.error ?? res.statusText}: ${payload.details}` : payload?.error ?? `${res.status} ${res.statusText}`;
    throw new ClientHttpError(message, res.status, payload?.code);
  }
  return res.blob();
}

export const api = {
  authSession() {
    return jsonFetch<AuthSessionResponse>('/api/auth/session');
  },
  googleSignInUrl() {
    return '/api/auth/google/start';
  },
  logout() {
    return jsonFetch<{ ok: true }>('/api/auth/logout', { method: 'POST' });
  },
  models() {
    return jsonFetch<ModelsResponse>('/api/models');
  },
  async uploadReference(modelId: string, file: File, contentType?: string): Promise<StoredMediaAsset> {
    let response: Response;
    try {
      response = await fetch(`/api/references/upload?modelId=${encodeURIComponent(modelId)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': contentType || file.type },
        body: file
      });
    } catch (error) {
      throw new Error(`Reference upload failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    type UploadReferencePayload = { ok?: boolean; media?: StoredMediaAsset; error?: string; details?: string; code?: string };
    let payload: UploadReferencePayload | null = null;
    try { payload = await response.json() as UploadReferencePayload; } catch { payload = null; }
    if (!response.ok || !payload?.media) {
      const message = payload?.details ? `${payload.error ?? 'Upload failed'}: ${payload.details}` : payload?.error ?? `Upload failed (${response.status})`;
      throw new ClientHttpError(message, response.status, payload?.code);
    }
    return payload.media;
  },
  generate(payload: GenerationControls & { references: ReferenceMedia[]; referenceSelections?: GenerationReferenceSelection[]; projectId: string; sceneId: string | null }) {
    return jsonFetch<GenerateResponse>('/api/generate', { method: 'POST', body: JSON.stringify(payload) });
  },
  cancel(jobId: string) {
    return jsonFetch<GenerateResponse>(`/api/generate/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
  },
  resume(jobId: string, recovery?: JobRecoveryHint) {
    return jsonFetch<GenerateResponse>(`/api/generate/${encodeURIComponent(jobId)}/resume`, {
      method: 'POST',
      body: JSON.stringify(recovery ? { recovery } : {})
    });
  },
  retry(jobId: string, recovery?: JobRecoveryHint) {
    return jsonFetch<GenerateResponse>(`/api/generate/${encodeURIComponent(jobId)}/retry`, {
      method: 'POST',
      body: JSON.stringify(recovery ? { recovery } : {})
    });
  },
  status(jobId: string) {
    return jsonFetch<GenerateStatusResponse>(`/api/generate/${encodeURIComponent(jobId)}/status`);
  },
  eventsUrl(jobId: string) {
    return `/api/generate/${encodeURIComponent(jobId)}/events`;
  },
  openRouterGenerationUsage(generationId: string) {
    return jsonFetch<OpenRouterGenerationUsageResponse>(`/api/openrouter/generations/${encodeURIComponent(generationId)}/usage`);
  },
  providerQuotas(signal?: AbortSignal) {
    return jsonFetch<ProviderQuotasResponse>('/api/providers/quotas', signal ? { signal } : undefined);
  },
  presign(payload: { key: string; purpose: 'preview' | 'download'; filename?: string; contentType?: string; assetRole?: PresignAssetRole }) {
    return jsonFetch<PresignResponse>('/api/media/presign', { method: 'POST', body: JSON.stringify(payload) });
  },
  thumbnail(payload: { key: string; contentType?: string; assetRole?: PresignAssetRole }) {
    return blobFetch('/api/media/thumbnail', { method: 'POST', body: JSON.stringify(payload) });
  }
};

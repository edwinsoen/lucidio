import type { CatalogValue, ModelProvider } from './modelCatalog.js';

export type GenerationJobStatus = 'queued' | 'running' | 'uploading' | 'complete' | 'failed' | 'cancelled';
export type PostGenerationStage =
  | 'download_video'
  | 'download_thumbnail'
  | 'extract_thumbnail'
  | 'upload_video'
  | 'upload_thumbnail'
  | 'download_image'
  | 'upload_image';
export type MediaProvider = 'byteplus-tos';
export type PresignPurpose = 'preview' | 'download';
export type PresignAssetRole = 'primary' | 'thumbnail';
export type GenerationMediaKind = 'image' | 'video' | 'audio';
export type GenerationMediaRole = 'primary' | 'thumbnail';
export type VideoReferenceIntent = 'image_reference' | 'first_frame' | 'last_frame' | 'source_video' | 'audio_reference' | 'sample_task';

export interface StoredMediaAsset {
  provider: MediaProvider;
  key: string;
  contentType: string;
  size: number;
  createdAt: string;
  kind?: GenerationMediaKind;
  role?: GenerationMediaRole;
  bucket?: string;
  region?: string;
  etag?: string;
  checksum?: string;
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export interface GenerationProviderTask {
  provider: ModelProvider;
  taskId: string;
  modelId: string;
  completedAt?: string;
  generationId?: string;
}

export interface GenerationMedia extends StoredMediaAsset {
  role?: 'primary';
  thumbnail?: StoredMediaAsset & { kind: 'image'; role: 'thumbnail' };
  providerTask?: GenerationProviderTask;
}

export interface GenerationUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
  isByok?: boolean;
  upstreamCostUsd?: number;
}

export interface GenerationReferenceSelection {
  generationId: string;
  intent: VideoReferenceIntent;
}

export interface ReferenceMedia {
  id: string;
  intent?: VideoReferenceIntent;
  media: StoredMediaAsset;
  thumbnail?: StoredMediaAsset;
  providerTask?: GenerationProviderTask;
}

export type VideoExtensionSourceMode = 'tail_5s' | 'full_video';

export interface VideoExtensionOptions {
  sourceMode: VideoExtensionSourceMode;
  includeSourceAudio?: boolean;
}

export interface GenerateRequest {
  mode: 'image' | 'video';
  modelId: string;
  prompt: string;
  ratio: string;
  res: string;
  length?: number;
  fps?: number;
  camera?: boolean;
  audio?: boolean;
  guidance?: number;
  seed?: number | '';
  params?: Record<string, CatalogValue>;
  extension?: VideoExtensionOptions;
  references?: ReferenceMedia[];
  referenceSelections?: GenerationReferenceSelection[];
  projectId: string;
  sceneId: string | null;
}

export interface JobRecoveryHint {
  modelId: string;
  generationId?: string;
  providerTask?: GenerationProviderTask;
  uploadedVideo?: StoredMediaAsset;
  uploadedThumbnail?: StoredMediaAsset;
}

export interface RetryJobRequest {
  recovery?: JobRecoveryHint;
}

export interface GenerateAcceptedResponse {
  ok: true;
  jobId: string;
  status: GenerationJobStatus;
}

export interface GenerateStatusResponse {
  ok: true;
  jobId: string;
  status: GenerationJobStatus;
  progress?: { label: string; percent?: number };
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

export interface PresignRequest {
  key: string;
  purpose: PresignPurpose;
  filename?: string;
  contentType?: string;
  ttlSeconds?: number;
  assetRole?: PresignAssetRole;
}

export interface ThumbnailRequest {
  key: string;
  contentType?: string;
  assetRole?: PresignAssetRole;
}

export interface PresignResponse {
  ok: true;
  url: string;
  expiresAt: string;
  contentType?: string;
  filename?: string;
}

export interface AuthUser {
  email: string;
  name: string;
  picture?: string;
  initials: string;
}

export interface AuthSessionResponse {
  ok: true;
  authEnabled: boolean;
  configured: boolean;
  authenticated: boolean;
  user?: AuthUser;
  error?: string;
}

export type QuotaSeverity = 'ok' | 'warning' | 'blocked';

export type QuotaScope =
  | 'workspace'
  | 'workspace_default_member'
  | 'workspace_default_key'
  | 'member'
  | 'api_key'
  | 'key_limit'
  | 'free_tier'
  | 'other';

export type QuotaResetInterval = 'daily' | 'weekly' | 'monthly' | 'lifetime';

export type QuotaUnit = 'usd' | 'requests' | 'tokens';

export interface ProviderCreditBalance {
  total: number;
  used: number;
  remaining: number;
  status: QuotaSeverity;
  grantTotal?: number;
  grantRemaining?: number;
}

export interface ProviderQuotaCap {
  id: string;
  label: string;
  scope: QuotaScope;
  unit: QuotaUnit;
  limit: number;
  used: number;
  remaining: number;
  resetInterval?: QuotaResetInterval;
  resetsAt?: string;
  includeByok?: boolean;
  isEffective?: boolean;
  isAdvisory?: boolean;
  status: QuotaSeverity;
}

export interface ProviderQuotaBlocker {
  code: string;
  severity: 'warning' | 'blocked';
  message: string;
  resetsAt?: string;
}

export interface ProviderKeySpend {
  total: number;
  daily?: number;
  weekly?: number;
  monthly?: number;
  byokTotal?: number;
}

export interface ProviderQuotaSummary {
  provider: ModelProvider;
  displayName: string;
  status: 'ok' | 'warning' | 'blocked' | 'error';
  keyLabel?: string;
  isFreeTier?: boolean;
  expiresAt?: string;
  credits?: ProviderCreditBalance;
  creditsUnavailableReason?: string;
  keySpend?: ProviderKeySpend;
  effectiveRemainingUsd?: number;
  effectiveLimitSource?: string;
  quotas: ProviderQuotaCap[];
  blockers: ProviderQuotaBlocker[];
  notes?: string[];
  error?: string;
}

export interface ProviderQuotasResponse {
  ok: true;
  fetchedAt: string;
  providers: ProviderQuotaSummary[];
}

export interface ApiErrorResponse {
  ok: false;
  error: string;
  details?: string;
  code?: string;
}

export function apiError(error: string, details?: string, code?: string): ApiErrorResponse {
  return Object.fromEntries(Object.entries({ ok: false, error, details, code }).filter(([, value]) => value !== undefined)) as unknown as ApiErrorResponse;
}

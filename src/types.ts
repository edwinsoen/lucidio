export type OutputMode = 'image' | 'video';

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

export type CatalogPrimitive = string | number | boolean | null;
export type CatalogValue = CatalogPrimitive | CatalogValue[] | { [key: string]: CatalogValue };

export interface SourceDoc {
  title: string;
  url: string;
  lastReviewed: string;
}

export interface ParameterDescriptor {
  name: string;
  type: string;
  required?: boolean;
  default?: CatalogValue;
  enum?: CatalogValue[];
  minimum?: number;
  maximum?: number;
  maxItems?: number;
  maxLength?: number;
  maxRecommendedWords?: number;
  supportsIntelligent?: number;
  stepRule?: string;
  notes?: string;
}

export interface VideoExtensionInputSpec {
  defaultSourceMode?: 'tail_5s' | 'full_video';
  supportsSourceAudioExtraction?: boolean;
  defaultTailSeconds?: number;
  minSeconds?: number;
  maxSeconds?: number;
  fps?: number;
  frameGroupSize?: number;
  zeroRotation?: boolean;
  exactResolutionByRatio?: Record<string, string>;
}

export interface DurationCapability {
  minimum: number;
  maximum: number;
  values?: number[];
  intelligent?: number;
}

export interface TaskRule {
  omitParameters?: string[];
  durationSeconds?: { minimum: number; maximum: number; default?: number };
  maxSourceVideoSeconds?: number;
  onlySourceVideoReferences?: boolean;
  notes?: string;
}

export interface ModelCapabilities {
  tasks: string[];
  resolutions?: string[];
  aspectRatios?: string[];
  frameRates?: number[];
  durationSeconds?: DurationCapability;
  referenceIntents?: VideoReferenceIntent[];
  outputFormats?: string[];
  responseFormats?: string[];
  videoFormat?: string;
  maxReferenceImages?: number;
  maxReferenceVideos?: number;
  maxReferenceAudios?: number;
  maxTotalReferences?: number;
  audioReferenceRequiresVisual?: boolean;
  maxOutputImages?: number;
  audio?: boolean;
  draft?: boolean;
  serviceTiers?: string[];
  extensionInput?: VideoExtensionInputSpec;
  taskRules?: Record<string, TaskRule>;
}

export type ModelProvider = 'byteplus' | 'gemini' | 'openrouter';
export type ModelFamily = string;

export interface ModelCatalogEntry {
  id: string;
  displayName: string;
  provider: ModelProvider;
  family: ModelFamily;
  modality: OutputMode;
  endpoint: string;
  capabilities: ModelCapabilities;
  parameters: ParameterDescriptor[];
}

export interface ModelCatalog {
  provider: ModelProvider;
  updated: string;
  sourceDocs: SourceDoc[];
  notes?: string[];
  models: ModelCatalogEntry[];
}

export interface ModelsResponse extends ModelCatalog {
  ok: true;
  count: number;
}

export interface ModelCatalogCache {
  catalog: ModelCatalog;
  cachedAt: string;
}

export interface ModelOption {
  id: string;
  name: string;
  mode: OutputMode;
  tag: string;
  caps: {
    res: string[];
    guidance?: boolean;
    len?: [number, number];
    fps?: number[];
    camera?: boolean;
    audio?: boolean;
  };
}

export type VideoExtensionSourceMode = 'tail_5s' | 'full_video';

export interface VideoExtensionOptions {
  sourceMode: VideoExtensionSourceMode;
  includeSourceAudio?: boolean;
}

export interface GenerationControls {
  mode: OutputMode;
  modelId: string;
  prompt: string;
  ratio: string;
  res: string;
  length: number;
  fps: number;
  camera: boolean;
  audio: boolean;
  guidance: number;
  seed: number | '';
  params: Record<string, CatalogValue>;
  extension?: VideoExtensionOptions;
}

export type GenerationStatus = 'local' | 'queued' | 'running' | 'uploading' | 'complete' | 'cancelled' | 'failed';
export type PostGenerationStage =
  | 'download_video'
  | 'download_thumbnail'
  | 'extract_thumbnail'
  | 'upload_video'
  | 'upload_thumbnail'
  | 'download_image'
  | 'upload_image';

export type GenerationMediaKind = 'image' | 'video' | 'audio';
export type GenerationMediaRole = 'primary' | 'thumbnail';
export type VideoReferenceIntent = 'image_reference' | 'first_frame' | 'last_frame' | 'source_video' | 'audio_reference' | 'sample_task';
export type PresignAssetRole = 'primary' | 'thumbnail';

export interface StoredMediaAsset {
  provider: 'byteplus-tos';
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

export interface GenerationProgress {
  label: string;
  percent?: number;
}

export interface JobRecoveryHint {
  modelId: string;
  generationId?: string;
  providerTask?: GenerationProviderTask;
  uploadedVideo?: StoredMediaAsset;
  uploadedThumbnail?: StoredMediaAsset;
}

export interface Generation {
  id: string;
  type: OutputMode;
  prompt: string;
  modelId: string;
  ratio: string;
  res: string;
  length: number;
  fps: number;
  camera: boolean;
  audio: boolean;
  guidance: number;
  seed: number | '';
  params?: Record<string, CatalogValue>;
  extension?: VideoExtensionOptions;
  pal: number;
  preferred?: boolean;
  jobId?: string;
  status?: GenerationStatus;
  progress?: GenerationProgress;
  error?: string;
  retryable?: boolean;
  failedStage?: PostGenerationStage;
  recovery?: JobRecoveryHint;
  providerTask?: GenerationProviderTask;
  media?: GenerationMedia;
  usage?: GenerationUsage;
  createdAt: string;
}

export interface Scene {
  id: string;
  name: string;
  gens: Generation[];
  ctl?: GenerationControls;
  refIds?: string[];
  referenceSelections?: GenerationReferenceSelection[];
}

export interface Project {
  id: string;
  name: string;
  accent: string;
  scenes: Scene[];
  activeSceneId?: string | null;
}

export interface UploadedReference {
  id: string;
  projectId: string;
  sceneId?: string;
  name: string;
  media: StoredMediaAsset;
}

export interface AppState {
  version: 1;
  seq: number;
  projects: Project[];
  activeProjectId: string | null;
  activeSceneId: string | null;
  refIds: string[];
  uploadedReferences?: UploadedReference[];
  referenceSelections?: GenerationReferenceSelection[];
  ctl: GenerationControls;
}

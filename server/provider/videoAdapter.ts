import type { CatalogValue, ModelCatalogEntry, ModelProvider } from '../modelCatalog.js';
import type { GenerationMediaKind, GenerationProviderTask, GenerationUsage, VideoReferenceIntent } from '../contracts.js';

import { ProviderError, type ProviderErrorOptions } from './providerError.js';

export class VideoProviderError extends ProviderError {
  constructor(publicMessage: string, options?: ProviderErrorOptions) {
    super(publicMessage, options);
    this.name = 'VideoProviderError';
  }
}

export interface VideoReferenceInput {
  generationId: string;
  intent: VideoReferenceIntent;
  url: string;
  contentType: string;
  kind: GenerationMediaKind;
  providerTask?: { provider: ModelProvider; taskId: string; modelId: string };
}

export interface VideoGenerationInput {
  model: ModelCatalogEntry;
  endpointId: string;
  prompt: string;
  params: Record<string, CatalogValue>;
  references: VideoReferenceInput[];
  signal?: AbortSignal;
  onTaskCreated?: (taskId: string) => void;
}

export interface VideoGenerationResult {
  video: { bytes: Buffer; contentType: 'video/mp4'; durationSeconds?: number };
  thumbnail: { bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number };
  providerTask: GenerationProviderTask;
  usage?: GenerationUsage;
}

export interface CompletedVideoTask {
  providerTask: GenerationProviderTask;
  videoSource:
    | { kind: 'url'; url: string; waitForFileId?: string }
    | { kind: 'inline'; bytes: Buffer; contentType: 'video/mp4' };
  thumbnailSource:
    | { kind: 'url'; url: string }
    | { kind: 'extract_from_video' };
  durationSeconds?: number;
  usage?: GenerationUsage;
}

export interface VideoGenerationAdapter {
  generate(input: VideoGenerationInput): Promise<VideoGenerationResult>;
  generateTask?(input: VideoGenerationInput): Promise<CompletedVideoTask>;
  resumeTask?(taskId: string, modelId: string, signal?: AbortSignal): Promise<CompletedVideoTask>;
  refreshCompletedTask?(taskId: string, modelId: string, signal?: AbortSignal): Promise<CompletedVideoTask>;
  downloadVideo?(task: CompletedVideoTask, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: 'video/mp4'; durationSeconds?: number }>;
  prepareThumbnail?(task: CompletedVideoTask, videoBytes: Buffer | undefined, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number }>;
  fetchGenerationUsage?(generationId: string, signal?: AbortSignal): Promise<{ found: boolean; usage?: GenerationUsage }>;
  cancel?(taskId: string): Promise<void>;
}

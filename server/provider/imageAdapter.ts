import type { CatalogValue, ModelCatalogEntry } from '../modelCatalog.js';
import type { GenerationUsage } from '../contracts.js';
import { ProviderError, type ProviderErrorOptions } from './providerError.js';

export class ImageProviderError extends ProviderError {
  constructor(publicMessage: string, options?: ProviderErrorOptions) {
    super(publicMessage, options);
    this.name = 'ImageProviderError';
  }
}

export interface ImageReferenceInput { id: string; url: string }
export interface ImageGenerationInput {
  model: ModelCatalogEntry;
  endpointId: string;
  prompt: string;
  params: Record<string, CatalogValue>;
  references: ImageReferenceInput[];
  signal?: AbortSignal;
}
export interface ImageGenerationResult {
  bytes: Buffer;
  contentType: string;
  usage?: GenerationUsage;
}
export interface CompletedImageTask {
  imageSource:
    | { kind: 'inline'; bytes: Buffer; contentType: string }
    | { kind: 'url'; url: string };
  usage?: GenerationUsage;
}
export interface ImageGenerationAdapter {
  generate(input: ImageGenerationInput): Promise<ImageGenerationResult>;
  generateTask?(input: ImageGenerationInput): Promise<CompletedImageTask>;
  downloadImage?(task: CompletedImageTask, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: string }>;
}

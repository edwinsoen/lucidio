import type { Generation, GenerationStatus, PostGenerationStage, PresignAssetRole, StoredMediaAsset } from '../types';

const allowedProgressLabels = new Set([
  'Preparing references',
  'Creating task',
  'Queued',
  'Generating image',
  'Generating video',
  'Downloading image',
  'Downloading video',
  'Downloading thumbnail',
  'Extracting thumbnail',
  'Fetching video result',
  'Resuming video',
  'Saving image',
  'Saving video',
  'Saving thumbnail',
  'Failed to generate image',
  'Failed to generate video'
]);

const allowedUploadingProgressPattern = /^(?:Downloading (?:image|video|thumbnail)|Extracting thumbnail|Fetching video result|Resuming video|Saving (?:image|video|thumbnail))(?:\s+\(retry \d+\/\d+\))?$/;

export function isImageAsset(asset: StoredMediaAsset | undefined): boolean {
  return Boolean(asset?.contentType.toLowerCase().startsWith('image/'));
}

export function isVideoAsset(asset: StoredMediaAsset | undefined): boolean {
  return asset?.contentType.toLowerCase() === 'video/mp4';
}

export function normalizeAudioMimeType(contentType: string | undefined): 'audio/wav' | 'audio/mpeg' | null {
  const lower = contentType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (lower === 'audio/wav' || lower === 'audio/x-wav' || lower === 'audio/wave' || lower === 'audio/vnd.wave') return 'audio/wav';
  if (lower === 'audio/mpeg' || lower === 'audio/mp3') return 'audio/mpeg';
  return null;
}

export const MAX_TOTAL_AUDIO_REFERENCE_BYTES = 128 * 1024 * 1024;

export function isAudioAsset(asset: StoredMediaAsset | undefined): boolean {
  return normalizeAudioMimeType(asset?.contentType) !== null;
}

export function mediaAssetForRole(generation: Generation, role: PresignAssetRole): StoredMediaAsset | undefined {
  if (!generation.media) return undefined;
  if (role === 'primary') return generation.media;
  return generation.media.thumbnail ?? (isImageAsset(generation.media) ? generation.media : undefined);
}

export function storedMediaAssetPayload(asset: StoredMediaAsset): StoredMediaAsset {
  const payload: StoredMediaAsset = {
    provider: asset.provider,
    key: asset.key,
    contentType: asset.contentType,
    size: asset.size,
    createdAt: asset.createdAt
  };
  if (asset.kind !== undefined) payload.kind = asset.kind;
  if (asset.role !== undefined) payload.role = asset.role;
  if (asset.bucket !== undefined) payload.bucket = asset.bucket;
  if (asset.region !== undefined) payload.region = asset.region;
  if (asset.etag !== undefined) payload.etag = asset.etag;
  if (asset.checksum !== undefined) payload.checksum = asset.checksum;
  if (asset.width !== undefined) payload.width = asset.width;
  if (asset.height !== undefined) payload.height = asset.height;
  if (asset.durationSeconds !== undefined) payload.durationSeconds = asset.durationSeconds;
  return payload;
}

export function previewAssetRole(generation: Generation): PresignAssetRole {
  return generation.type === 'video' && generation.media?.thumbnail ? 'thumbnail' : 'primary';
}

export function mediaUrlCacheKey(generation: Generation, role: PresignAssetRole, purpose: 'thumbnail' | 'preview' | 'download' = 'preview'): string {
  const asset = mediaAssetForRole(generation, role);
  return `${generation.id}:${purpose}:${role}:${asset?.key ?? 'none'}:${asset?.contentType ?? 'none'}:${asset?.size ?? 0}:${asset?.etag ?? ''}`;
}

export function generationStatusLabel(status: GenerationStatus | undefined): string {
  if (!status || status === 'local') return 'Local';
  return status[0].toUpperCase() + status.slice(1);
}

export function postGenerationStageFailureLabel(stage: PostGenerationStage | undefined, mode: Generation['type']): string {
  switch (stage) {
    case 'download_video': return 'Failed to download video';
    case 'download_thumbnail': return 'Failed to download thumbnail';
    case 'extract_thumbnail': return 'Failed to extract thumbnail';
    case 'upload_video': return 'Failed to save video';
    case 'upload_thumbnail': return 'Failed to save thumbnail';
    case 'download_image': return 'Failed to download image';
    case 'upload_image': return 'Failed to save image';
    default: return `Failed to save ${mode}`;
  }
}

export function postGenerationStageProgressLabel(stage: PostGenerationStage | undefined, mode: Generation['type']): string {
  switch (stage) {
    case 'download_video': return 'Downloading video';
    case 'download_thumbnail': return 'Downloading thumbnail';
    case 'extract_thumbnail': return 'Extracting thumbnail';
    case 'upload_video': return 'Saving video';
    case 'upload_thumbnail': return 'Saving thumbnail';
    case 'download_image': return 'Downloading image';
    case 'upload_image': return 'Saving image';
    default: return `Saving ${mode}`;
  }
}

export function generationFailureLabel(generation: Pick<Generation, 'type' | 'retryable' | 'failedStage'>): string {
  if (generation.retryable) return postGenerationStageFailureLabel(generation.failedStage, generation.type);
  return `Failed to generate ${generation.type}`;
}

export function generationFailureDetail(generation: Pick<Generation, 'type' | 'error' | 'retryable' | 'failedStage'>): string {
  return sanitizeGenerationErrorDetail(generation.error) || generationFailureLabel(generation);
}

/**
 * Returns the provider/stage error message when it provides detail beyond the
 * generic failure heading (e.g. "Failed to generate video"), or an empty string.
 */
export function generationFailureMessage(generation: Pick<Generation, 'type' | 'error' | 'retryable' | 'failedStage'>): string {
  const detail = sanitizeGenerationErrorDetail(generation.error);
  if (!detail) return '';
  const label = generationFailureLabel(generation);
  return detail.toLowerCase() === label.toLowerCase() ? '' : detail;
}

export function sanitizeGenerationErrorDetail(error: string | undefined): string {
  if (!error?.trim()) return '';
  return error
    .trim()
    .replace(/^Error:\s*/i, '')
    .replace(/^BytePlus\s+(?:video|image)\s+(?:task|generation)\s+failed:\s*/i, '')
    .replace(/^OpenRouter\s+video\s+(?:task|job)\s+failed:\s*/i, '')
    .replace(/^Failed to generate (?:image|video)$/i, '')
    .replace(/\b(?:request|trace|task|job|log|event|session|generation|operation|interaction)[\s_-]*id\b\s*(?:[:=]|\s+)\s*["']?[A-Za-z0-9][A-Za-z0-9._:/-]*["']?/gi, '')
    .replace(/\b(?:requestId|traceId|taskId|jobId|logId|eventId|sessionId|generationId|operationId|interactionId)\b\s*(?:[:=]|\s+)\s*["']?[A-Za-z0-9][A-Za-z0-9._:/-]*["']?/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/[\s,;:.-]+$/g, '')
    .trim();
}

export function generationProgressLabel(generation: Pick<Generation, 'type' | 'status' | 'progress' | 'retryable' | 'failedStage'>): string {
  if (generation.status === 'queued') return 'Queued';
  if (generation.status === 'uploading') {
    const label = generation.progress?.label;
    if (label && allowedUploadingProgressPattern.test(label)) return label;
    return `Saving ${generation.type}`;
  }
  if (generation.status === 'failed') return generationFailureLabel(generation);
  if (generation.status === 'running') {
    const label = generation.progress?.label;
    if (label && allowedProgressLabels.has(label)) return label;
    return `Generating ${generation.type}`;
  }
  return generationStatusLabel(generation.status);
}

export function generationFilename(generation: Generation): string {
  const ext = generation.media?.contentType === 'video/mp4' ? 'mp4' : generation.media?.contentType === 'image/png' ? 'png' : generation.media?.contentType === 'image/webp' ? 'webp' : 'jpg';
  return `lucidio_${generation.modelId || generation.type}_${generation.seed || generation.id}.${ext}`;
}

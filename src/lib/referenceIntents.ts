import type { Generation, ModelCatalogEntry, VideoReferenceIntent } from '../types';
import { isImageAsset, isVideoAsset } from './generationMedia';

export function supportedReferenceIntents(model: ModelCatalogEntry | null): VideoReferenceIntent[] {
  return model?.modality === 'video' ? model.capabilities.referenceIntents ?? [] : [];
}

export function referenceIntentLabel(intent: VideoReferenceIntent): string {
  switch (intent) {
    case 'image_reference': return 'Image reference';
    case 'first_frame': return 'First frame';
    case 'last_frame': return 'Last frame';
    case 'source_video': return 'Source video';
    case 'audio_reference': return 'Audio reference';
    case 'sample_task': return 'Sample task';
  }
}

export function referenceIntentOptions(model: ModelCatalogEntry | null, generation: Generation): VideoReferenceIntent[] {
  const media = generation.media;
  if (!media) return [];
  if (model?.modality !== 'video') return isImageAsset(media) ? ['image_reference'] : [];

  const supported = supportedReferenceIntents(model);
  const options: VideoReferenceIntent[] = [];
  const hasPrimaryImage = isImageAsset(media);
  const hasThumbnailImage = isImageAsset(media.thumbnail);
  if (isVideoAsset(media) && supported.includes('source_video')) options.push('source_video');
  for (const intent of ['first_frame', 'last_frame', 'image_reference'] as const) {
    if ((hasPrimaryImage || hasThumbnailImage) && supported.includes(intent)) options.push(intent);
  }
  return options;
}

export function defaultReferenceIntent(model: ModelCatalogEntry | null, generation: Generation): VideoReferenceIntent | null {
  return referenceIntentOptions(model, generation)[0] ?? null;
}

export function validateVideoReferenceCombination(intents: VideoReferenceIntent[]): string | null {
  const firstFrameCount = intents.filter((intent) => intent === 'first_frame').length;
  const lastFrameCount = intents.filter((intent) => intent === 'last_frame').length;
  const hasFrameIntent = firstFrameCount > 0 || lastFrameCount > 0;
  const hasNonFrameIntent = intents.some((intent) => intent === 'image_reference' || intent === 'source_video');

  if (firstFrameCount > 1 || lastFrameCount > 1) {
    return 'Select at most one First frame and one Last frame reference.';
  }
  if (lastFrameCount > 0 && firstFrameCount === 0) {
    return 'Last frame requires a First frame reference as well. Use First frame instead for a single starting frame.';
  }
  if (hasFrameIntent && hasNonFrameIntent) {
    return 'First/Last frame references cannot be combined with Image reference or Source video.';
  }
  return null;
}

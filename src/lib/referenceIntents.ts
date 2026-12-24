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
  if (isVideoAsset(media)) {
    if (supported.includes('source_video')) options.push('source_video');
    if (supported.includes('audio_reference')) options.push('audio_reference');
  }
  for (const intent of ['first_frame', 'last_frame', 'image_reference'] as const) {
    if ((hasPrimaryImage || hasThumbnailImage) && supported.includes(intent)) options.push(intent);
  }
  return options;
}

export function defaultReferenceIntent(model: ModelCatalogEntry | null, generation: Generation): VideoReferenceIntent | null {
  return referenceIntentOptions(model, generation)[0] ?? null;
}

export function resolveReferenceIntent(
  model: ModelCatalogEntry | null,
  generation: Generation,
  storedIntent?: VideoReferenceIntent | null
): VideoReferenceIntent | null {
  const options = referenceIntentOptions(model, generation);
  if (storedIntent && options.includes(storedIntent)) return storedIntent;
  return options[0] ?? null;
}

export interface VideoReferenceValidationContext {
  task?: unknown;
  omniReferenceTaskType?: unknown;
  onlySourceVideoReferences?: boolean;
  maxReferenceImages?: number;
  maxReferenceVideos?: number;
  maxReferenceAudios?: number;
  maxTotalReferences?: number;
  audioReferenceRequiresVisual?: boolean;
  includeSourceAudio?: boolean;
  modelName?: string;
}

export function validateVideoReferenceCombination(
  intents: VideoReferenceIntent[],
  context: VideoReferenceValidationContext = {}
): string | null {
  const firstFrameCount = intents.filter((intent) => intent === 'first_frame').length;
  const lastFrameCount = intents.filter((intent) => intent === 'last_frame').length;
  const imageReferenceCount = intents.filter((intent) => intent === 'image_reference').length;
  const sourceVideoCount = intents.filter((intent) => intent === 'source_video').length;
  const audioReferenceCount = intents.filter((intent) => intent === 'audio_reference').length;
  const hasFrameIntent = firstFrameCount > 0 || lastFrameCount > 0;
  const hasNonFrameIntent = imageReferenceCount > 0 || sourceVideoCount > 0 || audioReferenceCount > 0;

  if (firstFrameCount > 1 || lastFrameCount > 1) {
    return 'Select at most one First frame and one Last frame reference.';
  }
  if (lastFrameCount > 0 && firstFrameCount === 0) {
    return 'Last frame requires a First frame reference as well. Use First frame instead for a single starting frame.';
  }
  if (hasFrameIntent && hasNonFrameIntent) {
    return 'First/Last frame references cannot be combined with Image reference, Source video, or Audio reference.';
  }
  if (context.maxReferenceImages !== undefined && imageReferenceCount > context.maxReferenceImages) {
    return `${context.modelName ?? 'This model'} supports at most ${context.maxReferenceImages} Image reference(s).`;
  }
  if (context.maxReferenceVideos !== undefined && sourceVideoCount > context.maxReferenceVideos) {
    return `${context.modelName ?? 'This model'} supports at most ${context.maxReferenceVideos} Source video reference(s).`;
  }
  const sourceAudioSlot = context.task === 'extend' && context.includeSourceAudio ? 1 : 0;
  const effectiveAudioCount = audioReferenceCount + sourceAudioSlot;
  if (context.maxReferenceAudios !== undefined && effectiveAudioCount > context.maxReferenceAudios) {
    return `${context.modelName ?? 'This model'} supports at most ${context.maxReferenceAudios} Audio reference(s)${sourceAudioSlot ? ' (including source audio)' : ''}.`;
  }
  const effectiveTotalReferences = imageReferenceCount + sourceVideoCount + effectiveAudioCount;
  if (context.maxTotalReferences !== undefined && effectiveTotalReferences > context.maxTotalReferences) {
    return `${context.modelName ?? 'This model'} supports at most ${context.maxTotalReferences} reference(s) in total.`;
  }
  if (context.audioReferenceRequiresVisual && audioReferenceCount > 0 && imageReferenceCount === 0 && sourceVideoCount === 0) {
    return `${context.modelName ?? 'This model'} requires at least one Image or Source video reference when using Audio references.`;
  }
  if ((context.task === 'edit' || context.task === 'extend') && sourceVideoCount !== 1) {
    return `Task "${context.task}" requires exactly one Source video reference.`;
  }
  if (context.onlySourceVideoReferences && intents.some((intent) => intent !== 'source_video')) {
    return `${context.modelName ?? 'This model'} ${String(context.task ?? 'extend')} accepts only a single Source video reference.`;
  }
  if ((context.omniReferenceTaskType === 'edit' || context.omniReferenceTaskType === 'extend') && sourceVideoCount < 1) {
    return `Reference task "${context.omniReferenceTaskType}" requires at least one Source video reference.`;
  }
  return null;
}

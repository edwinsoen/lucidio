import { useEffect } from 'react';
import { Download, RotateCw, Star, Trash2, X } from 'lucide-react';
import type { Generation, ModelCatalog, Project, Scene } from '../types';
import type { ResolveMediaUrl } from '../app/useMediaUrls';
import { fmtDur, palStyle } from '../lib/data';
import { generationFailureDetail, generationFailureLabel, generationFailureMessage, generationProgressLabel, generationStatusLabel } from '../lib/generationMedia';
import { activeTaskRule, displayCatalogValue, modelById, modelName, parameterLabel } from '../lib/modelCatalog';
import { formatCostUsd, isValidCost } from '../lib/usageMeter';
import { useRecoveringMediaUrl } from '../lib/useRecoveringMediaUrl';

export function PreviewModal({
  catalog,
  entry,
  mediaUrl,
  posterUrl,
  previousGenerationId,
  nextGenerationId,
  confirmingDelete,
  onResolveMediaUrl,
  onNavigate,
  onClose,
  onFavorite,
  onAskDelete,
  onCancelDelete,
  onDelete,
  onDownload,
  onRetry
}: {
  catalog: ModelCatalog | null;
  entry: { generation: Generation; scene: Scene; project: Project };
  mediaUrl?: string;
  posterUrl?: string;
  previousGenerationId: string | null;
  nextGenerationId: string | null;
  confirmingDelete: boolean;
  onResolveMediaUrl: ResolveMediaUrl;
  onNavigate: (generationId: string) => void;
  onClose: () => void;
  onFavorite: (sceneId: string, generationId: string) => void;
  onAskDelete: (generationId: string) => void;
  onCancelDelete: () => void;
  onDelete: (sceneId: string, generationId: string) => void;
  onDownload: (generation: Generation) => void;
  onRetry: (generationId: string) => void;
}) {
  const { generation, scene } = entry;
  const model = modelById(catalog, generation.modelId);
  const pending = generation.status === 'queued' || generation.status === 'running' || generation.status === 'uploading';
  const failed = generation.status === 'failed';
  const canRetry = failed && Boolean(generation.retryable && generation.jobId);
  const progressLabel = generationProgressLabel(generation);
  const failureLabel = generationFailureLabel(generation);
  const failureMessage = failed ? generationFailureMessage(generation) : '';
  const failureDetail = generationFailureDetail(generation);
  const primaryMedia = useRecoveringMediaUrl(generation, mediaUrl, 'preview', 'primary', onResolveMediaUrl);
  const posterMedia = useRecoveringMediaUrl(generation, posterUrl, 'thumbnail', 'thumbnail', onResolveMediaUrl);
  const previewFailed = Boolean(generation.media && primaryMedia.failed);

  useEffect(() => {
    if (!generation.media) return;
    if (!mediaUrl) {
      void onResolveMediaUrl(generation, 'preview', 'primary').catch(() => {
        primaryMedia.markResolveFailed();
      });
    }
    if (generation.type === 'video' && generation.media.thumbnail && !posterUrl) {
      void onResolveMediaUrl(generation, 'thumbnail', 'thumbnail').catch(() => {
        posterMedia.markResolveFailed();
      });
    }
  }, [
    generation.id,
    generation.media?.key,
    generation.media?.thumbnail?.key,
    generation.type,
    mediaUrl,
    posterUrl,
    onResolveMediaUrl,
    primaryMedia.markResolveFailed,
    posterMedia.markResolveFailed
  ]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'ArrowLeft' && previousGenerationId) {
        event.preventDefault();
        onNavigate(previousGenerationId);
      }
      if (event.key === 'ArrowRight' && nextGenerationId) {
        event.preventDefault();
        onNavigate(nextGenerationId);
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [nextGenerationId, onNavigate, previousGenerationId]);

  const generationParams = Object.entries(generation.params ?? {}).map(([key, value]) => [parameterLabel(key), displayCatalogValue(value)]);
  const extTailSeconds = model?.capabilities.extensionInput?.defaultTailSeconds ?? 5;
  const extensionLabel = generation.extension
    ? (generation.extension.sourceMode === 'full_video'
      ? 'Full video'
      : generation.extension.includeSourceAudio
        ? `${extTailSeconds}s tail + source audio`
        : `${extTailSeconds}s tail`)
    : null;
  const omitted = new Set(
    activeTaskRule(model, { mode: generation.type, params: generation.params ?? {} })?.omitParameters
  );
  if (generation.params?.omni_reference_task_type === 'edit' || generation.params?.omni_reference_task_type === 'extend') {
    omitted.add('ratio');
  }
  const actualDuration = generation.media?.durationSeconds;
  const badgeDurationSeconds = actualDuration !== undefined && actualDuration > 0
    ? actualDuration
    : (!omitted.has('duration') && generation.length > 0 ? generation.length : undefined);
  const displayDurationParam = badgeDurationSeconds !== undefined
    ? `${Math.round(badgeDurationSeconds)}s`
    : omitted.has('duration')
      ? 'Matches source'
      : 'Auto';
  const params = [
    ['Model', model?.displayName ?? modelName(catalog, generation.modelId)],
    ['Type', generation.type === 'video' ? 'Video' : 'Image'],
    ['Aspect ratio', omitted.has('ratio') ? 'Matches source' : generation.ratio],
    ['Resolution', omitted.has('resolution') ? 'Matches source' : generation.res],
    ...(generation.type === 'video'
      ? [
        ['Duration', displayDurationParam],
        ['Frame rate', `${generation.fps} fps`],
        ['Camera motion', generation.camera ? 'On' : 'Off'],
        ...(!omitted.has('generate_audio') ? [['Audio', generation.audio ? 'On' : 'Off']] : [])
      ]
      : [['Guidance', String(generation.guidance)]]),
    ...generationParams,
    ...(extensionLabel ? [['Extension reference', extensionLabel]] : []),
    ['Status', generationStatusLabel(generation.status)],
    ...(isValidCost(generation.usage?.costUsd)
      ? [['Cost', generation.usage?.isByok ? `${formatCostUsd(generation.usage.costUsd)} (BYOK)` : formatCostUsd(generation.usage.costUsd)]]
      : []),
    ...(generation.usage?.isByok && isValidCost(generation.usage.upstreamCostUsd)
      ? [['Upstream cost', formatCostUsd(generation.usage.upstreamCostUsd)]]
      : []),
    ...(!omitted.has('seed') ? [['Seed', `#${generation.seed || 'random'}`]] : [])
  ];

  return (
    <div className={generation.type === 'video' ? 'modal video-modal' : 'modal'} onClick={onClose}>
      <div className="preview" onClick={(event) => event.stopPropagation()}>
        <div className="preview-media" style={palStyle(generation.pal)}>
          {primaryMedia.visibleUrl && generation.type === 'video' && (
            <video className="media-video" src={primaryMedia.visibleUrl} poster={posterMedia.visibleUrl} onError={primaryMedia.onError} controls playsInline preload="auto" />
          )}
          {primaryMedia.visibleUrl && generation.type !== 'video' && (
            <img className="media-img" src={primaryMedia.visibleUrl} alt={generation.prompt} onError={primaryMedia.onError} />
          )}
          {!primaryMedia.visibleUrl && posterMedia.visibleUrl && generation.type === 'video' && (
            <img className="media-img" src={posterMedia.visibleUrl} alt={`${generation.prompt} thumbnail`} onError={posterMedia.onError} />
          )}
          {!primaryMedia.visibleUrl && (!posterMedia.visibleUrl || previewFailed) && (
            <div className={failed ? 'status-overlay error' : 'status-overlay'}>
              <b>{previewFailed ? 'Preview unavailable' : failed ? failureLabel : progressLabel}</b>
              {failed && !previewFailed && failureMessage && (
                <p className="status-error-detail preview-status-error">{failureMessage}</p>
              )}
              {pending && <i aria-hidden="true" />}
              {canRetry && (
                <button type="button" className="preview-retry-button" onClick={() => onRetry(generation.id)}>
                  <RotateCw size={14} strokeWidth={2.2} /> Retry remaining step
                </button>
              )}
              {previewFailed && (
                <button type="button" className="preview-retry-button" disabled={primaryMedia.retrying} onClick={primaryMedia.retry}>
                  <RotateCw size={14} strokeWidth={2.2} /> {primaryMedia.retrying ? 'Retrying…' : 'Retry preview'}
                </button>
              )}
            </div>
          )}
          {generation.type === 'video' && <span>{badgeDurationSeconds !== undefined ? fmtDur(badgeDurationSeconds) : 'Auto'}</span>}
          <button className="preview-nav prev" disabled={!previousGenerationId} onClick={() => previousGenerationId && onNavigate(previousGenerationId)} aria-label="Previous generation">‹</button>
          <button className="preview-nav next" disabled={!nextGenerationId} onClick={() => nextGenerationId && onNavigate(nextGenerationId)} aria-label="Next generation">›</button>
        </div>
        <aside>
          <header>
            <div>
              <small>Preview</small>
              <strong>{scene.name}</strong>
            </div>
            <button onClick={onClose} aria-label="Close preview"><X size={17} strokeWidth={2.2} /></button>
          </header>
          <div className="preview-scroll">
            <section>
              <h3>Prompt</h3>
              <p>{generation.prompt}</p>
            </section>
            <section>
              <h3>Parameters</h3>
              {params.map(([key, value]) => <div className="param" key={key}><span>{key}</span><b>{value}</b></div>)}
            </section>
            {failed && (
              <section className="preview-error">
                <h3>Error</h3>
                <p>{failureDetail}</p>
                {canRetry && (
                  <button type="button" className="preview-retry-button full" onClick={() => onRetry(generation.id)}>
                    <RotateCw size={14} strokeWidth={2.2} /> Retry remaining step
                  </button>
                )}
              </section>
            )}
          </div>
          <footer>
            {confirmingDelete ? (
              <div className="preview-delete-panel">
                <span>Delete this generation?</span>
                <button onClick={onCancelDelete}>Cancel</button>
                <button className="danger" onClick={() => onDelete(scene.id, generation.id)}>Delete</button>
              </div>
            ) : (
              <>
                <button className={generation.preferred ? 'fav active' : 'fav'} onClick={() => onFavorite(scene.id, generation.id)}>
                  <Star size={15} fill={generation.preferred ? 'currentColor' : 'none'} /> {generation.preferred ? 'Favorited' : 'Favorite'}
                </button>
                <button title="Download" disabled={!generation.media} onClick={() => onDownload(generation)}><Download size={16} /></button>
                <button title={generation.preferred ? 'Unfavorite to delete' : 'Delete'} disabled={generation.preferred} onClick={() => !generation.preferred && onAskDelete(generation.id)}><Trash2 size={16} /></button>
              </>
            )}
          </footer>
        </aside>
      </div>
    </div>
  );
}

import { useEffect, type KeyboardEvent, type MouseEvent } from 'react';
import { Download, Orbit, RotateCw, Star, Trash2, Volume2, VolumeX } from 'lucide-react';
import type { Generation, ModelCatalog } from '../types';
import type { ResolveMediaUrl } from '../app/useMediaUrls';
import type { GalleryViewMode } from '../state/uiReducer';
import { fmtDur, palStyle } from '../lib/data';
import { generationFailureDetail, generationFailureLabel, generationFailureMessage, generationProgressLabel, generationStatusLabel, previewAssetRole } from '../lib/generationMedia';
import { activeTaskRule, modelById, modelName } from '../lib/modelCatalog';
import { formatCostUsd, isValidCost, resolveGenerationProviderTask } from '../lib/usageMeter';
import { useRecoveringMediaUrl } from '../lib/useRecoveringMediaUrl';
import { GenerationActionMenu } from './GenerationActionMenu';

interface GenerationCardProps {
  catalog: ModelCatalog | null;
  generation: Generation;
  sceneId: string;
  viewMode: GalleryViewMode;
  isRef: boolean;
  confirming: boolean;
  mediaUrl?: string;
  onResolveMediaUrl: ResolveMediaUrl;
  onPreview: (generationId: string) => void;
  onTogglePreferred: (sceneId: string, generationId: string) => void;
  onToggleReference: (generationId: string) => void;
  onAskDelete: (generationId: string) => void;
  onCancelDelete: () => void;
  onDelete: (sceneId: string, generationId: string) => void;
  onDownload: (generation: Generation) => void;
  onRetry: (generationId: string) => void;
}

export function GenerationCard({
  catalog,
  generation,
  sceneId,
  viewMode,
  isRef,
  confirming,
  mediaUrl,
  onResolveMediaUrl,
  onPreview,
  onTogglePreferred,
  onToggleReference,
  onAskDelete,
  onCancelDelete,
  onDelete,
  onDownload,
  onRetry
}: GenerationCardProps) {
  const model = modelById(catalog, generation.modelId);
  const isVideo = generation.type === 'video';
  const omitted = new Set(
    isVideo ? activeTaskRule(model, { mode: generation.type, params: generation.params ?? {} })?.omitParameters : undefined
  );
  const isList = viewMode !== 'grid';
  const hasThumbnail = viewMode !== 'compact-list';
  const pending = generation.status === 'queued' || generation.status === 'running' || generation.status === 'uploading';
  const failed = generation.status === 'failed';
  const canRetry = failed && Boolean(generation.retryable && generation.jobId);
  const hasStatusOverlay = pending || failed;
  const pendingVideoList = isList && isVideo && pending;
  const previewRole = previewAssetRole(generation);
  const thumbnailMedia = useRecoveringMediaUrl(generation, mediaUrl, 'thumbnail', previewRole, onResolveMediaUrl);
  const progressLabel = generationProgressLabel(generation);
  const failureLabel = generationFailureLabel(generation);
  const failureMessage = failed ? generationFailureMessage(generation) : '';
  const failureDetail = failed ? generationFailureDetail(generation) : '';
  const imageStatusLabel = failed ? generationStatusLabel(generation.status) : pending ? progressLabel : generationStatusLabel(generation.status);
  const rowStatusLabel = failed ? failureLabel : progressLabel;
  const thumbnailStatusLabel = isList && failed ? 'Failed' : isList ? progressLabel : rowStatusLabel;

  useEffect(() => {
    if (hasThumbnail && generation.media && !mediaUrl) {
      void onResolveMediaUrl(generation, 'thumbnail', previewRole).catch(() => {
        thumbnailMedia.markResolveFailed();
      });
    }
  }, [generation.id, generation.media?.key, hasThumbnail, mediaUrl, onResolveMediaUrl, previewRole, thumbnailMedia.markResolveFailed]);

  const openPreview = () => onPreview(generation.id);

  const handleCardClick = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
    if (
      isList
      && !confirming
      && !(event.target instanceof Element && event.target.closest('button, .gen-actions-overflow, .gen-action-popover'))
    ) {
      openPreview();
    }
  };

  const handleCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!isList || confirming || event.target !== event.currentTarget) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    openPreview();
  };

  const showInteractiveGridRetry = !isList && canRetry;
  const showThumbnailRetry = !isList && !hasStatusOverlay && Boolean(generation.media) && thumbnailMedia.failed;

  const thumbnail = hasThumbnail && (
    <div className="thumb-wrap">
      <button
        className="thumb"
        type="button"
        style={palStyle(generation.pal)}
        onClick={(event) => {
          event.stopPropagation();
          openPreview();
        }}
        aria-label={failed ? `Preview failed ${generation.type}: ${failureDetail}` : 'Preview generation'}
      >
        {thumbnailMedia.visibleUrl && <img className="media-img" src={thumbnailMedia.visibleUrl} alt={generation.prompt} onError={thumbnailMedia.onError} />}
        {pendingVideoList && (
          <div className="status-overlay progress-only">
            <span className="status-spinner" aria-hidden="true" />
          </div>
        )}
        {!pendingVideoList && hasStatusOverlay && !showInteractiveGridRetry && (
          <div className={failed ? 'status-overlay error' : 'status-overlay'}>
            <b>{thumbnailStatusLabel}</b>
            {failed && !isList && failureMessage && (
              <span className="status-error-detail" title={failureMessage}>{failureMessage}</span>
            )}
            {pending && !isList && <i aria-hidden="true" />}
            {failed && !isList && <span className="status-details-link">Show Details</span>}
          </div>
        )}
        {isVideo && !hasStatusOverlay && !showThumbnailRetry && (
          <>
            <span className="duration">
              {generation.media?.durationSeconds && generation.media.durationSeconds > 0
                ? fmtDur(generation.media.durationSeconds)
                : !omitted.has('duration') && generation.length > 0
                  ? fmtDur(generation.length)
                  : 'Auto'}
            </span>
            <i className="play" />
          </>
        )}
      </button>
      {showInteractiveGridRetry && (
        <div className="status-overlay error">
          <b>{thumbnailStatusLabel}</b>
          {failureMessage && (
            <span className="status-error-detail compact" title={failureMessage}>{failureMessage}</span>
          )}
          <div className="status-overlay-actions">
            <button
              type="button"
              className="status-retry-button"
              onClick={(event) => {
                event.stopPropagation();
                onRetry(generation.id);
              }}
            >
              <RotateCw size={12} strokeWidth={2.3} /> Retry
            </button>
            <button
              type="button"
              className="status-details-button"
              onClick={(event) => {
                event.stopPropagation();
                openPreview();
              }}
            >
              Details
            </button>
          </div>
        </div>
      )}
      {showThumbnailRetry && (
        <div className="status-overlay">
          <b>Thumbnail unavailable</b>
          <div className="status-overlay-actions">
            <button
              type="button"
              className="status-retry-button"
              disabled={thumbnailMedia.retrying}
              onClick={(event) => {
                event.stopPropagation();
                thumbnailMedia.retry();
              }}
            >
              <RotateCw size={12} strokeWidth={2.3} /> {thumbnailMedia.retrying ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const statusLine = isList && hasStatusOverlay && (
    <div className={`${failed ? 'gen-status-line failed' : 'gen-status-line'} ${pending ? 'in-progress' : ''}`}>
      {pendingVideoList && !hasThumbnail && <span className="status-spinner" aria-hidden="true" />}
      <div className="gen-status-text">
        <span className="gen-status-label">{rowStatusLabel}</span>
        {failed && failureMessage && (
          <span className="gen-error-detail" title={failureMessage}>{failureMessage}</span>
        )}
      </div>
      {canRetry && (
        <button
          type="button"
          className="status-retry-inline"
          onClick={(event) => {
            event.stopPropagation();
            onRetry(generation.id);
          }}
        >
          <RotateCw size={12} strokeWidth={2.3} /> Retry
        </button>
      )}
      {failed && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            openPreview();
          }}
        >
          Show Details
        </button>
      )}
    </div>
  );

  const costUsd = generation.usage?.costUsd;
  const costLabel = isValidCost(costUsd) ? formatCostUsd(costUsd) : null;
  const providerTask = resolveGenerationProviderTask(generation);
  const isOpenRouter = providerTask?.provider === 'openrouter' || model?.provider === 'openrouter';
  const upstreamCostUsd = generation.usage?.upstreamCostUsd;
  const costTitle = costLabel
    ? generation.usage?.isByok
      ? isValidCost(upstreamCostUsd)
        ? `${isOpenRouter ? 'OpenRouter fee' : 'Fee'}: ${costLabel} (BYOK · upstream est. ${formatCostUsd(upstreamCostUsd)})`
        : `${isOpenRouter ? 'OpenRouter fee' : 'Fee'}: ${costLabel} (BYOK)`
      : `${isOpenRouter ? 'OpenRouter actual cost' : 'Actual cost'}: ${costLabel}`
    : undefined;

  const stateBadges = (generation.preferred || isRef) ? (
    <span className="gen-mobile-badges">
      {generation.preferred && (
        <span className="gen-state-badge preferred" title="Favorited" aria-label="Favorited">
          <Star size={11} fill="currentColor" aria-hidden="true" />
        </span>
      )}
      {isRef && (
        <span className="gen-state-badge ref" title="Selected as reference">REF</span>
      )}
    </span>
  ) : null;

  const promptAndMeta = (
    <>
      <p>{generation.prompt}</p>
      <div className="meta">
        <span>{model?.displayName ?? modelName(catalog, generation.modelId)}{omitted.has('resolution') ? '' : ` · ${generation.res}`}</span>
        {isList && stateBadges}
        {!isVideo && (
          <b>
            {costLabel && <span className="meta-cost" title={costTitle}>{costLabel}</span>}
            {costLabel ? ` · ${imageStatusLabel}` : imageStatusLabel}
          </b>
        )}
        {isVideo && (
          <b className="meta-icons">
            {costLabel && <span className="meta-cost" title={costTitle}>{costLabel}</span>}
            <span title={generation.camera ? 'Camera motion on' : 'Camera motion off'}>
              <Orbit size={13} className={generation.camera ? 'enabled' : 'disabled'} aria-label={generation.camera ? 'Camera motion on' : 'Camera motion off'} />
            </span>
            {!omitted.has('generate_audio') && (generation.audio ? (
              <span title="Audio on"><Volume2 size={13} className="enabled" aria-label="Audio on" /></span>
            ) : (
              <span title="Audio off"><VolumeX size={13} className="disabled" aria-label="Audio off" /></span>
            ))}
          </b>
        )}
      </div>
    </>
  );

  const body = (
    <div className="gen-body">
      {pendingVideoList && statusLine}
      {promptAndMeta}
      {!pendingVideoList && statusLine}
    </div>
  );

  const actions = (
    <>
      <div className="gen-actions" onClick={(event) => event.stopPropagation()}>
        <button className={generation.preferred ? 'active' : ''} type="button" title="Mark preferred" aria-label={generation.preferred ? 'Unfavorite' : 'Favorite'} onClick={() => onTogglePreferred(sceneId, generation.id)}>
          <Star size={15} fill={generation.preferred ? 'currentColor' : 'none'} aria-hidden="true" />
        </button>
        <button className={isRef ? 'active ref' : 'ref'} type="button" disabled={!generation.media} title={generation.media ? 'Use as reference' : 'Only completed stored media can be references'} onClick={() => onToggleReference(generation.id)}>
          REF
        </button>
        <button type="button" title="Download" aria-label="Download" disabled={!generation.media} onClick={() => onDownload(generation)}>
          <Download size={15} aria-hidden="true" />
        </button>
        <button type="button" title={generation.preferred ? 'Unfavorite to delete' : 'Delete'} aria-label={generation.preferred ? 'Unfavorite to delete' : 'Delete'} disabled={generation.preferred} onClick={() => onAskDelete(generation.id)}>
          <Trash2 size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="gen-actions-overflow" onClick={(event) => event.stopPropagation()}>
        {!isList && stateBadges}
        <GenerationActionMenu
          generation={generation}
          sceneId={sceneId}
          isRef={isRef}
          onTogglePreferred={onTogglePreferred}
          onToggleReference={onToggleReference}
          onDownload={onDownload}
          onAskDelete={onAskDelete}
        />
      </div>
    </>
  );

  return (
    <article
      className={`generation ${viewMode} ${pending ? 'pending' : ''} ${failed ? 'failed' : ''}`}
      onClick={handleCardClick}
      onKeyDown={handleCardKeyDown}
      tabIndex={isList && !confirming ? 0 : undefined}
      aria-label={isList && !confirming ? `Preview generation: ${generation.prompt}` : undefined}
    >
      {!confirming ? (
        <>
          {thumbnail}
          {body}
          {actions}
        </>
      ) : (
        <div className="delete-panel">
          <span>Delete this generation?</span>
          <div>
            <button type="button" onClick={onCancelDelete}>Cancel</button>
            <button type="button" className="danger" onClick={() => onDelete(sceneId, generation.id)}>Delete</button>
          </div>
        </div>
      )}
    </article>
  );
}

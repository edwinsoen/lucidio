import { useEffect, useRef, useState } from 'react';
import { LogIn, Plus, Volume2, X } from 'lucide-react';
import type { Generation, GenerationControls, GenerationReferenceSelection, ModelCatalog, ModelCatalogEntry, OutputMode, UploadedReference, VideoReferenceIntent } from '../types';
import { api } from '../lib/api';
import type { AuthState } from '../app/useAuth';
import { mediaUrlFromCache, type MediaUrlCache, type ResolveMediaUrl } from '../app/useMediaUrls';
import { fmtDur, palStyle } from '../lib/data';
import {
  activeTaskForControls,
  activeTaskRule,
  advancedParameters,
  effectiveDurationSpec,
  effectiveIncludeSourceAudio,
  modeLabel,
  modelsForMode,
  parameter,
  supportsAudio,
  supportsAudioReference,
  supportsAudioToggle,
  supportsCamera,
  supportsGuidance,
  supportsLocalReferenceUpload,
  supportsSeed,
  supportsVideoExtension,
  taskParameter
} from '../lib/modelCatalog';
import type { ParamPatch } from '../lib/modelCatalog';
import { isAudioAsset, mediaUrlCacheKey, previewAssetRole } from '../lib/generationMedia';
import { referenceIntentLabel, referenceIntentOptions, resolveReferenceIntent } from '../lib/referenceIntents';
import { useRecoveringMediaUrl } from '../lib/useRecoveringMediaUrl';
import { AdvancedParamField, DurationControl, SelectOrText, Toggle } from './controls';

export function Sidebar({ catalog, controls, currentModel, references, uploadedReferences, uploadingReference, referenceSelections, mediaUrls, apiStatus, auth, canGenerate, generating, composerOpen, onCloseComposer, onSetMode, onControls, onReferenceIntent, onRemoveRef, onUploadReference, onRemoveUploadedReference, onGenerate, onResolveMediaUrl }: {
  catalog: ModelCatalog | null;
  controls: GenerationControls;
  currentModel: ModelCatalogEntry | null;
  references: Generation[];
  uploadedReferences: UploadedReference[];
  uploadingReference: boolean;
  referenceSelections: GenerationReferenceSelection[];
  mediaUrls: MediaUrlCache;
  apiStatus: string;
  auth: Pick<AuthState, 'status' | 'isAuthorized' | 'authError' | 'signIn' | 'handleAuthFailure'>;
  canGenerate: boolean;
  generating: boolean;
  composerOpen: boolean;
  onCloseComposer: () => void;
  onSetMode: (mode: OutputMode) => void;
  onControls: (patch: Partial<GenerationControls> & { params?: ParamPatch }) => void;
  onReferenceIntent: (id: string, intent: VideoReferenceIntent) => void;
  onRemoveRef: (id: string) => void;
  onUploadReference: (file: File) => void;
  onRemoveUploadedReference: (id: string) => void;
  onGenerate: () => void;
  onResolveMediaUrl: ResolveMediaUrl;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const canUploadImage = supportsLocalReferenceUpload(currentModel);
  const canAudioRef = supportsAudioReference(currentModel);
  const canUploadReference = canUploadImage || canAudioRef;
  const imageModels = modelsForMode(catalog, 'image');
  const videoModels = modelsForMode(catalog, 'video');
  const modelOptions = modelsForMode(catalog, controls.mode);
  const isVideo = controls.mode === 'video';
  const taskParam = isVideo ? taskParameter(currentModel) : null;
  const activeTask = activeTaskForControls(currentModel, controls);
  const taskRule = isVideo ? activeTaskRule(currentModel, controls) : null;
  const omittedParams = new Set(taskRule?.omitParameters);
  const omniTask = isVideo ? controls.params.omni_reference_task_type : undefined;
  const qualityParam = isVideo ? parameter(currentModel, 'quality') : null;
  const activeQuality = qualityParam ? String(controls.params.quality ?? qualityParam.default ?? qualityParam.enum?.[0] ?? '') : undefined;
  const canExtend = supportsVideoExtension(currentModel);
  const isExtendTask = isVideo && canExtend && activeTask === 'extend';
  const extSpec = currentModel?.capabilities.extensionInput;
  const extDefaultSourceMode = extSpec?.defaultSourceMode ?? 'tail_5s';
  const extSupportsSourceAudio = Boolean(extSpec?.supportsSourceAudioExtraction);
  const extTailSeconds = extSpec?.defaultTailSeconds ?? 5;
  const extRangeLabel = extSpec?.minSeconds !== undefined && extSpec?.maxSeconds !== undefined
    ? `${extSpec.minSeconds}–${extSpec.maxSeconds}s clip`
    : 'Full clip';
  const extSourceMode = controls.extension?.sourceMode ?? extDefaultSourceMode;
  const extIncludeSourceAudio = effectiveIncludeSourceAudio(currentModel, controls);

  const ratioOmitted = isVideo && (omittedParams.has('ratio') || omniTask === 'edit' || omniTask === 'extend');
  const resOmitted = isVideo && omittedParams.has('resolution');
  const durationOmitted = isVideo && omittedParams.has('duration');
  const durationLockedAuto = isVideo && omniTask === 'edit';
  const audioOmitted = isVideo && omittedParams.has('generate_audio');

  const ratioOptions = currentModel?.capabilities.aspectRatios ?? [];
  const resolutionOptions = currentModel?.capabilities.resolutions ?? [];
  const fpsOptions = currentModel?.capabilities.frameRates ?? [];
  const duration = isVideo && !durationLockedAuto ? effectiveDurationSpec(currentModel, controls) : undefined;
  const advanced = advancedParameters(currentModel);
  const canSeed = supportsSeed(currentModel) && !(isVideo && omittedParams.has('seed'));
  const canGuidance = supportsGuidance(currentModel);
  const canCamera = supportsCamera(currentModel);
  const canAudio = supportsAudio(currentModel) && !audioOmitted;
  const canToggleAudio = supportsAudioToggle(currentModel);

  const resolvedRefEntries = references.map((generation) => ({
    generation,
    intent: resolveReferenceIntent(
      currentModel,
      generation,
      referenceSelections.find((selection) => selection.generationId === generation.id)?.intent
    )
  }));

  const ratioFollowsFirstFrame = isVideo && currentModel?.provider === 'byteplus' && resolvedRefEntries.some(
    ({ intent }) => intent === 'first_frame' || intent === 'last_frame'
  );

  const sourceVideoGeneration = isExtendTask
    ? resolvedRefEntries.find(({ intent }) => intent === 'source_video')?.generation
    : undefined;
  const sourceVideoSilent = Boolean(sourceVideoGeneration && sourceVideoGeneration.audio === false);
  const sourceVideoMismatchRatio = !ratioOmitted
    && sourceVideoGeneration
    && sourceVideoGeneration.ratio
    && sourceVideoGeneration.ratio !== controls.ratio
    && ratioOptions.includes(sourceVideoGeneration.ratio)
    ? sourceVideoGeneration.ratio
    : null;

  // Deterministic @ImageN / @AudioN tags matching backend prepareVideoJobReferences ordering for Muse Video 2.
  const showTagBadges = isVideo && currentModel?.family === 'muse';
  const refTags = new Map<string, string>();
  const uploadedTags = new Map<string, string>();
  if (showTagBadges) {
    let imageIdx = 0;
    let audioIdx = extIncludeSourceAudio ? 1 : 0;
    for (const { generation, intent } of resolvedRefEntries) {
      if (intent === 'image_reference') refTags.set(generation.id, `@Image${++imageIdx}`);
      else if (intent === 'audio_reference') refTags.set(generation.id, `@Audio${++audioIdx}`);
    }
    for (const uploaded of uploadedReferences) {
      if (isAudioAsset(uploaded.media)) uploadedTags.set(uploaded.id, `@Audio${++audioIdx}`);
    }
  }

  const showAuthGate = auth.status === 'unauthenticated' || auth.status === 'misconfigured';

  return (
    <aside className={`sidebar ${composerOpen ? 'composer-open' : ''}`}>
      <div className="composer-head"><strong>Create</strong><button onClick={onCloseComposer} aria-label="Close create form"><X size={18} strokeWidth={2.2} /></button></div>
      <div className="sidebar-scroll">
        {showAuthGate && (
          <section className={`sidebar-auth-gate ${auth.authError ? 'has-error' : ''}`} role="status">
            <p>{auth.authError || 'Sign in with an allowlisted Google account to load models and generate.'}</p>
            {auth.status === 'unauthenticated' && (
              <button type="button" className="sidebar-auth-button" onClick={auth.signIn}>
                <LogIn size={14} strokeWidth={2.2} />
                <span>Sign in with Google</span>
              </button>
            )}
          </section>
        )}
        <section className="field"><div className="label-row"><span>Output</span></div><div className="segment"><button className={!isVideo ? 'selected' : ''} disabled={!imageModels.length} onClick={() => onSetMode('image')}>Image</button><button className={isVideo ? 'selected' : ''} disabled={!videoModels.length} title={videoModels.length ? 'Generate video with configured video models' : 'No configured video models available'} onClick={() => onSetMode('video')}>Video</button></div></section>
        <section className="field"><label>Model</label>{modelOptions.length ? <SelectOrText value={controls.modelId} options={modelOptions.map((model) => model.id)} labelFor={(id) => modelOptions.find((model) => model.id === id)?.displayName ?? String(id)} onChange={(modelId) => onControls({ modelId })} /> : <div className="empty-ref">{showAuthGate ? 'Sign in with Google to load available models.' : auth.status === 'loading' ? 'Checking session…' : `No ${modeLabel(controls.mode).toLowerCase()} models available.`}</div>}</section>
        {taskParam?.enum && taskParam.enum.length > 0 && (
          <section className="field">
            <div className="label-row"><label>Task</label></div>
            <div className="segment">
              {taskParam.enum.map((option) => {
                const value = String(option);
                const selected = activeTask === value;
                return (
                  <button
                    key={value}
                    type="button"
                    className={selected ? 'selected' : ''}
                    onClick={() => onControls({ params: { task: option } })}
                  >
                    {value.charAt(0).toUpperCase() + value.slice(1)}
                  </button>
                );
              })}
            </div>
            {taskRule?.notes && !isExtendTask && <small className="extension-hint">{taskRule.notes}</small>}
          </section>
        )}
        {isExtendTask && (
          <section className="field extension-panel">
            <div className="label-row">
              <label>Extension reference</label>
              <small className="accent">
                {extSourceMode === extDefaultSourceMode
                  ? 'Suggested'
                  : extSourceMode === 'tail_5s'
                    ? `${extTailSeconds}s tail`
                    : extRangeLabel}
              </small>
            </div>
            <div className="segment">
              <button
                type="button"
                className={extSourceMode === 'tail_5s' ? 'selected' : ''}
                onClick={() => { if (extSourceMode !== 'tail_5s') onControls({ extension: { sourceMode: 'tail_5s', includeSourceAudio: extSupportsSourceAudio } }); }}
              >
                {extTailSeconds}s tail
              </button>
              <button
                type="button"
                className={extSourceMode === 'full_video' ? 'selected' : ''}
                onClick={() => { if (extSourceMode !== 'full_video') onControls({ extension: { sourceMode: 'full_video', includeSourceAudio: false } }); }}
              >
                Full video
              </button>
            </div>
            {extSourceMode === 'tail_5s' && extSupportsSourceAudio && (
              <Toggle
                label="Source audio (@Audio1)"
                enabled
                checked={extIncludeSourceAudio}
                onToggle={() => onControls({ extension: { sourceMode: 'tail_5s', includeSourceAudio: !extIncludeSourceAudio } })}
              />
            )}
            <small className="extension-hint">
              {extSourceMode === 'tail_5s'
                ? (extIncludeSourceAudio
                  ? (sourceVideoSilent
                    ? 'Selected source video was generated without audio; turn off Source audio if attaching other audio references.'
                    : `Uses the last ${extTailSeconds}s to lower input cost and prevent earlier-act bleed, while attaching full source audio as @Audio1.`)
                  : `Uses the last ${extTailSeconds}s of the source video to lower input cost and preserve final-frame motion.`)
                : `Sends the full source clip${extDefaultSourceMode === 'full_video' ? '' : ` (higher input cost than ${extTailSeconds}s tail)`}.`}
            </small>
            {taskRule?.notes && <small className="extension-hint">{taskRule.notes}</small>}
          </section>
        )}
        <section className="field"><div className="label-row"><label>Prompt</label><small>{controls.prompt.length} chars</small></div><textarea rows={4} value={controls.prompt} placeholder="Describe the shot…" onChange={(event) => onControls({ prompt: event.target.value })} /></section>
        <section className="field">
          <div className="label-row"><label>References</label><small>{references.length + uploadedReferences.length} selected</small></div>
          {references.length || uploadedReferences.length ? (
            <div className="refs">
              {resolvedRefEntries.map(({ generation, intent }) => (
                <ReferenceThumb
                  key={generation.id}
                  currentModel={currentModel}
                  generation={generation}
                  selectedIntent={intent}
                  tagBadge={refTags.get(generation.id)}
                  mediaUrl={mediaUrlFromCache(mediaUrls, mediaUrlCacheKey(generation, previewAssetRole(generation), 'thumbnail'))}
                  onResolveMediaUrl={onResolveMediaUrl}
                  onReferenceIntent={onReferenceIntent}
                  onRemoveRef={onRemoveRef}
                />
              ))}
              {uploadedReferences.map((reference) => (
                <UploadedReferenceThumb
                  key={reference.id}
                  reference={reference}
                  isAuthorized={auth.isAuthorized}
                  onAuthFailure={auth.handleAuthFailure}
                  tagBadge={uploadedTags.get(reference.id)}
                  onRemove={onRemoveUploadedReference}
                />
              ))}
            </div>
          ) : (
            <div className="empty-ref">
              {canUploadImage
                ? 'Add an image from your device or select a completed generation.'
                : canAudioRef
                  ? 'Select completed generated media as a reference (source video, audio, or image), or upload a WAV/MP3 audio reference.'
                  : 'Select completed generated media to use as a reference here. Video models can use image thumbnails, first/last frames, or source videos when supported.'}
            </div>
          )}
          {canUploadReference && (
            <>
              <input
                ref={fileInputRef}
                className="reference-file-input"
                type="file"
                accept={canUploadImage ? 'image/jpeg,image/png,image/webp' : 'audio/wav,audio/x-wav,audio/mpeg,.wav,.mp3'}
                aria-label={canUploadImage ? 'Choose local reference image' : 'Choose local audio reference'}
                onChange={(event) => { const file = event.target.files?.[0]; if (file) onUploadReference(file); event.target.value = ''; }}
              />
              <button type="button" className="add-local-reference" disabled={!auth.isAuthorized || uploadingReference} onClick={() => fileInputRef.current?.click()}>
                <Plus size={15} />
                {uploadingReference ? 'Uploading reference…' : canUploadImage ? 'Add from device' : 'Add audio (WAV/MP3)'}
              </button>
            </>
          )}
        </section>
        <div className="rule" />
        {ratioOptions.length > 0 && (
          ratioOmitted ? (
            <section className="field">
              <div className="label-row"><label>Aspect ratio</label><small>Follows source</small></div>
              <div className="readonly-select">Matches source video</div>
            </section>
          ) : (
            <section className="field">
              <div className="label-row">
                <label>Aspect ratio</label>
                {ratioFollowsFirstFrame && <small>Follows first frame</small>}
                {!ratioFollowsFirstFrame && sourceVideoMismatchRatio && (
                  <button type="button" className="match-ratio-btn" onClick={() => onControls({ ratio: sourceVideoMismatchRatio })}>
                    Match source ({sourceVideoMismatchRatio})
                  </button>
                )}
              </div>
              <div className="chips">
                {ratioOptions.map((ratio) => {
                  const selected = ratioFollowsFirstFrame ? ratio === 'adaptive' : controls.ratio === ratio;
                  return <button key={ratio} className={selected ? 'selected' : ''} disabled={ratioFollowsFirstFrame && ratio !== 'adaptive'} onClick={() => onControls({ ratio })}>{ratio}</button>;
                })}
              </div>
            </section>
          )
        )}
        {resolutionOptions.length > 0 && (
          <div className="split">
            <section className="field">
              <label>Resolution</label>
              {resOmitted ? <div className="readonly-select">Matches source</div> : <SelectOrText value={controls.res} options={resolutionOptions} onChange={(res) => onControls({ res })} />}
            </section>
            {isVideo && fpsOptions.length > 0 && (
              <section className="field">
                <label>Frame rate</label>
                <SelectOrText value={controls.fps} options={fpsOptions} labelFor={(fps) => `${fps} fps`} onChange={(fps) => onControls({ fps: Number(fps) })} />
              </section>
            )}
          </div>
        )}
        {qualityParam?.enum && qualityParam.enum.length > 0 && (
          <section className="field">
            <div className="label-row"><label>Quality</label></div>
            <div className="segment">
              {qualityParam.enum.map((option) => {
                const value = String(option);
                const selected = activeQuality === value;
                const label = value === 'low' ? 'Fast' : value === 'high' ? 'Quality' : value.charAt(0).toUpperCase() + value.slice(1);
                return (
                  <button
                    key={value}
                    type="button"
                    className={selected ? 'selected' : ''}
                    onClick={() => onControls({ params: { quality: option } })}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </section>
        )}
        {isVideo && (durationOmitted || durationLockedAuto) && (
          <section className="field">
            <div className="label-row"><label>Duration</label><small>{durationLockedAuto ? 'Auto' : 'Matches source'}</small></div>
            <div className="readonly-select">{durationLockedAuto ? 'Auto (required for edit)' : 'Preserves source clip length'}</div>
          </section>
        )}
        {isVideo && duration && <DurationControl duration={duration} value={controls.length} onChange={(length) => onControls({ length })} />}
        {isVideo && canCamera && <Toggle label="Camera motion" enabled checked={controls.camera} onToggle={() => onControls({ camera: !controls.camera })} />}
        {isVideo && canAudio && (
          <Toggle
            label="Audio"
            enabled={canToggleAudio}
            checked={controls.audio}
            title={canToggleAudio ? undefined : 'Audio is always generated by this model'}
            onToggle={() => onControls({ audio: !controls.audio })}
          />
        )}
        {!isVideo && canGuidance && <section className="field"><div className="label-row"><label>Guidance</label><small className="accent">{controls.guidance}</small></div><input type="range" min={1} max={15} step={0.5} value={controls.guidance} onChange={(event) => onControls({ guidance: Number(event.target.value) })} /></section>}
        {canSeed && <section className="field seed-row"><label>Seed</label><div className="seed-box"><div className={`seed-input-wrap ${controls.seed !== '' ? 'has-seed' : ''}`}><input type="text" inputMode="numeric" pattern="[0-9]*" placeholder="random" value={controls.seed} onChange={(event) => { const value = event.target.value.replace(/\D/g, ''); onControls({ seed: value === '' ? '' : Number(value) }); }} />{controls.seed !== '' && <button className="seed-clear" onClick={() => onControls({ seed: '' })} aria-label="Clear seed"><X size={13} strokeWidth={2.4} /></button>}</div><button className="seed-randomize" onClick={() => onControls({ seed: Math.floor(Math.random() * 900000) })} aria-label="Randomize seed">↻</button></div></section>}
        {advanced.length > 0 && <details className="field advanced-section"><summary>Advanced</summary><div className="advanced-grid">{advanced.map((param) => <AdvancedParamField key={param.name} param={param} value={controls.params[param.name]} onChange={(value) => onControls({ params: { [param.name]: value } })} />)}</div></details>}
        {apiStatus && <div className="api-status" role="alert">{apiStatus}</div>}
      </div>
      <div className="generate-wrap"><button className="generate" onClick={onGenerate} disabled={!canGenerate || generating || !controls.prompt.trim()}>✦ {generating ? 'Queueing…' : `Generate ${isVideo ? 'video' : 'image'}`}</button></div>
    </aside>
  );
}

function UploadedReferenceThumb({ reference, isAuthorized, onAuthFailure, tagBadge, onRemove }: { reference: UploadedReference; isAuthorized: boolean; onAuthFailure: (error: unknown) => boolean; tagBadge?: string; onRemove: (id: string) => void }) {
  const isAudio = isAudioAsset(reference.media);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (isAudio || !isAuthorized) {
      setUrl(undefined);
      return;
    }
    let cancelled = false;
    let objectUrl: string | undefined;
    void api.thumbnail({ key: reference.media.key, contentType: reference.media.contentType }).then((blob) => {
      if (cancelled) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch((error) => {
      if (!cancelled) onAuthFailure(error);
    });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [isAudio, isAuthorized, onAuthFailure, reference.media.key, reference.media.contentType]);
  return (
    <div className="ref-item">
      <div className={isAudio ? 'ref-thumb ref-audio-tile' : 'ref-thumb'}>
        {!isAudio && url && <img className="media-img" src={url} alt={reference.name} />}
        {isAudio && (
          <div className="ref-audio-content" aria-hidden="true">
            <Volume2 size={20} strokeWidth={2} />
            {reference.media.durationSeconds !== undefined && (
              <span>{fmtDur(Math.max(1, Math.round(reference.media.durationSeconds)))}</span>
            )}
          </div>
        )}
        {tagBadge && <span className="ref-tag-badge">{tagBadge}</span>}
        <button onClick={() => onRemove(reference.id)} aria-label={`Remove ${reference.name}`}><X size={12} strokeWidth={2.5} /></button>
      </div>
      <small className="ref-intent-label" title={reference.name}>{reference.name}</small>
    </div>
  );
}

export function ReferenceThumb({ currentModel, generation, selectedIntent, tagBadge, mediaUrl, onResolveMediaUrl, onReferenceIntent, onRemoveRef }: {
  currentModel: ModelCatalogEntry | null;
  generation: Generation;
  selectedIntent: VideoReferenceIntent | null;
  tagBadge?: string;
  mediaUrl?: string;
  onResolveMediaUrl: ResolveMediaUrl;
  onReferenceIntent: (id: string, intent: VideoReferenceIntent) => void;
  onRemoveRef: (id: string) => void;
}) {
  const role = previewAssetRole(generation);
  const thumbnailMedia = useRecoveringMediaUrl(generation, mediaUrl, 'thumbnail', role, onResolveMediaUrl);
  const options = referenceIntentOptions(currentModel, generation);
  useEffect(() => {
    if (generation.media && !mediaUrl) void onResolveMediaUrl(generation, 'thumbnail', role);
  }, [generation.id, generation.media?.key, mediaUrl, onResolveMediaUrl, role]);
  return (
    <div className="ref-item">
      <div className="ref-thumb" style={palStyle(generation.pal)}>
        {thumbnailMedia.visibleUrl && <img className="media-img" src={thumbnailMedia.visibleUrl} alt="Reference" onError={thumbnailMedia.onError} />}
        {generation.type === 'video' && <i className="play mini" aria-hidden="true" />}
        {tagBadge && <span className="ref-tag-badge">{tagBadge}</span>}
        <button onClick={() => onRemoveRef(generation.id)} aria-label="Remove reference"><X size={12} strokeWidth={2.5} /></button>
      </div>
      {options.length > 1 ? (
        <select className="ref-intent" value={selectedIntent ?? options[0]} onChange={(event) => onReferenceIntent(generation.id, event.target.value as VideoReferenceIntent)}>
          {options.map((intent) => <option key={intent} value={intent}>{referenceIntentLabel(intent)}</option>)}
        </select>
      ) : (
        <small className="ref-intent-label">{selectedIntent ? referenceIntentLabel(selectedIntent) : 'Unsupported'}</small>
      )}
    </div>
  );
}

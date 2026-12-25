import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppState, Generation, GenerationReferenceSelection, GenerationUsage, ModelCatalog, ModelProvider, OutputMode, ReferenceMedia } from '../types';
import { api, type GenerateStatusResponse } from '../lib/api';
import { PALS } from '../lib/data';
import { isAudioAsset, isImageAsset, isVideoAsset, MAX_TOTAL_AUDIO_REFERENCE_BYTES, postGenerationStageProgressLabel, storedMediaAssetPayload } from '../lib/generationMedia';
import { activeTaskForControls, activeTaskRule, modeLabel, modelById, resolveExtensionOptions, supportsAudioReference, supportsLocalReferenceUpload } from '../lib/modelCatalog';
import { notifyGenerationComplete, requestGenerationNotificationPermission } from '../lib/notifications';
import {
  hasBillableUsage,
  isRecentForCostVerification,
  isValidCost,
  needsOpenRouterCostLookup,
  openRouterCostLookupIdForGeneration,
  recordUsage,
  resolveGenerationProviderTask
} from '../lib/usageMeter';
import { defaultReferenceIntent, referenceIntentOptions, resolveReferenceIntent, validateVideoReferenceCombination } from '../lib/referenceIntents';
import { ClientHttpError } from '../lib/retry';
import { nextSequence, queuedGenerationFromControls, type StudioAction } from '../state/studioReducer';
import { scopedUploadedReferences, type GenerationEntry } from '../state/studioSelectors';
import type { UiAction } from '../state/uiReducer';

const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 5_000;
const COST_RECHECK_DELAY_MS = 5_000;

function mergeClientUsage(incoming: GenerationUsage, existing: GenerationUsage | undefined): GenerationUsage {
  if (!existing) return incoming;
  const inputTokens = incoming.inputTokens || existing.inputTokens;
  const outputTokens = incoming.outputTokens || existing.outputTokens;
  const totalTokens = incoming.totalTokens || existing.totalTokens || (inputTokens + outputTokens);
  const isByok = Boolean(incoming.isByok || existing.isByok);
  const incomingCost = isValidCost(incoming.costUsd) ? incoming.costUsd : undefined;
  const existingCost = isValidCost(existing.costUsd) ? existing.costUsd : undefined;
  const costUsd = incomingCost === 0 && !isByok && existingCost !== undefined && existingCost > 0
    ? existingCost
    : (incomingCost ?? existingCost);
  const incomingUpstream = isValidCost(incoming.upstreamCostUsd) ? incoming.upstreamCostUsd : undefined;
  const existingUpstream = isValidCost(existing.upstreamCostUsd) ? existing.upstreamCostUsd : undefined;
  const upstreamCostUsd = incomingUpstream === 0 && existingUpstream !== undefined && existingUpstream > 0
    ? existingUpstream
    : (incomingUpstream ?? existingUpstream);
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(isByok ? { isByok: true } : {}),
    ...(upstreamCostUsd !== undefined ? { upstreamCostUsd } : {})
  };
}

function persistUsageRecord(input: {
  jobId: string;
  modelId: string;
  mode: OutputMode;
  provider?: ModelProvider;
  usage?: GenerationUsage;
  createdAt: string;
}): void {
  void recordUsage({
    jobId: input.jobId,
    modelId: input.modelId,
    mode: input.mode,
    provider: input.provider,
    inputTokens: input.usage?.inputTokens ?? 0,
    outputTokens: input.usage?.outputTokens ?? 0,
    totalTokens: input.usage?.totalTokens ?? 0,
    costUsd: input.usage?.costUsd,
    createdAt: input.createdAt
  }).catch(() => undefined);
}

function failureLabel(mode: 'image' | 'video' | undefined): string {
  return `Failed to generate ${mode ?? 'image'}`;
}

export function reconnectBackoffMs(attempt: number): number {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.max(0, Math.min(attempt, 3))));
}

export function useGenerationJobs({
  state,
  modelCatalog,
  genIndex,
  hydrated,
  isAuthorized,
  onAuthFailure,
  onJobTerminated,
  dispatchStudio,
  dispatchUi
}: {
  state: AppState;
  modelCatalog: ModelCatalog | null;
  genIndex: Map<string, GenerationEntry>;
  hydrated: boolean;
  isAuthorized: boolean;
  onAuthFailure: (error: unknown) => boolean;
  onJobTerminated?: () => void;
  dispatchStudio: React.Dispatch<StudioAction>;
  dispatchUi: React.Dispatch<UiAction>;
}) {
  const genIndexRef = useRef(genIndex);
  genIndexRef.current = genIndex;
  const modelCatalogRef = useRef(modelCatalog);
  modelCatalogRef.current = modelCatalog;
  const isAuthorizedRef = useRef(isAuthorized);
  isAuthorizedRef.current = isAuthorized;
  const onJobTerminatedRef = useRef(onJobTerminated);
  onJobTerminatedRef.current = onJobTerminated;

  const [costBackfillTick, setCostBackfillTick] = useState(0);
  const resumedJobs = useRef(new Set<string>());
  const seenInIndex = useRef(new Set<string>());
  const retryingGenerationIds = useRef(new Set<string>());
  const attemptedCostLookups = useRef(new Set<string>());
  const costLookupAttempts = useRef(new Map<string, number>());
  const costRecheckTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const terminatedAtByGeneration = useRef(new Map<string, number>());
  const syncedCostByGeneration = useRef(new Map<string, number>());
  const costBackfillRunning = useRef(false);
  const costBackfillDisabled = useRef(false);
  const costBackfillRetryAfter = useRef(0);
  const statusStreams = useRef(new Map<string, EventSource>());
  const reconnectTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const reconnectAttempts = useRef(new Map<string, number>());
  const notifiedJobs = useRef(new Set<string>());
  const terminatedQuotaRefreshed = useRef(new Set<string>());
  const jobNotificationMeta = useRef(new Map<string, { generationId: string; mode: 'image' | 'video'; modelId: string; prompt: string }>());
  const notificationPermissionRequest = useRef<ReturnType<typeof requestGenerationNotificationPermission> | null>(null);
  const lastSequence = useRef(0);
  const unmountedRef = useRef(false);

  const cleanupJobWatch = useCallback((jobId: string) => {
    const source = statusStreams.current.get(jobId);
    if (source) {
      source.close();
      statusStreams.current.delete(jobId);
    }
    const timer = reconnectTimers.current.get(jobId);
    if (timer !== undefined) {
      clearTimeout(timer);
      reconnectTimers.current.delete(jobId);
    }
    reconnectAttempts.current.delete(jobId);
  }, []);

  const applyStatus = useCallback((jobId: string, generationId: string, status: GenerateStatusResponse) => {
    const existing = genIndexRef.current.get(generationId)?.generation;
    const isTerminal = status.status === 'complete' || status.status === 'failed' || status.status === 'cancelled';
    const preserveRecovery = status.status === 'queued'
      || status.status === 'running'
      || status.status === 'uploading'
      || (status.status === 'failed' && Boolean(status.retryable));
    const incomingProviderTask = status.providerTask ?? status.result?.media?.providerTask ?? status.recovery?.providerTask;
    const resolvedProviderTask = incomingProviderTask ?? (existing ? resolveGenerationProviderTask(existing) : undefined);
    const incomingUsage = status.usage ?? status.result?.usage;
    const mergedUsage = incomingUsage ? mergeClientUsage(incomingUsage, existing?.usage) : existing?.usage;
    if (isTerminal) {
      terminatedAtByGeneration.current.set(generationId, Date.now());
      attemptedCostLookups.current.delete(generationId);
      costLookupAttempts.current.delete(generationId);
    }
    const patch: Partial<Generation> = {
      status: status.status,
      progress: status.progress,
      error: status.error,
      retryable: status.status === 'failed' ? Boolean(status.retryable) : undefined,
      failedStage: status.status === 'failed' ? status.failedStage : undefined,
      recovery: preserveRecovery ? (status.recovery ?? existing?.recovery) : undefined
    };
    if (resolvedProviderTask) patch.providerTask = resolvedProviderTask;
    if (status.result?.media) patch.media = status.result.media;
    if (incomingUsage && mergedUsage) patch.usage = mergedUsage;
    dispatchStudio({ type: 'patch-generation', generationId, patch });

    const meta = jobNotificationMeta.current.get(jobId);
    const modelId = meta?.modelId ?? existing?.modelId;
    const mode = meta?.mode ?? existing?.type;
    const provider = resolvedProviderTask?.provider
      ?? (modelId ? modelById(modelCatalogRef.current, modelId)?.provider : undefined);

    if (status.status === 'failed') {
      dispatchUi({ type: 'api-status', apiStatus: status.error || status.progress?.label || failureLabel(mode) });
    }

    if ((status.status === 'failed' || status.status === 'cancelled') && modelId && mode && hasBillableUsage(mergedUsage)) {
      if (isValidCost(mergedUsage?.costUsd)) syncedCostByGeneration.current.set(generationId, mergedUsage.costUsd);
      persistUsageRecord({
        jobId,
        modelId,
        mode,
        provider,
        usage: mergedUsage,
        createdAt: existing?.createdAt ?? new Date().toISOString()
      });
    }

    if ((status.status === 'failed' || status.status === 'cancelled') && !terminatedQuotaRefreshed.current.has(jobId)) {
      terminatedQuotaRefreshed.current.add(jobId);
      onJobTerminatedRef.current?.();
    }

    if (status.status === 'complete' && !notifiedJobs.current.has(jobId)) {
      notifiedJobs.current.add(jobId);
      if (modelId && mode) {
        if (isValidCost(mergedUsage?.costUsd)) syncedCostByGeneration.current.set(generationId, mergedUsage.costUsd);
        persistUsageRecord({ jobId, modelId, mode, provider, usage: mergedUsage, createdAt: existing?.createdAt ?? new Date().toISOString() });
      }
      void notifyGenerationComplete({
        jobId,
        mode: meta?.mode ?? (status.result?.media.kind === 'video' ? 'video' : status.result?.media.kind === 'image' ? 'image' : undefined),
        prompt: meta?.prompt
      }, notificationPermissionRequest.current).catch(() => undefined);
    }
    return isTerminal;
  }, [dispatchStudio, dispatchUi]);

  const markInterruptedFailure = useCallback((jobId: string, generationId: string, message: string) => {
    cleanupJobWatch(jobId);
    resumedJobs.current.add(jobId);
    jobNotificationMeta.current.delete(jobId);
    terminatedAtByGeneration.current.set(generationId, Date.now());
    attemptedCostLookups.current.delete(generationId);
    costLookupAttempts.current.delete(generationId);
    const existing = genIndexRef.current.get(generationId)?.generation;
    const preservedProviderTask = existing ? resolveGenerationProviderTask(existing) : undefined;
    dispatchStudio({
      type: 'patch-generation',
      generationId,
      patch: {
        status: 'failed',
        error: message,
        retryable: false,
        failedStage: undefined,
        recovery: undefined,
        ...(preservedProviderTask ? { providerTask: preservedProviderTask } : {})
      }
    });
    dispatchUi({ type: 'api-status', apiStatus: message });
    if (!terminatedQuotaRefreshed.current.has(jobId)) {
      terminatedQuotaRefreshed.current.add(jobId);
      onJobTerminatedRef.current?.();
    }
  }, [cleanupJobWatch, dispatchStudio, dispatchUi]);

  const subscribeJob = useCallback((jobId: string, generationId: string) => {
    if (unmountedRef.current || !isAuthorizedRef.current || statusStreams.current.has(jobId)) return;

    const existingTimer = reconnectTimers.current.get(jobId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      reconnectTimers.current.delete(jobId);
    }

    const scheduleReconnect = () => {
      if (unmountedRef.current || !isAuthorizedRef.current || reconnectTimers.current.has(jobId) || statusStreams.current.has(jobId)) return;
      if (seenInIndex.current.has(jobId) && !genIndexRef.current.has(generationId)) {
        cleanupJobWatch(jobId);
        jobNotificationMeta.current.delete(jobId);
        return;
      }
      const attempt = reconnectAttempts.current.get(jobId) ?? 0;
      reconnectAttempts.current.set(jobId, attempt + 1);
      const delay = reconnectBackoffMs(attempt);
      const timer = setTimeout(() => {
        reconnectTimers.current.delete(jobId);
        void pollAndReconnect();
      }, delay);
      reconnectTimers.current.set(jobId, timer);
    };

    const pollAndReconnect = async () => {
      if (unmountedRef.current || !isAuthorizedRef.current) return;
      if (seenInIndex.current.has(jobId) && !genIndexRef.current.has(generationId)) {
        cleanupJobWatch(jobId);
        jobNotificationMeta.current.delete(jobId);
        return;
      }
      try {
        const status = await api.status(jobId);
        if (unmountedRef.current || !isAuthorizedRef.current) return;
        reconnectAttempts.current.delete(jobId);
        const terminal = applyStatus(jobId, generationId, status);
        if (terminal) {
          cleanupJobWatch(jobId);
          resumedJobs.current.add(jobId);
          jobNotificationMeta.current.delete(jobId);
          return;
        }
        if (typeof EventSource !== 'undefined') openEventSource();
        else scheduleReconnect();
      } catch (error) {
        if (unmountedRef.current || !isAuthorizedRef.current) return;
        if (onAuthFailure(error)) {
          cleanupJobWatch(jobId);
          resumedJobs.current.delete(jobId);
          return;
        }
        if (error instanceof ClientHttpError && error.status === 404) {
          const recovery = genIndexRef.current.get(generationId)?.generation.recovery;
          if (recovery?.providerTask) {
            try {
              await api.resume(jobId, recovery);
              if (unmountedRef.current || !isAuthorizedRef.current) return;
              reconnectAttempts.current.delete(jobId);
              if (typeof EventSource !== 'undefined') openEventSource();
              else scheduleReconnect();
              return;
            } catch (resumeError) {
              if (unmountedRef.current || !isAuthorizedRef.current) return;
              if (onAuthFailure(resumeError)) {
                cleanupJobWatch(jobId);
                resumedJobs.current.delete(jobId);
                return;
              }
              if (resumeError instanceof ClientHttpError && (resumeError.status === 400 || resumeError.status === 404 || resumeError.status === 410)) {
                markInterruptedFailure(jobId, generationId, 'Generation was interrupted by a server restart.');
                return;
              }
              scheduleReconnect();
              return;
            }
          }
          markInterruptedFailure(jobId, generationId, 'Generation was interrupted by a server restart.');
          return;
        }
        // Server is still restarting or transiently unreachable — keep retrying until it returns.
        scheduleReconnect();
      }
    };

    const openEventSource = () => {
      if (unmountedRef.current || !isAuthorizedRef.current || statusStreams.current.has(jobId)) return;
      const source = new EventSource(api.eventsUrl(jobId));
      statusStreams.current.set(jobId, source);
      source.addEventListener('status', (event) => {
        try {
          const payload = JSON.parse(event.data) as GenerateStatusResponse | { ok?: false; error?: string; details?: string };
          if (payload.ok === false) {
            source.close();
            statusStreams.current.delete(jobId);
            // Server does not recognize this job (e.g. restarted without disk state):
            // attempt recovery via /resume before failing.
            void pollAndReconnect();
            return;
          }
          reconnectAttempts.current.delete(jobId);
          const terminal = applyStatus(jobId, generationId, payload as GenerateStatusResponse);
          if (terminal) {
            cleanupJobWatch(jobId);
            resumedJobs.current.add(jobId);
            jobNotificationMeta.current.delete(jobId);
          }
        } catch {
          source.close();
          statusStreams.current.delete(jobId);
          scheduleReconnect();
        }
      });
      source.onerror = () => {
        // Close immediately and drive reconnection with backoff + /status polling,
        // because browsers permanently close EventSource on HTTP 500/502 (e.g. during server restart).
        source.close();
        if (statusStreams.current.get(jobId) === source) statusStreams.current.delete(jobId);
        scheduleReconnect();
      };
    };

    if (typeof EventSource === 'undefined') {
      void pollAndReconnect();
      return;
    }

    openEventSource();
  }, [applyStatus, cleanupJobWatch, markInterruptedFailure, onAuthFailure]);

  useEffect(() => {
    if (!hydrated) return;
    if (!isAuthorized) {
      for (const watchedJobId of [...statusStreams.current.keys(), ...reconnectTimers.current.keys()]) {
        cleanupJobWatch(watchedJobId);
      }
      resumedJobs.current.clear();
      return;
    }
    const activeJobIds = new Set<string>();
    for (const { generation } of genIndex.values()) {
      if (generation.jobId && (generation.status === 'queued' || generation.status === 'running' || generation.status === 'uploading')) {
        activeJobIds.add(generation.jobId);
        seenInIndex.current.add(generation.jobId);
        if (!resumedJobs.current.has(generation.jobId)) {
          resumedJobs.current.add(generation.jobId);
          jobNotificationMeta.current.set(generation.jobId, { generationId: generation.id, mode: generation.type, modelId: generation.modelId, prompt: generation.prompt });
          subscribeJob(generation.jobId, generation.id);
        }
      }
    }
    // Clean up watches for generations that were deleted while in progress.
    for (const watchedJobId of [...statusStreams.current.keys(), ...reconnectTimers.current.keys()]) {
      if (seenInIndex.current.has(watchedJobId) && !activeJobIds.has(watchedJobId)) {
        cleanupJobWatch(watchedJobId);
        jobNotificationMeta.current.delete(watchedJobId);
      }
    }
  }, [hydrated, isAuthorized, genIndex, subscribeJob, cleanupJobWatch]);

  useEffect(() => {
    if (!hydrated) return;

    for (const { generation } of genIndex.values()) {
      const providerTask = resolveGenerationProviderTask(generation);
      if (providerTask?.provider !== 'openrouter') continue;
      const costUsd = generation.usage?.costUsd;
      const isUnsuccessful = generation.status === 'failed' || generation.status === 'cancelled';
      if (
        isValidCost(costUsd)
        && (!isUnsuccessful || hasBillableUsage(generation.usage))
        && syncedCostByGeneration.current.get(generation.id) !== costUsd
      ) {
        syncedCostByGeneration.current.set(generation.id, costUsd);
        persistUsageRecord({
          jobId: generation.jobId ?? generation.id,
          modelId: generation.modelId,
          mode: generation.type,
          provider: 'openrouter',
          usage: generation.usage,
          createdAt: generation.createdAt
        });
      }
    }

    if (!isAuthorized) {
      attemptedCostLookups.current.clear();
      costLookupAttempts.current.clear();
      for (const timer of costRecheckTimers.current.values()) clearTimeout(timer);
      costRecheckTimers.current.clear();
      costBackfillDisabled.current = false;
      costBackfillRetryAfter.current = 0;
      return;
    }

    if (costBackfillRunning.current || costBackfillDisabled.current || Date.now() < costBackfillRetryAfter.current) return;

    const findNextPending = (): { generation: Generation; lookupId: string } | null => {
      for (const { generation } of genIndexRef.current.values()) {
        if (attemptedCostLookups.current.has(generation.id)) continue;
        const lookupId = openRouterCostLookupIdForGeneration(generation, {
          terminatedAtMs: terminatedAtByGeneration.current.get(generation.id)
        });
        if (lookupId) return { generation, lookupId };
      }
      return null;
    };

    if (!findNextPending()) return;
    costBackfillRunning.current = true;

    void (async () => {
      try {
        while (!unmountedRef.current && isAuthorizedRef.current && !costBackfillDisabled.current) {
          const next = findNextPending();
          if (!next) break;
          const attempt = (costLookupAttempts.current.get(next.generation.id) ?? 0) + 1;
          costLookupAttempts.current.set(next.generation.id, attempt);
          try {
            const response = await api.openRouterGenerationUsage(next.lookupId);
            if (unmountedRef.current || !isAuthorizedRef.current) return;
            attemptedCostLookups.current.add(next.generation.id);
            const current = genIndexRef.current.get(next.generation.id)?.generation;
            let mergedUsage = current?.usage;
            if (response.found && response.usage && current) {
              mergedUsage = mergeClientUsage(response.usage, current.usage);
              dispatchStudio({ type: 'patch-generation', generationId: current.id, patch: { usage: mergedUsage } });
            }
            const isRecent = isRecentForCostVerification(next.generation.createdAt, {
              terminatedAtMs: terminatedAtByGeneration.current.get(next.generation.id)
            });
            const status = current?.status ?? next.generation.status;
            const isUnsuccessful = status === 'failed' || status === 'cancelled';
            if (
              attempt < 2
              && isRecent
              && needsOpenRouterCostLookup(mergedUsage, { verifyZeroCost: isUnsuccessful })
              && !costRecheckTimers.current.has(next.generation.id)
            ) {
              const generationId = next.generation.id;
              const timer = setTimeout(() => {
                costRecheckTimers.current.delete(generationId);
                if (unmountedRef.current || !isAuthorizedRef.current) return;
                attemptedCostLookups.current.delete(generationId);
                setCostBackfillTick((value) => value + 1);
              }, COST_RECHECK_DELAY_MS);
              costRecheckTimers.current.set(generationId, timer);
            }
          } catch (error) {
            if (unmountedRef.current || !isAuthorizedRef.current) return;
            if (onAuthFailure(error)) return;
            if (error instanceof ClientHttpError && error.code === 'provider_config_error') {
              costBackfillDisabled.current = true;
              return;
            }
            if (!(error instanceof ClientHttpError) || error.status >= 500) {
              costBackfillRetryAfter.current = Date.now() + 60_000;
              return;
            }
            attemptedCostLookups.current.add(next.generation.id);
          }
        }
      } finally {
        costBackfillRunning.current = false;
      }
    })();
  }, [hydrated, isAuthorized, genIndex, costBackfillTick, dispatchStudio, onAuthFailure]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      for (const source of statusStreams.current.values()) source.close();
      statusStreams.current.clear();
      for (const timer of reconnectTimers.current.values()) clearTimeout(timer);
      reconnectTimers.current.clear();
      for (const timer of costRecheckTimers.current.values()) clearTimeout(timer);
      costRecheckTimers.current.clear();
      reconnectAttempts.current.clear();
      jobNotificationMeta.current.clear();
    };
  }, []);

  const generate = useCallback(async (): Promise<boolean> => {
    if (!isAuthorized) return false;
    const snapshot = state;
    dispatchUi({ type: 'api-status', apiStatus: '' });
    try {
      const model = modelById(modelCatalog, snapshot.ctl.modelId);
      if (!snapshot.activeProjectId || !snapshot.activeSceneId || !model) return false;
      if (!notificationPermissionRequest.current) notificationPermissionRequest.current = requestGenerationNotificationPermission();
      const references: ReferenceMedia[] = [];
      const referenceSelections: GenerationReferenceSelection[] = [];
      const staleReferenceIds: string[] = [];
      for (const id of snapshot.refIds) {
        const generation = genIndex.get(id)?.generation;
        if (!generation) {
          staleReferenceIds.push(id);
          continue;
        }
        if (!generation.media) {
          dispatchUi({ type: 'api-status', apiStatus: 'Selected references must be completed object-storage media.' });
          return false;
        }
        const storedIntent = snapshot.referenceSelections?.find((selection) => selection.generationId === id)?.intent;
        const selectedIntent = resolveReferenceIntent(model, generation, storedIntent);
        const options = referenceIntentOptions(model, generation);
        if (snapshot.ctl.mode === 'image') {
          if (!isImageAsset(generation.media)) {
            dispatchUi({ type: 'api-status', apiStatus: 'Image generation references must be completed object-storage images.' });
            return false;
          }
          references.push({ id: generation.id, intent: 'image_reference', media: storedMediaAssetPayload(generation.media) });
          referenceSelections.push({ generationId: generation.id, intent: 'image_reference' });
        } else {
          if (!selectedIntent || !options.includes(selectedIntent)) {
            dispatchUi({ type: 'api-status', apiStatus: `${generation.prompt || generation.id} is not compatible with ${model.displayName} references.` });
            return false;
          }
          references.push({
            id: generation.id,
            intent: selectedIntent,
            media: storedMediaAssetPayload(generation.media),
            thumbnail: generation.media.thumbnail ? storedMediaAssetPayload(generation.media.thumbnail) : undefined,
            providerTask: generation.media.providerTask
          });
          referenceSelections.push({ generationId: generation.id, intent: selectedIntent });
        }
      }
      const scopedUploads = scopedUploadedReferences(snapshot.uploadedReferences, snapshot.activeProjectId, snapshot.activeSceneId);
      if (supportsLocalReferenceUpload(model) && snapshot.ctl.mode === 'image') {
        for (const reference of scopedUploads) {
          if (!isImageAsset(reference.media)) continue;
          references.push({ id: reference.id, intent: 'image_reference', media: storedMediaAssetPayload(reference.media) });
        }
      }
      let uploadedAudioBytes = 0;
      if (supportsAudioReference(model) && snapshot.ctl.mode === 'video') {
        for (const reference of scopedUploads) {
          if (!isAudioAsset(reference.media)) continue;
          uploadedAudioBytes += reference.media.size ?? 0;
          references.push({ id: reference.id, intent: 'audio_reference', media: storedMediaAssetPayload(reference.media) });
        }
      }
      const resolvedExtension = resolveExtensionOptions(model, snapshot.ctl);
      if (snapshot.ctl.mode === 'video') {
        const activeTask = activeTaskForControls(model, snapshot.ctl);
        const taskRule = activeTaskRule(model, snapshot.ctl);
        const combinationError = validateVideoReferenceCombination(
          references.map((reference) => reference.intent).filter((intent): intent is NonNullable<typeof intent> => Boolean(intent)),
          {
            task: activeTask,
            omniReferenceTaskType: snapshot.ctl.params.omni_reference_task_type,
            onlySourceVideoReferences: taskRule?.onlySourceVideoReferences,
            maxReferenceImages: model.capabilities.maxReferenceImages,
            maxReferenceVideos: model.capabilities.maxReferenceVideos,
            maxReferenceAudios: model.capabilities.maxReferenceAudios,
            maxTotalReferences: model.capabilities.maxTotalReferences,
            audioReferenceRequiresVisual: model.capabilities.audioReferenceRequiresVisual,
            includeSourceAudio: Boolean(resolvedExtension?.includeSourceAudio),
            modelName: model.displayName
          }
        );
        if (combinationError) {
          dispatchUi({ type: 'api-status', apiStatus: combinationError });
          return false;
        }
        if (
          model.provider === 'openrouter'
          && model.family === 'veo'
          && references.some((reference) => reference.intent === 'image_reference')
          && snapshot.ctl.length !== 8
        ) {
          dispatchUi({ type: 'api-status', apiStatus: `${model.displayName} requires 8s duration when using Image references.` });
          return false;
        }
        const sourceVideo = references.find((reference) => reference.intent === 'source_video');
        const srcDuration = sourceVideo?.media.durationSeconds;
        if (srcDuration !== undefined && Number.isFinite(srcDuration)) {
          if (activeTask === 'edit' && taskRule?.maxSourceVideoSeconds !== undefined && srcDuration > taskRule.maxSourceVideoSeconds + 0.02) {
            dispatchUi({ type: 'api-status', apiStatus: `${model.displayName} edit accepts source videos up to ${taskRule.maxSourceVideoSeconds}s.` });
            return false;
          }
          if (activeTask === 'extend') {
            const extSpec = model.capabilities.extensionInput;
            if (extSpec?.minSeconds !== undefined && srcDuration < extSpec.minSeconds - 0.02) {
              dispatchUi({ type: 'api-status', apiStatus: `${model.displayName} extend requires a source video of at least ${extSpec.minSeconds}s.` });
              return false;
            }
            if (resolvedExtension?.sourceMode === 'full_video') {
              if (extSpec?.maxSeconds !== undefined && srcDuration > extSpec.maxSeconds + 0.02) {
                dispatchUi({ type: 'api-status', apiStatus: `${model.displayName} extend accepts source videos up to ${extSpec.maxSeconds}s.` });
                return false;
              }
              if (model.id === 'google/gemini-omni-1.2-flash' && srcDuration + snapshot.ctl.length > 30 + 0.02) {
                dispatchUi({ type: 'api-status', apiStatus: `${model.displayName} extend caps combined source + continuation length at 30s.` });
                return false;
              }
            }
          }
        }
        if (uploadedAudioBytes > MAX_TOTAL_AUDIO_REFERENCE_BYTES) {
          dispatchUi({ type: 'api-status', apiStatus: 'Total audio reference size exceeds the 128 MiB limit.' });
          return false;
        }
        if (resolvedExtension && model.family === 'muse' && /(?<![A-Za-z0-9_])@Video\d+\b/i.test(snapshot.ctl.prompt)) {
          dispatchUi({ type: 'api-status', apiStatus: 'Muse Video 2 extend mode does not accept @Video1 tags. Refer to "the previous video" instead.' });
          return false;
        }
      }
      if (staleReferenceIds.length) dispatchStudio({ type: 'prune-references' });
      const { extension: _ctlExtension, ...baseCtl } = snapshot.ctl;
      const response = await api.generate({
        ...baseCtl,
        ...(resolvedExtension ? { extension: resolvedExtension } : {}),
        references,
        referenceSelections,
        projectId: snapshot.activeProjectId,
        sceneId: snapshot.activeSceneId
      });
      const seq = Math.max(nextSequence(snapshot), lastSequence.current + 1);
      lastSequence.current = seq;
      const generation = queuedGenerationFromControls(snapshot, response.jobId, seq, Math.floor(Math.random() * PALS.length), new Date().toISOString(), resolvedExtension);
      if (!generation) return false;
      dispatchStudio({ type: 'insert-generation', generation, seq, projectId: snapshot.activeProjectId, sceneId: snapshot.activeSceneId });
      resumedJobs.current.add(response.jobId);
      jobNotificationMeta.current.set(response.jobId, { generationId: generation.id, mode: generation.type, modelId: generation.modelId, prompt: generation.prompt });
      subscribeJob(response.jobId, generation.id);
      return true;
    } catch (error) {
      if (onAuthFailure(error)) return false;
      dispatchUi({ type: 'api-status', apiStatus: `Generation rejected (${error instanceof Error ? error.message : 'unknown error'})` });
      return false;
    }
  }, [dispatchStudio, dispatchUi, genIndex, isAuthorized, modelCatalog, onAuthFailure, state, subscribeJob]);

  const retryGeneration = useCallback(async (generationId: string): Promise<boolean> => {
    if (!isAuthorized || retryingGenerationIds.current.has(generationId)) return false;
    const generation = genIndex.get(generationId)?.generation;
    if (!generation || generation.status !== 'failed' || !generation.retryable || !generation.jobId) return false;

    retryingGenerationIds.current.add(generationId);
    dispatchUi({ type: 'api-status', apiStatus: '' });
    try {
      const response = await api.retry(generation.jobId, generation.recovery);
      const nextJobId = response.jobId || generation.jobId;
      cleanupJobWatch(nextJobId);
      notifiedJobs.current.delete(nextJobId);
      resumedJobs.current.add(nextJobId);
      jobNotificationMeta.current.set(nextJobId, {
        generationId: generation.id,
        mode: generation.type,
        modelId: generation.modelId,
        prompt: generation.prompt
      });
      dispatchStudio({
        type: 'patch-generation',
        generationId: generation.id,
        patch: {
          jobId: nextJobId,
          status: 'uploading',
          progress: { label: postGenerationStageProgressLabel(generation.failedStage, generation.type) },
          error: undefined,
          retryable: undefined,
          failedStage: undefined
        }
      });
      subscribeJob(nextJobId, generation.id);
      return true;
    } catch (error) {
      if (onAuthFailure(error)) return false;
      if (error instanceof ClientHttpError && (error.status === 404 || error.status === 410 || error.status === 400)) {
        dispatchStudio({
          type: 'patch-generation',
          generationId: generation.id,
          patch: { retryable: false, recovery: undefined }
        });
      }
      dispatchUi({ type: 'api-status', apiStatus: `Retry failed (${error instanceof Error ? error.message : 'unknown error'})` });
      return false;
    } finally {
      retryingGenerationIds.current.delete(generationId);
    }
  }, [cleanupJobWatch, dispatchStudio, dispatchUi, genIndex, isAuthorized, onAuthFailure, subscribeJob]);

  const toggleReference = useCallback((generationId: string) => {
    const selected = genIndex.get(generationId)?.generation;
    const adding = !state.refIds.includes(generationId);
    if (adding && !selected?.media) {
      dispatchUi({ type: 'api-status', apiStatus: 'Only completed object-storage media can be used as references.' });
      return;
    }
    const model = modelById(modelCatalog, state.ctl.modelId);
    const intent = selected && model?.modality === 'video' && isVideoAsset(selected.media) && referenceIntentOptions(model, selected).includes('source_video')
      ? 'source_video'
      : selected ? defaultReferenceIntent(model, selected) : null;
    if (adding && !intent) {
      dispatchUi({ type: 'api-status', apiStatus: `This generation is not compatible as a ${modeLabel(state.ctl.mode).toLowerCase()} reference.` });
      return;
    }
    dispatchUi({ type: 'api-status', apiStatus: '' });
    dispatchStudio({ type: 'toggle-reference', generationId, intent: intent! });
  }, [dispatchStudio, dispatchUi, genIndex, modelCatalog, state.ctl.mode, state.ctl.modelId, state.refIds]);

  return { generate, retryGeneration, toggleReference };
}

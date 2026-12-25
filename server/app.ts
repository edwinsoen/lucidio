import express from 'express';
import path from 'node:path';
import sharp from 'sharp';
import {
  apiError,
  type GenerationProviderTask,
  type GenerationUsage,
  type JobRecoveryHint,
  type PostGenerationStage,
  type PresignRequest,
  type RetryJobRequest,
  type StoredMediaAsset,
  type ThumbnailRequest
} from './contracts.js';
import { catalogErrorResponse, loadModelCatalog, type ModelCatalog, type ModelCatalogEntry, type ModelsResponse } from './modelCatalog.js';
import { BytePlusImageAdapter } from './provider/byteplusImageAdapter.js';
import { BytePlusVideoAdapter } from './provider/byteplusVideoAdapter.js';
import { GeminiImageAdapter } from './provider/geminiImageAdapter.js';
import { GeminiVeoAdapter } from './provider/geminiVeoAdapter.js';
import { GeminiOmniFlashAdapter } from './provider/geminiOmniFlashAdapter.js';
import { isOpenRouterGenerationId, OpenRouterVideoAdapter } from './provider/openRouterVideoAdapter.js';
import { ProviderError, sanitizeProviderErrorMessage } from './provider/providerError.js';
import { fetchAllProviderQuotas, type ProviderQuotaFetcher } from './provider/providerQuotas.js';
import { mergeProviderUsage, needsUsageCostLookup } from './provider/usage.js';
import type { ImageGenerationAdapter } from './provider/imageAdapter.js';
import { VideoProviderError, type CompletedVideoTask, type VideoGenerationAdapter, type VideoReferenceInput } from './provider/videoAdapter.js';
import { defaultVideoPreprocessor, InvalidMediaError, WAV_HEADER_BYTES, type VideoPreprocessor } from './provider/videoPreprocessing.js';
import { endpointRefForModel, geminiConfigOrThrow, hasConfiguredModel, loadProviderConfig, openRouterConfigOrThrow, ProviderConfigError, type ProviderConfig } from './providerConfig.js';
import { RequestValidationError, supportedReferenceIntentsForModel, validateGenerateRequest } from './generationValidation.js';
import { JobStore, type ImageJobCheckpoint, type JobRecord, type VideoJobCheckpoint } from './jobs.js';
import {
  assertContentTypeMatchesKey,
  contentTypeForKey,
  createGenerationObjectKey,
  createReferenceObjectKey,
  isAudioContentType,
  isImageContentType,
  isVideoContentType,
  normalizeContentType,
  UPLOADABLE_AUDIO_CONTENT_TYPES,
  UPLOADABLE_IMAGE_CONTENT_TYPES,
  validateObjectKey
} from './mediaKeys.js';
import {
  DEFAULT_MEDIA_RETRY_POLICY,
  DEFAULT_POST_GEN_RETRY_POLICY,
  HttpStatusError,
  isRetryablePostGenError,
  isTransientError,
  isUrlExpiryHttpStatus,
  withRetry,
  type RetryPolicy
} from './retry.js';
import { createAuthHandler, type AuthOptions } from './auth.js';
import { BytePlusTosStorageAdapter } from './storage/byteplusTosStorage.js';
import type { ObjectStorageAdapter } from './storage/storageAdapter.js';

const THUMBNAIL_MAX_EDGE_PX = 320;
const THUMBNAIL_SOURCE_MAX_BYTES = 40 * 1024 * 1024;
const THUMBNAIL_WEBP_QUALITY = 78;
const REFERENCE_MAX_BYTES = 30 * 1024 * 1024;
const REFERENCE_AUDIO_TOTAL_MAX_BYTES = 128 * 1024 * 1024;
const SOURCE_VIDEO_PREPROCESS_MAX_BYTES = 500 * 1024 * 1024;
type GenerationModality = 'image' | 'video';
type ProviderUsageLookup = (generationId: string, signal?: AbortSignal) => Promise<{ found: boolean; usage?: GenerationUsage }>;

export interface AppDependencies {
  catalog?: ModelCatalog;
  config?: ProviderConfig;
  auth?: AuthOptions;
  fetchImpl?: typeof fetch;
  providerQuotaFetchers?: readonly ProviderQuotaFetcher[];
  imageAdapter?: ImageGenerationAdapter;
  videoAdapter?: VideoGenerationAdapter;
  videoPreprocessor?: VideoPreprocessor;
  storageAdapter?: ObjectStorageAdapter;
  jobStore?: JobStore;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  staticDir?: string;
  production?: boolean;
  retryPolicy?: RetryPolicy;
  mediaRetryPolicy?: RetryPolicy;
  autoResume?: boolean;
}

class PostGenerationStageError extends Error {
  constructor(readonly stage: PostGenerationStage, readonly causeError: unknown) {
    super(describeError(causeError), { cause: causeError });
    this.name = 'PostGenerationStageError';
  }
}

function isSupportedEndpoint(model: ModelCatalogEntry): boolean {
  switch (model.provider) {
    case 'gemini':
      if (model.modality === 'image') return model.endpoint === '/v1beta/interactions';
      return model.endpoint === '/v1beta/interactions' || model.endpoint.endsWith(':predictLongRunning');
    case 'openrouter':
      return model.modality === 'video' && model.endpoint === '/api/v1/videos';
    case 'byteplus':
      return (model.modality === 'image' && model.endpoint === '/api/v3/images/generations')
        || (model.modality === 'video' && model.endpoint === '/api/v3/contents/generations/tasks');
  }
}

function supportedModelsResponse(catalog: ModelCatalog, config: ProviderConfig): ModelsResponse {
  const models = catalog.models
    .filter((model) => isSupportedEndpoint(model) && hasConfiguredModel(config, model))
    .map((model) => model.modality === 'video' ? { ...model, capabilities: { ...model.capabilities, referenceIntents: supportedReferenceIntentsForModel(model) } } : model);
  return { ok: true, count: models.length, ...catalog, models };
}

export function createApp(deps: AppDependencies = {}) {
  const app = express();
  const logger = deps.logger ?? console;
  const auth = createAuthHandler({ logger, production: deps.production, ...deps.auth });
  app.set('trust proxy', auth.resolveTrustProxy());
  app.use(express.json({ limit: '1mb' }));
  const jobs = deps.jobStore ?? new JobStore();
  const videoPreprocessor = deps.videoPreprocessor ?? defaultVideoPreprocessor;
  const postGenRetryPolicy = deps.retryPolicy ?? DEFAULT_POST_GEN_RETRY_POLICY;
  const mediaRetryPolicy = deps.mediaRetryPolicy ?? DEFAULT_MEDIA_RETRY_POLICY;
  const activeJobs = new Map<string, {
    controller: AbortController;
    taskId?: string;
    cancelProvider?: (taskId: string) => Promise<void>;
    fetchUsage?: ProviderUsageLookup;
  }>();
  const pendingCancelLookups = new Map<string, Promise<GenerationUsage | undefined>>();

  app.use('/api', (req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      const shouldLog = req.method === 'POST' || res.statusCode >= 400;
      if (shouldLog) logger.info(`[api] ${req.method} ${req.originalUrl} -> ${res.statusCode} ${Date.now() - started}ms`);
    });
    next();
  });

  function catalog() { return deps.catalog ?? loadModelCatalog(); }
  function config() { return deps.config ?? loadProviderConfig(); }
  function storage() { return deps.storageAdapter ?? new BytePlusTosStorageAdapter(config().storage.byteplusTos); }
  function byteplusModelArk(cfg: ProviderConfig) {
    const byteplus = cfg.providers.byteplus;
    if (!byteplus) throw new ProviderConfigError('Missing BytePlus provider config', 'Configure providers.byteplus.modelArk in server/provider-config.local.yaml.');
    return byteplus.modelArk;
  }
  function imageAdapter(model: ModelCatalogEntry): ImageGenerationAdapter {
    if (deps.imageAdapter) return deps.imageAdapter;
    const cfg = config();
    switch (model.provider) {
      case 'gemini':
        return new GeminiImageAdapter(geminiConfigOrThrow(cfg));
      case 'byteplus':
        return new BytePlusImageAdapter(byteplusModelArk(cfg), fetch, { retryPolicy: postGenRetryPolicy });
      case 'openrouter':
        throw new RequestValidationError('Unsupported model', 'OpenRouter image generation is not supported.');
    }
  }
  function videoAdapter(model: ModelCatalogEntry): VideoGenerationAdapter {
    if (deps.videoAdapter) return deps.videoAdapter;
    const cfg = config();
    switch (model.provider) {
      case 'gemini': {
        const gemini = geminiConfigOrThrow(cfg);
        return model.family === 'omni-flash'
          ? new GeminiOmniFlashAdapter(gemini, fetch, { retryPolicy: postGenRetryPolicy })
          : new GeminiVeoAdapter(gemini, fetch, { retryPolicy: postGenRetryPolicy });
      }
      case 'openrouter':
        return new OpenRouterVideoAdapter(openRouterConfigOrThrow(cfg), deps.fetchImpl ?? fetch, { retryPolicy: postGenRetryPolicy });
      case 'byteplus':
        return new BytePlusVideoAdapter(byteplusModelArk(cfg), fetch, { retryPolicy: postGenRetryPolicy });
    }
  }

  app.get('/api/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  auth.mountRoutes(app);
  app.use('/api', auth.requireAuth);

  app.get('/api/models', (_req, res) => {
    try {
      res.json(supportedModelsResponse(catalog(), config()));
    } catch (error) {
      if (error instanceof ProviderConfigError) return respondKnownError(res, error);
      res.status(500).json(catalogErrorResponse(error));
    }
  });

  app.post('/api/references/upload', express.raw({
    type: [...UPLOADABLE_IMAGE_CONTENT_TYPES, ...UPLOADABLE_AUDIO_CONTENT_TYPES],
    limit: REFERENCE_MAX_BYTES
  }), async (req, res) => {
    try {
      const modelId = req.query.modelId;
      const model = typeof modelId === 'string' ? catalog().models.find((item) => item.id === modelId) : undefined;
      const rawContentType = req.headers['content-type'] ?? '';
      const contentType = normalizeContentType(rawContentType);
      const isSeedreamImageModel = Boolean(
        model
        && model.provider === 'byteplus'
        && model.family === 'seedream'
        && model.modality === 'image'
        && model.id.includes('seedream-5-')
      );
      const modelSupportsAudio = Boolean(model && supportedReferenceIntentsForModel(model).includes('audio_reference'));
      const isAudioRequest = contentType.startsWith('audio/') || (modelSupportsAudio && !contentType.startsWith('image/'));

      if (isAudioRequest) {
        if (!model || !hasConfiguredModel(config(), model) || !modelSupportsAudio) {
          throw new RequestValidationError('Unsupported model', 'Local audio uploads are supported only by configured models that accept audio references.');
        }
        if (!isAudioContentType(contentType) || !Buffer.isBuffer(req.body) || req.body.length === 0) {
          throw new RequestValidationError('Invalid reference audio', 'Select a WAV or MP3 audio file.');
        }
        const body = req.body as Buffer;
        let durationSeconds: number;
        try {
          const validatedAudio = await videoPreprocessor.validateUploadedAudio(body, contentType as 'audio/wav' | 'audio/mpeg');
          durationSeconds = validatedAudio.durationSeconds;
        } catch (error) {
          if (error instanceof InvalidMediaError) {
            throw new RequestValidationError('Invalid reference audio', error.message);
          }
          throw error;
        }
        const cfg = config();
        const key = createReferenceObjectKey(cfg.storage.byteplusTos.keyPrefix, contentType);
        const media = await withRetry(
          () => storage().putObject({ key, body, contentType }),
          { policy: mediaRetryPolicy, isRetryable: (error) => isRetryablePostGenError(error) }
        );
        res.status(201).json({ ok: true, media: { ...media, kind: 'audio', role: 'primary', durationSeconds } });
        return;
      }

      if (!isSeedreamImageModel || !hasConfiguredModel(config(), model!)) {
        throw new RequestValidationError('Unsupported model', 'Local image uploads are supported only by configured BytePlus Seedream 5 models.');
      }
      if (!contentType || !UPLOADABLE_IMAGE_CONTENT_TYPES.includes(contentType as typeof UPLOADABLE_IMAGE_CONTENT_TYPES[number]) || !Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new RequestValidationError('Invalid reference image', 'Select a JPEG, PNG, or WebP image.');
      }
      const body = req.body as Buffer;
      const metadata = await sharp(body, { limitInputPixels: 36_000_000 }).metadata().catch(() => null);
      const actualType = metadata?.format === 'jpeg' ? 'image/jpeg' : metadata?.format === 'png' ? 'image/png' : metadata?.format === 'webp' ? 'image/webp' : null;
      const width = metadata?.width ?? 0;
      const height = metadata?.height ?? 0;
      if (actualType !== contentType || width <= 14 || height <= 14 || width * height > 36_000_000 || width / height < 1 / 16 || width / height > 16) {
        throw new RequestValidationError('Invalid reference image', 'Image content and type must match, with dimensions over 14 px, at most 36 MP, and aspect ratio from 1:16 to 16:1.');
      }
      const cfg = config();
      const key = createReferenceObjectKey(cfg.storage.byteplusTos.keyPrefix, contentType);
      const media = await withRetry(
        () => storage().putObject({ key, body, contentType }),
        { policy: mediaRetryPolicy, isRetryable: (error) => isRetryablePostGenError(error) }
      );
      res.status(201).json({ ok: true, media: { ...media, kind: 'image', role: 'primary', width, height } });
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  app.post('/api/generate', (req, res) => {
    try {
      const cfg = config();
      const currentCatalog = catalog();
      const validated = validateGenerateRequest(req.body, currentCatalog, cfg.storage.byteplusTos.keyPrefix);
      const endpointId = endpointRefForModel(cfg, validated.model);
      const job = jobs.create({
        modality: validated.model.modality,
        modelId: validated.model.id,
        keyPrefix: cfg.storage.byteplusTos.keyPrefix
      });
      logger.info(`[job:${job.id}] accepted model=${validated.model.id} modality=${validated.model.modality} references=${validated.references.length}`);
      res.status(202).json({ ok: true, jobId: job.id, status: job.status });
      const controller = new AbortController();
      let runner: Promise<void>;
      let fetchUsage: ProviderUsageLookup | undefined;
      if (validated.model.modality === 'video') {
        const adapter = videoAdapter(validated.model);
        fetchUsage = adapter.fetchGenerationUsage?.bind(adapter);
        activeJobs.set(job.id, { controller, cancelProvider: adapter.cancel?.bind(adapter), fetchUsage });
        runner = runVideoJob({
          jobs,
          jobId: job.id,
          validated,
          endpointId,
          storage: storage(),
          videoAdapter: adapter,
          videoPreprocessor,
          keyPrefix: cfg.storage.byteplusTos.keyPrefix,
          logger,
          retryPolicy: postGenRetryPolicy,
          mediaRetryPolicy,
          signal: controller.signal,
          onTaskCreated: (taskId) => {
            const active = activeJobs.get(job.id);
            if (active) active.taskId = taskId;
          }
        });
      } else {
        const adapter = imageAdapter(validated.model);
        activeJobs.set(job.id, { controller });
        runner = runImageJob({
          jobs,
          jobId: job.id,
          validated,
          endpointId,
          storage: storage(),
          imageAdapter: adapter,
          keyPrefix: cfg.storage.byteplusTos.keyPrefix,
          logger,
          retryPolicy: postGenRetryPolicy,
          mediaRetryPolicy,
          signal: controller.signal
        });
      }
      void runner
        .catch((error) => failJobWithUsageLookup({ jobs, jobId: job.id, modality: validated.model.modality, error, fetchUsage, logger }))
        .finally(() => activeJobs.delete(job.id));
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  function startResumedVideoPollingJob(input: {
    jobId: string;
    model: ModelCatalogEntry;
    adapter: VideoGenerationAdapter;
    taskId: string;
    generationId: string;
    keyPrefix: string;
    uploadedVideo?: StoredMediaAsset;
    uploadedThumbnail?: StoredMediaAsset;
  }) {
    const { jobId, model, adapter, taskId, generationId, keyPrefix, uploadedVideo, uploadedThumbnail } = input;
    const controller = new AbortController();
    const fetchUsage = adapter.fetchGenerationUsage?.bind(adapter);
    activeJobs.set(jobId, { controller, taskId, cancelProvider: adapter.cancel?.bind(adapter), fetchUsage });
    const runner = (async () => {
      const completedTask = adapter.resumeTask
        ? await adapter.resumeTask(taskId, model.id, controller.signal)
        : await adapter.refreshCompletedTask!(taskId, model.id, controller.signal);
      if (jobs.get(jobId)?.cancelled || controller.signal.aborted) return;
      const checkpoint: VideoJobCheckpoint = {
        modality: 'video',
        modelId: model.id,
        generationId,
        keyPrefix,
        videoKey: uploadedVideo?.key ?? createGenerationObjectKey(keyPrefix, jobId, generationId, 'video/mp4'),
        thumbnailKey: uploadedThumbnail?.key,
        completedTask,
        videoBytes: completedTask.videoSource.kind === 'inline' ? completedTask.videoSource.bytes : undefined,
        videoContentType: completedTask.videoSource.kind === 'inline' ? completedTask.videoSource.contentType : undefined,
        durationSeconds: completedTask.durationSeconds,
        uploadedVideo,
        uploadedThumbnail,
        usage: completedTask.usage
      };
      jobs.patch(jobId, {
        status: 'uploading',
        progress: { label: generationProgressLabel('video', 'saving') },
        checkpoint,
        recovery: buildRecoveryHint(checkpoint),
        providerTask: completedTask.providerTask,
        ...(completedTask.usage ? { usage: completedTask.usage } : {})
      });
      await finalizeVideoJob({
        jobs,
        jobId,
        checkpoint,
        storage: storage(),
        videoAdapter: adapter,
        logger,
        retryPolicy: postGenRetryPolicy,
        signal: controller.signal
      });
    })();

    void runner
      .catch((error) => failJobWithUsageLookup({ jobs, jobId, modality: 'video', error, fetchUsage, logger }))
      .finally(() => activeJobs.delete(jobId));
  }

  app.post('/api/generate/:jobId/resume', (req, res) => {
    try {
      const jobId = req.params.jobId;
      const existing = jobs.get(jobId);
      if (existing) {
        return res.json({ ok: true, jobId: existing.id, status: existing.status });
      }
      const body = (req.body ?? {}) as RetryJobRequest;
      const recovery = body?.recovery;
      if (!recovery || typeof recovery.modelId !== 'string' || !recovery.providerTask?.taskId) {
        return res.status(404).json(apiError('Job not resumable', `No resumable generation state exists for ${jobId}.`, 'not_found'));
      }
      const cfg = config();
      const model = catalog().models.find((item) => item.id === recovery.modelId);
      if (!model || model.modality !== 'video' || !hasConfiguredModel(cfg, model)) {
        throw new RequestValidationError('Unsupported resume model', `Model ${recovery.modelId} is not a configured video model.`);
      }
      if (recovery.providerTask.provider !== model.provider) {
        throw new RequestValidationError('Invalid resume metadata', 'Recovery provider does not match the model provider.');
      }
      const adapter = videoAdapter(model);
      if (!adapter.resumeTask && !adapter.refreshCompletedTask) {
        return res.status(410).json(apiError('Resume unavailable', 'This provider does not support resuming an in-flight task after a server restart.', 'recovery_expired'));
      }
      const keyPrefix = cfg.storage.byteplusTos.keyPrefix;
      const uploadedVideo = validateRecoveredAsset(recovery.uploadedVideo, keyPrefix, 'video');
      const uploadedThumbnail = validateRecoveredAsset(recovery.uploadedThumbnail, keyPrefix, 'image');
      const taskId = recovery.providerTask.taskId.trim();
      const generationId = sanitizeGenerationId(recovery.generationId) ?? `gen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const resumedProviderTask: GenerationProviderTask = {
        provider: model.provider,
        taskId,
        modelId: model.id,
        ...(recovery.providerTask.completedAt ? { completedAt: recovery.providerTask.completedAt } : {}),
        ...(recovery.providerTask.generationId ? { generationId: recovery.providerTask.generationId } : {})
      };

      jobs.createWithId(jobId, {
        modality: 'video',
        modelId: model.id,
        generationId,
        keyPrefix,
        status: 'running',
        progress: { label: generationProgressLabel('video', 'generating') },
        providerTask: resumedProviderTask,
        recovery: {
          modelId: model.id,
          generationId,
          providerTask: resumedProviderTask,
          uploadedVideo,
          uploadedThumbnail
        }
      });
      logger.info(`[job:${jobId}] client-resume-polling model=${model.id} provider=${model.provider}`);
      res.status(202).json({ ok: true, jobId, status: 'running' });

      startResumedVideoPollingJob({
        jobId,
        model,
        adapter,
        taskId,
        generationId,
        keyPrefix,
        uploadedVideo,
        uploadedThumbnail
      });
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  app.post('/api/generate/:jobId/retry', (req, res) => {
    try {
      const jobId = req.params.jobId;
      const body = (req.body ?? {}) as RetryJobRequest;
      const existing = jobs.get(jobId);

      if (existing) {
        if (existing.status === 'queued' || existing.status === 'running' || existing.status === 'uploading') {
          return res.status(409).json(apiError('Job already in progress', 'Wait for the active attempt to finish before retrying.', 'conflict'));
        }
        if (existing.status !== 'failed' || !existing.retryable) {
          return res.status(400).json(apiError('Job cannot be retried', 'Only failed post-generation steps can be retried without regenerating.', 'not_retryable'));
        }
        if (existing.checkpoint) {
          const checkpoint = existing.checkpoint;
          const currentCatalog = catalog();
          const model = currentCatalog.models.find((item) => item.id === checkpoint.modelId);
          if (!model && !(checkpoint.modality === 'video' ? deps.videoAdapter : deps.imageAdapter)) {
            throw new RequestValidationError('Unknown model', `Model ${checkpoint.modelId} is no longer available in the catalog.`);
          }

          const startLabel = stageInProgressLabel(existing.failedStage, checkpoint.modality);
          jobs.patch(jobId, {
            status: 'uploading',
            progress: { label: startLabel },
            error: undefined,
            retryable: undefined,
            failedStage: undefined,
            cancelled: false
          });
          logger.info(`[job:${jobId}] manual-retry modality=${checkpoint.modality} fromStage=${existing.failedStage ?? 'remaining'}`);
          res.status(202).json({ ok: true, jobId, status: 'uploading' });

          const controller = new AbortController();
          const videoAdapterInstance = checkpoint.modality === 'video'
            ? (model ? videoAdapter(model) : deps.videoAdapter!)
            : undefined;
          const fetchUsage = videoAdapterInstance?.fetchGenerationUsage?.bind(videoAdapterInstance);
          activeJobs.set(jobId, {
            controller,
            ...(checkpoint.modality === 'video' ? { taskId: checkpoint.completedTask.providerTask.taskId } : {}),
            ...(fetchUsage ? { fetchUsage } : {})
          });
          const runner = checkpoint.modality === 'video'
            ? finalizeVideoJob({
                jobs,
                jobId,
                checkpoint,
                storage: storage(),
                videoAdapter: videoAdapterInstance!,
                logger,
                retryPolicy: postGenRetryPolicy,
                signal: controller.signal
              })
            : finalizeImageJob({
                jobs,
                jobId,
                checkpoint,
                storage: storage(),
                imageAdapter: model ? imageAdapter(model) : deps.imageAdapter!,
                logger,
                retryPolicy: postGenRetryPolicy,
                signal: controller.signal
              });

          void runner
            .catch((error) => failJobWithUsageLookup({ jobs, jobId, modality: checkpoint.modality, error, fetchUsage, logger }))
            .finally(() => activeJobs.delete(jobId));
          return;
        }
      }

      // Fallback recovery when the server restarted and JobStore lost the in-memory record
      // (or when a prior restart-recovery refresh failed transiently), for providers that allow
      // re-fetching a completed video task by taskId (BytePlus, Gemini Veo).
      const recovery = existing?.recovery ?? body?.recovery;
      if (!recovery || typeof recovery.modelId !== 'string' || !recovery.providerTask?.taskId) {
        if (existing) {
          return res.status(400).json(apiError('Job cannot be retried', 'Only failed post-generation steps can be retried without regenerating.', 'not_retryable'));
        }
        return res.status(404).json(apiError('Recovery unavailable', `Recovery state for job ${jobId} is no longer available on the server.`, 'not_found'));
      }
      const cfg = config();
      const model = catalog().models.find((item) => item.id === recovery.modelId);
      if (!model || model.modality !== 'video' || !hasConfiguredModel(cfg, model)) {
        throw new RequestValidationError('Unsupported recovery model', `Model ${recovery.modelId} is not a configured video model.`);
      }
      if (recovery.providerTask.provider !== model.provider) {
        throw new RequestValidationError('Invalid recovery metadata', 'Recovery provider does not match the model provider.');
      }
      const adapter = videoAdapter(model);
      if (!adapter.refreshCompletedTask) {
        return res.status(410).json(apiError('Recovery unavailable', 'This provider does not support recovering a completed task after a server restart.', 'recovery_expired'));
      }

      const keyPrefix = cfg.storage.byteplusTos.keyPrefix;
      const uploadedVideo = validateRecoveredAsset(recovery.uploadedVideo, keyPrefix, 'video');
      const uploadedThumbnail = validateRecoveredAsset(recovery.uploadedThumbnail, keyPrefix, 'image');
      const taskId = recovery.providerTask.taskId.trim();
      const generationId = sanitizeGenerationId(recovery.generationId) ?? `gen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const recoveredProviderTask: GenerationProviderTask = {
        provider: model.provider,
        taskId,
        modelId: model.id,
        ...(recovery.providerTask?.completedAt ? { completedAt: recovery.providerTask.completedAt } : {}),
        ...(recovery.providerTask?.generationId ? { generationId: recovery.providerTask.generationId } : {})
      };

      if (existing) {
        jobs.patch(jobId, {
          status: 'uploading',
          progress: { label: 'Resuming video' },
          error: undefined,
          retryable: undefined,
          failedStage: undefined,
          providerTask: recoveredProviderTask,
          cancelled: false
        });
      } else {
        jobs.createWithId(jobId, {
          status: 'uploading',
          progress: { label: 'Resuming video' },
          providerTask: recoveredProviderTask
        });
      }
      logger.info(`[job:${jobId}] restart-recovery model=${model.id} provider=${model.provider}`);
      res.status(202).json({ ok: true, jobId, status: 'uploading' });

      const controller = new AbortController();
      const fetchUsage = adapter.fetchGenerationUsage?.bind(adapter);
      activeJobs.set(jobId, { controller, taskId, fetchUsage });
      const runner = (async () => {
        const refreshedTask = await runPostGenStage(
          { jobs, jobId, stage: 'download_video', label: 'Fetching video result', logger, retryPolicy: postGenRetryPolicy, signal: controller.signal },
          () => adapter.refreshCompletedTask!(taskId, model.id, controller.signal)
        );
        if (jobs.get(jobId)?.cancelled || controller.signal.aborted) return;
        const checkpoint: VideoJobCheckpoint = {
          modality: 'video',
          modelId: model.id,
          generationId,
          keyPrefix,
          videoKey: uploadedVideo?.key ?? createGenerationObjectKey(keyPrefix, jobId, generationId, 'video/mp4'),
          thumbnailKey: uploadedThumbnail?.key,
          completedTask: refreshedTask,
          durationSeconds: refreshedTask.durationSeconds,
          uploadedVideo,
          uploadedThumbnail,
          usage: refreshedTask.usage
        };
        jobs.patch(jobId, {
          checkpoint,
          providerTask: refreshedTask.providerTask,
          ...(refreshedTask.usage ? { usage: refreshedTask.usage } : {})
        });
        await finalizeVideoJob({
          jobs,
          jobId,
          checkpoint,
          storage: storage(),
          videoAdapter: adapter,
          logger,
          retryPolicy: postGenRetryPolicy,
          signal: controller.signal
        });
      })();

      void runner
        .catch(async (error) => {
          if (error instanceof PostGenerationStageError && !jobs.get(jobId)?.checkpoint) {
            if (error.causeError instanceof ProviderError) {
              await failJobWithUsageLookup({ jobs, jobId, modality: 'video', error: error.causeError, fetchUsage, logger });
              return;
            }
            const current = jobs.get(jobId);
            const finalTask = current?.providerTask ?? recoveredProviderTask;
            jobs.patch(jobId, {
              status: 'failed',
              progress: { label: stageFailureLabel(error.stage) },
              error: publicPostGenFailureMessage(error.stage, error.causeError),
              retryable: true,
              failedStage: error.stage,
              providerTask: finalTask,
              ...(current?.usage ? { usage: current.usage } : {}),
              recovery: {
                modelId: model.id,
                generationId,
                providerTask: finalTask,
                uploadedVideo,
                uploadedThumbnail
              }
            });
            logger.error(`[job:${jobId}] failed stage=${error.stage} ${safeErrorMessage(error.causeError)}`);
            return;
          }
          await failJobWithUsageLookup({ jobs, jobId, modality: 'video', error, fetchUsage, logger });
        })
        .finally(() => activeJobs.delete(jobId));
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  app.post('/api/generate/:jobId/cancel', async (req, res) => {
    const jobId = req.params.jobId;
    const existingLookup = pendingCancelLookups.get(jobId);
    if (existingLookup) {
      const fetchedUsage = await existingLookup;
      const job = jobs.cancel(jobId, fetchedUsage);
      return res.json({ ok: true, jobId: job.id, status: job.status });
    }

    const active = activeJobs.get(jobId);
    const existing = jobs.get(jobId);
    if (active) {
      active.controller.abort();
      if (active.taskId && active.cancelProvider) void active.cancelProvider(active.taskId)
        .then(() => logger.info(`[job:${jobId}] provider-cancel task=${active.taskId}`))
        .catch((error) => logger.warn(`[job:${jobId}] provider-cancel-failed ${safeErrorMessage(error)}`));
    }
    const existingProviderTask = existing?.providerTask
      ?? existing?.recovery?.providerTask
      ?? (existing?.checkpoint?.modality === 'video' ? existing.checkpoint.completedTask.providerTask : undefined);
    const existingUsage = existing?.usage ?? existing?.checkpoint?.usage;
    const lookupId = existingProviderTask?.generationId ?? existingProviderTask?.taskId ?? active?.taskId;

    if (
      active?.fetchUsage
      && lookupId
      && existing
      && !existing.cancelled
      && existing.status !== 'complete'
      && existing.status !== 'failed'
      && existing.status !== 'cancelled'
      && needsUsageCostLookup(existingUsage, { verifyZeroCost: true })
    ) {
      jobs.patch(jobId, { cancelled: true });
      const lookup = lookupProviderUsageBestEffort(active.fetchUsage, lookupId, logger, jobId, 2_500);
      pendingCancelLookups.set(jobId, lookup);
      try {
        const fetchedUsage = await lookup;
        const job = jobs.cancel(jobId, fetchedUsage);
        return res.json({ ok: true, jobId: job.id, status: job.status });
      } finally {
        if (pendingCancelLookups.get(jobId) === lookup) {
          pendingCancelLookups.delete(jobId);
        }
      }
    }
    const job = jobs.cancel(jobId);
    res.json({ ok: true, jobId: job.id, status: job.status });
  });

  app.get('/api/generate/:jobId/status', (req, res) => {
    const response = jobs.response(req.params.jobId);
    if (!response) return res.status(404).json(apiError('Unknown job', `No generation job exists for ${req.params.jobId}.`, 'not_found'));
    res.json(response);
  });

  app.get('/api/generate/:jobId/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write('retry: 5000\n\n');
    const send = () => {
      const response = jobs.response(req.params.jobId);
      res.write(`event: status\ndata: ${JSON.stringify(response ?? { ok: false, error: 'Unknown job' })}\n\n`);
      return !response || ['complete', 'failed', 'cancelled'].includes(response.status);
    };
    const unsubscribe = jobs.subscribe(req.params.jobId, () => {
      if (send()) {
        unsubscribe();
        res.end();
      }
    });
    req.on('close', unsubscribe);
    if (send()) {
      unsubscribe();
      res.end();
    }
  });

  app.post('/api/media/presign', async (req, res) => {
    try {
      const cfg = config();
      const body = req.body as Partial<PresignRequest>;
      if (body.purpose !== 'preview' && body.purpose !== 'download') throw new RequestValidationError('Invalid presign purpose', 'purpose must be preview or download.');
      if (typeof body.key !== 'string') throw new RequestValidationError('Invalid media key', 'key must be a string.');
      validateObjectKey(body.key, cfg.storage.byteplusTos.keyPrefix);
      const assetRole = body.assetRole ?? 'primary';
      if (assetRole !== 'primary' && assetRole !== 'thumbnail') throw new RequestValidationError('Invalid presign asset role', 'assetRole must be primary or thumbnail.');
      const keyContentType = contentTypeForKey(body.key, cfg.storage.byteplusTos.keyPrefix);
      if (body.contentType) assertContentTypeMatchesKey(body.key, body.contentType, cfg.storage.byteplusTos.keyPrefix);
      if (assetRole === 'thumbnail' && !isImageContentType(keyContentType)) throw new RequestValidationError('Invalid presign asset role', 'thumbnail assets must use an image content type.');
      if (assetRole === 'primary' && body.purpose === 'download' && !isImageContentType(keyContentType) && !isVideoContentType(keyContentType) && !isAudioContentType(keyContentType)) throw new RequestValidationError('Invalid media request', 'primary downloads must be image, video, or audio media.');
      const result = await withRetry(
        () => storage().presignGet({ key: body.key!, purpose: body.purpose!, filename: body.filename, contentType: body.contentType, ttlSeconds: body.ttlSeconds, assetRole }),
        { policy: mediaRetryPolicy, isRetryable: (error) => isRetryablePostGenError(error) }
      );
      res.json({ ok: true, ...result });
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  app.post('/api/media/thumbnail', async (req, res) => {
    try {
      const cfg = config();
      const body = req.body as Partial<ThumbnailRequest>;
      if (typeof body.key !== 'string') throw new RequestValidationError('Invalid media key', 'key must be a string.');
      validateObjectKey(body.key, cfg.storage.byteplusTos.keyPrefix);
      const assetRole = body.assetRole ?? 'primary';
      if (assetRole !== 'primary' && assetRole !== 'thumbnail') throw new RequestValidationError('Invalid thumbnail asset role', 'assetRole must be primary or thumbnail.');
      const keyContentType = contentTypeForKey(body.key, cfg.storage.byteplusTos.keyPrefix);
      if (body.contentType) assertContentTypeMatchesKey(body.key, body.contentType, cfg.storage.byteplusTos.keyPrefix);
      if (!isImageContentType(keyContentType)) throw new RequestValidationError('Invalid thumbnail media', 'thumbnail requests must target image media.');
      const thumbnail = await renderThumbnail({
        storage: storage(),
        key: body.key,
        contentType: body.contentType ?? keyContentType,
        retryPolicy: mediaRetryPolicy,
        logger
      });
      res
        .status(200)
        .setHeader('Content-Type', 'image/webp')
        .setHeader('Cache-Control', 'private, max-age=31536000, immutable')
        .setHeader('Content-Length', String(thumbnail.length))
        .send(thumbnail);
    } catch (error) {
      respondKnownError(res, error);
    }
  });

  app.get('/api/openrouter/generations/:id/usage', async (req, res) => {
    const controller = new AbortController();
    const abortOnClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', abortOnClose);
    try {
      const generationId = req.params.id?.trim() ?? '';
      if (!isOpenRouterGenerationId(generationId)) {
        throw new RequestValidationError('Invalid generation ID', 'Expected an OpenRouter generation ID starting with gen-.');
      }
      const openRouterCfg = openRouterConfigOrThrow(config());
      const adapter = new OpenRouterVideoAdapter(openRouterCfg, deps.fetchImpl ?? fetch, { fetchTimeoutMs: 15_000 });
      const result = await withRetry(
        () => adapter.fetchGenerationUsage(generationId, controller.signal),
        { policy: mediaRetryPolicy, signal: controller.signal, isRetryable: (error) => isTransientError(error, controller.signal) }
      );
      if (controller.signal.aborted || res.writableEnded) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json({
        ok: true,
        id: generationId,
        found: result.found,
        ...(result.usage ? { usage: result.usage } : {})
      });
    } catch (error) {
      if (controller.signal.aborted || res.writableEnded) return;
      if (error instanceof HttpStatusError) {
        const status = error.status === 429 || error.status === 503 ? 503 : 502;
        res.status(status).json(apiError('OpenRouter usage lookup unavailable', safeErrorMessage(error), 'upstream_error'));
        return;
      }
      if (error instanceof VideoProviderError) {
        res.status(502).json(apiError('OpenRouter usage lookup failed', error.publicMessage, 'upstream_error'));
        return;
      }
      respondKnownError(res, error);
    } finally {
      res.off('close', abortOnClose);
    }
  });

  app.get('/api/providers/quotas', async (_req, res) => {
    const controller = new AbortController();
    const abortOnClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', abortOnClose);
    try {
      const response = await fetchAllProviderQuotas(config(), {
        fetchImpl: deps.fetchImpl ?? fetch,
        signal: controller.signal,
        ...(deps.mediaRetryPolicy ? { retryPolicy: deps.mediaRetryPolicy } : {}),
        fetchers: deps.providerQuotaFetchers
      });
      if (controller.signal.aborted || res.writableEnded) return;
      res.setHeader('Cache-Control', 'no-store');
      res.json(response);
    } catch (error) {
      if (controller.signal.aborted || res.writableEnded) return;
      respondKnownError(res, error);
    } finally {
      res.off('close', abortOnClose);
    }
  });

  app.get('/api/download/:generationId', (_req, res) => {
    res.status(410).json(apiError('Legacy download endpoint retired', 'Use POST /api/media/presign with a generation media object key.'));
  });

  app.use('/api', (error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (error instanceof Error && 'status' in error && error.status === 413) {
      return res.status(413).json(apiError('Reference file too large', 'Choose a reference file up to 30 MB.', 'validation_error'));
    }
    next(error);
  });

  const staticDir = deps.staticDir ?? path.resolve(process.cwd(), 'dist');
  app.use(express.static(staticDir));
  app.get(/.*/, (_req, res, next) => {
    if (!(deps.production ?? process.env.NODE_ENV === 'production')) return next();
    res.sendFile(path.join(staticDir, 'index.html'));
  });

  if (deps.autoResume !== false) {
    resumePersistedJobs();
  }

  return app;

  function resumePersistedJobs() {
    for (const job of jobs.list()) {
      if (job.cancelled && job.status !== 'cancelled' && job.status !== 'complete' && job.status !== 'failed') {
        jobs.cancel(job.id);
      }
    }
    const pending = jobs.list().filter(
      (job) => !job.cancelled && (job.status === 'queued' || job.status === 'running' || job.status === 'uploading')
    );
    if (!pending.length) return;

    let currentCatalog: ModelCatalog;
    let cfg: ProviderConfig;
    try {
      currentCatalog = catalog();
      cfg = config();
    } catch (error) {
      logger.warn(`[jobs] skipping startup auto-resume due to config/catalog error: ${safeErrorMessage(error)}`);
      return;
    }

    const keyPrefix = cfg.storage.byteplusTos.keyPrefix;
    for (const job of pending) {
      const modality: GenerationModality = job.modality === 'video' ? 'video' : 'image';
      const modelId = job.recovery?.modelId ?? job.modelId;
      const model = modelId ? currentCatalog.models.find((item) => item.id === modelId) : undefined;
      const generationId = sanitizeGenerationId(job.recovery?.generationId ?? job.generationId)
        ?? `gen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

      if (job.status === 'uploading' && model?.modality === 'video' && hasConfiguredModel(cfg, model) && job.resumableTask) {
        const resumable = job.resumableTask;
        const canDownloadVideo = Boolean(resumable.videoUrl || job.recovery?.uploadedVideo);
        const canPrepareThumb = Boolean(resumable.thumbnailUrl || resumable.extractThumbnailFromVideo || job.recovery?.uploadedThumbnail);
        if (canDownloadVideo && canPrepareThumb) {
          const uploadedVideo = safeValidateRecoveredAsset(job.recovery?.uploadedVideo, keyPrefix, 'video');
          const uploadedThumbnail = safeValidateRecoveredAsset(job.recovery?.uploadedThumbnail, keyPrefix, 'image');
          const adapter = videoAdapter(model);
          const completedTask: CompletedVideoTask = {
            providerTask: resumable.providerTask,
            videoSource: resumable.videoUrl
              ? { kind: 'url', url: resumable.videoUrl, waitForFileId: resumable.waitForFileId }
              : { kind: 'inline', bytes: Buffer.alloc(0), contentType: 'video/mp4' },
            thumbnailSource: resumable.thumbnailUrl
              ? { kind: 'url', url: resumable.thumbnailUrl }
              : { kind: 'extract_from_video' },
            durationSeconds: resumable.durationSeconds,
            usage: resumable.usage
          };
          const checkpoint: VideoJobCheckpoint = {
            modality: 'video',
            modelId: model.id,
            generationId,
            keyPrefix,
            videoKey: uploadedVideo?.key ?? createGenerationObjectKey(keyPrefix, job.id, generationId, 'video/mp4'),
            thumbnailKey: uploadedThumbnail?.key,
            completedTask,
            durationSeconds: resumable.durationSeconds,
            uploadedVideo,
            uploadedThumbnail,
            usage: resumable.usage
          };
          jobs.patch(job.id, {
            checkpoint,
            progress: { label: 'Resuming video' },
            providerTask: resumable.providerTask,
            ...(resumable.usage ? { usage: resumable.usage } : {})
          });
          logger.info(`[job:${job.id}] startup-resume-uploading model=${model.id}`);
          const controller = new AbortController();
          const fetchUsage = adapter.fetchGenerationUsage?.bind(adapter);
          activeJobs.set(job.id, { controller, taskId: resumable.providerTask.taskId, cancelProvider: adapter.cancel?.bind(adapter), fetchUsage });
          void finalizeVideoJob({
            jobs,
            jobId: job.id,
            checkpoint,
            storage: storage(),
            videoAdapter: adapter,
            logger,
            retryPolicy: postGenRetryPolicy,
            signal: controller.signal
          })
            .catch((error) => failJobWithUsageLookup({ jobs, jobId: job.id, modality: 'video', error, fetchUsage, logger }))
            .finally(() => activeJobs.delete(job.id));
          continue;
        }
      }

      if (
        (job.status === 'running' || job.status === 'uploading')
        && model?.modality === 'video'
        && hasConfiguredModel(cfg, model)
        && job.recovery?.providerTask?.taskId
      ) {
        const adapter = videoAdapter(model);
        if (adapter.resumeTask || (job.status === 'uploading' && adapter.refreshCompletedTask)) {
          const uploadedVideo = safeValidateRecoveredAsset(job.recovery.uploadedVideo, keyPrefix, 'video');
          const uploadedThumbnail = safeValidateRecoveredAsset(job.recovery.uploadedThumbnail, keyPrefix, 'image');
          logger.info(`[job:${job.id}] startup-resume-polling model=${model.id} task=${job.recovery.providerTask.taskId}`);
          startResumedVideoPollingJob({
            jobId: job.id,
            model,
            adapter,
            taskId: job.recovery.providerTask.taskId,
            generationId,
            keyPrefix,
            uploadedVideo,
            uploadedThumbnail
          });
          continue;
        }
      }

      logger.warn(`[job:${job.id}] interrupted-by-restart status=${job.status} modality=${modality}`);
      const interruptedProviderTask = job.providerTask ?? job.recovery?.providerTask ?? job.resumableTask?.providerTask;
      const interruptedUsage = job.usage ?? job.resumableTask?.usage;
      jobs.patch(job.id, {
        status: 'failed',
        progress: { label: generationProgressLabel(modality, 'failed') },
        error: 'Generation was interrupted by a server restart.',
        retryable: false,
        failedStage: undefined,
        recovery: undefined,
        checkpoint: undefined,
        resumableTask: undefined,
        ...(interruptedProviderTask ? { providerTask: interruptedProviderTask } : {}),
        ...(interruptedUsage ? { usage: interruptedUsage } : {})
      });
    }
  }
}

async function renderThumbnail(input: {
  storage: ObjectStorageAdapter;
  key: string;
  contentType: string;
  retryPolicy: RetryPolicy;
  logger: Pick<Console, 'warn'>;
}): Promise<Buffer> {
  const source = await withRetry(
    () => input.storage.getObject({ key: input.key, contentType: input.contentType, maxBytes: THUMBNAIL_SOURCE_MAX_BYTES }),
    {
      policy: input.retryPolicy,
      isRetryable: (error) => isRetryablePostGenError(error),
      onRetry: ({ nextAttempt, maxAttempts, delayMs, error }) => {
        input.logger.warn(`[thumbnail] getObject retry=${nextAttempt}/${maxAttempts} key=${input.key} delayMs=${delayMs} ${safeErrorMessage(error)}`);
      }
    }
  );
  if (!isImageContentType(source.contentType)) throw new RequestValidationError('Invalid thumbnail media', 'thumbnail requests must target image media.');
  try {
    return await sharp(source.body, { failOn: 'none' })
      .rotate()
      .resize({ width: THUMBNAIL_MAX_EDGE_PX, height: THUMBNAIL_MAX_EDGE_PX, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: THUMBNAIL_WEBP_QUALITY })
      .toBuffer();
  } catch (error) {
    throw new Error(`Thumbnail resize failed: ${safeErrorMessage(error)}`);
  }
}

async function runImageJob(input: {
  jobs: JobStore;
  jobId: string;
  validated: ReturnType<typeof validateGenerateRequest>;
  endpointId: string;
  storage: ObjectStorageAdapter;
  imageAdapter: ImageGenerationAdapter;
  keyPrefix: string;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  retryPolicy: RetryPolicy;
  mediaRetryPolicy: RetryPolicy;
  signal?: AbortSignal;
}) {
  const { jobs, jobId, validated } = input;
  if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
  input.logger.info(`[job:${jobId}] provider-start model=${validated.model.id} size=${String(validated.providerParams.size ?? 'default')}`);
  jobs.patch(jobId, { status: 'running', progress: { label: generationProgressLabel('image', 'generating') } });
  const references = [];
  for (const reference of validated.references) {
    input.logger.info(`[job:${jobId}] presign-reference key=${reference.media.key}`);
    const signed = await withRetry(
      () => input.storage.presignGet({ key: reference.media.key, purpose: 'preview', contentType: reference.media.contentType }),
      { policy: input.mediaRetryPolicy, signal: input.signal, isRetryable: (error) => isRetryablePostGenError(error, input.signal) }
    );
    references.push({ id: reference.id, url: signed.url });
  }

  let checkpoint: ImageJobCheckpoint;
  const generationId = `gen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  if (input.imageAdapter.generateTask) {
    const completedTask = await input.imageAdapter.generateTask({
      model: validated.model,
      endpointId: input.endpointId,
      prompt: validated.request.prompt,
      params: validated.providerParams,
      references,
      signal: input.signal
    });
    if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
    checkpoint = {
      modality: 'image',
      modelId: validated.model.id,
      generationId,
      keyPrefix: input.keyPrefix,
      completedTask,
      imageBytes: completedTask.imageSource.kind === 'inline' ? completedTask.imageSource.bytes : undefined,
      contentType: completedTask.imageSource.kind === 'inline' ? completedTask.imageSource.contentType : undefined,
      imageKey: completedTask.imageSource.kind === 'inline'
        ? createGenerationObjectKey(input.keyPrefix, jobId, generationId, completedTask.imageSource.contentType)
        : undefined,
      usage: completedTask.usage
    };
  } else {
    const image = await input.imageAdapter.generate({
      model: validated.model,
      endpointId: input.endpointId,
      prompt: validated.request.prompt,
      params: validated.providerParams,
      references,
      signal: input.signal
    });
    if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
    checkpoint = {
      modality: 'image',
      modelId: validated.model.id,
      generationId,
      keyPrefix: input.keyPrefix,
      imageKey: createGenerationObjectKey(input.keyPrefix, jobId, generationId, image.contentType),
      completedTask: { imageSource: { kind: 'inline', bytes: image.bytes, contentType: image.contentType }, usage: image.usage },
      imageBytes: image.bytes,
      contentType: image.contentType,
      usage: image.usage
    };
  }

  input.logger.info(`[job:${jobId}] provider-complete source=${checkpoint.completedTask.imageSource.kind}`);
  jobs.patch(jobId, {
    status: 'uploading',
    progress: { label: generationProgressLabel('image', 'saving') },
    checkpoint,
    ...(checkpoint.usage ? { usage: checkpoint.usage } : {})
  });
  await finalizeImageJob({
    jobs,
    jobId,
    checkpoint,
    storage: input.storage,
    imageAdapter: input.imageAdapter,
    logger: input.logger,
    retryPolicy: input.retryPolicy,
    signal: input.signal
  });
}

async function finalizeImageJob(input: {
  jobs: JobStore;
  jobId: string;
  checkpoint: ImageJobCheckpoint;
  storage: ObjectStorageAdapter;
  imageAdapter: ImageGenerationAdapter;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  retryPolicy: RetryPolicy;
  signal?: AbortSignal;
}) {
  const { jobs, jobId, checkpoint, signal } = input;
  const isCancelled = () => Boolean(jobs.get(jobId)?.cancelled || signal?.aborted);
  const cleanupOnCancel = async () => {
    await cleanupUploadedMedia(input.storage, input.logger, jobId, [checkpoint.uploadedImage?.key]);
  };
  if (isCancelled()) {
    await cleanupOnCancel();
    return;
  }

  try {
    if (!checkpoint.uploadedImage && !checkpoint.imageBytes) {
      const downloaded = await runPostGenStage(
        { jobs, jobId, stage: 'download_image', label: 'Downloading image', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        () => {
          if (input.imageAdapter.downloadImage) return input.imageAdapter.downloadImage(checkpoint.completedTask, signal);
          if (checkpoint.completedTask.imageSource.kind === 'inline') {
            return Promise.resolve({ bytes: checkpoint.completedTask.imageSource.bytes, contentType: checkpoint.completedTask.imageSource.contentType });
          }
          return Promise.reject(new Error('Image adapter does not support downloading image URLs.'));
        }
      );
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
      checkpoint.imageBytes = downloaded.bytes;
      checkpoint.contentType = downloaded.contentType;
      checkpoint.imageKey = createGenerationObjectKey(checkpoint.keyPrefix, jobId, checkpoint.generationId, downloaded.contentType);
    }

    if (!checkpoint.uploadedImage) {
      const contentType = checkpoint.contentType ?? 'image/jpeg';
      const key = checkpoint.imageKey ?? createGenerationObjectKey(checkpoint.keyPrefix, jobId, checkpoint.generationId, contentType);
      checkpoint.imageKey = key;
      input.logger.info(`[job:${jobId}] storage-put key=${key}`);
      const media = await runPostGenStage(
        { jobs, jobId, stage: 'upload_image', label: 'Saving image', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        () => input.storage.putObject({ key, body: checkpoint.imageBytes!, contentType, signal })
      );
      checkpoint.uploadedImage = media;
      checkpoint.imageBytes = undefined;
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
    }

    if (isCancelled()) {
      await cleanupOnCancel();
      return;
    }

    const primary = checkpoint.uploadedImage!;
    const finalUsage = mergeProviderUsage(checkpoint.usage, jobs.get(jobId)?.usage);
    jobs.patch(jobId, {
      status: 'complete',
      progress: { label: 'Complete', percent: 100 },
      error: undefined,
      retryable: undefined,
      failedStage: undefined,
      recovery: undefined,
      checkpoint: undefined,
      resumableTask: undefined,
      ...(finalUsage ? { usage: finalUsage } : {}),
      result: { media: { ...primary, kind: 'image', role: 'primary' }, usage: finalUsage }
    });
    input.logger.info(`[job:${jobId}] complete key=${primary.key} size=${primary.size}`);
  } catch (error) {
    if (isCancelled()) {
      await cleanupOnCancel();
      return;
    }
    throw error;
  }
}

async function runVideoJob(input: {
  jobs: JobStore;
  jobId: string;
  validated: ReturnType<typeof validateGenerateRequest>;
  endpointId: string;
  storage: ObjectStorageAdapter;
  videoAdapter: VideoGenerationAdapter;
  videoPreprocessor: VideoPreprocessor;
  keyPrefix: string;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  retryPolicy: RetryPolicy;
  mediaRetryPolicy: RetryPolicy;
  signal?: AbortSignal;
  onTaskCreated?: (taskId: string) => void;
}) {
  const { jobs, jobId, validated } = input;
  if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
  input.logger.info(`[job:${jobId}] video-provider-start model=${validated.model.id}`);
  const tempReferenceKeys: string[] = [];
  const generationId = `gen_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  let checkpoint: VideoJobCheckpoint;

  const onProviderTaskCreated = (taskId: string) => {
    input.onTaskCreated?.(taskId);
    if (jobs.get(jobId)?.cancelled) return;
    const providerTask: GenerationProviderTask = { provider: validated.model.provider, taskId, modelId: validated.model.id };
    jobs.patch(jobId, {
      status: 'running',
      progress: { label: generationProgressLabel('video', 'generating') },
      modality: 'video',
      modelId: validated.model.id,
      generationId,
      keyPrefix: input.keyPrefix,
      providerTask,
      recovery: {
        modelId: validated.model.id,
        generationId,
        providerTask
      }
    });
  };

  try {
    const references = await prepareVideoJobReferences({
      jobs,
      jobId,
      validated,
      storage: input.storage,
      videoPreprocessor: input.videoPreprocessor,
      keyPrefix: input.keyPrefix,
      logger: input.logger,
      mediaRetryPolicy: input.mediaRetryPolicy,
      tempReferenceKeys,
      signal: input.signal
    });
    if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
    if (jobs.get(jobId)?.progress?.label !== 'Creating task') {
      jobs.patch(jobId, { status: 'running', progress: { label: 'Creating task' } });
    }

    if (input.videoAdapter.generateTask) {
      const completedTask = await input.videoAdapter.generateTask({
        model: validated.model,
        endpointId: input.endpointId,
        prompt: validated.request.prompt,
        params: validated.providerParams,
        references,
        signal: input.signal,
        onTaskCreated: onProviderTaskCreated
      });
      if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
      checkpoint = {
        modality: 'video',
        modelId: validated.model.id,
        generationId,
        keyPrefix: input.keyPrefix,
        videoKey: createGenerationObjectKey(input.keyPrefix, jobId, generationId, 'video/mp4'),
        completedTask,
        videoBytes: completedTask.videoSource.kind === 'inline' ? completedTask.videoSource.bytes : undefined,
        videoContentType: completedTask.videoSource.kind === 'inline' ? completedTask.videoSource.contentType : undefined,
        durationSeconds: completedTask.durationSeconds,
        usage: completedTask.usage
      };
    } else {
      const video = await input.videoAdapter.generate({
        model: validated.model,
        endpointId: input.endpointId,
        prompt: validated.request.prompt,
        params: validated.providerParams,
        references,
        signal: input.signal,
        onTaskCreated: onProviderTaskCreated
      });
      if (jobs.get(jobId)?.cancelled || input.signal?.aborted) return;
      const completedTask: CompletedVideoTask = {
        providerTask: video.providerTask,
        videoSource: { kind: 'inline', bytes: video.video.bytes, contentType: video.video.contentType },
        thumbnailSource: { kind: 'extract_from_video' },
        durationSeconds: video.video.durationSeconds,
        usage: video.usage
      };
      checkpoint = {
        modality: 'video',
        modelId: validated.model.id,
        generationId,
        keyPrefix: input.keyPrefix,
        videoKey: createGenerationObjectKey(input.keyPrefix, jobId, generationId, video.video.contentType),
        thumbnailKey: createGenerationObjectKey(input.keyPrefix, jobId, `${generationId}_thumb`, video.thumbnail.contentType),
        completedTask,
        videoBytes: video.video.bytes,
        videoContentType: video.video.contentType,
        durationSeconds: video.video.durationSeconds,
        thumbnailBytes: video.thumbnail.bytes,
        thumbnailContentType: video.thumbnail.contentType,
        thumbnailWidth: video.thumbnail.width,
        thumbnailHeight: video.thumbnail.height,
        usage: video.usage
      };
    }
  } finally {
    await cleanupUploadedMedia(input.storage, input.logger, jobId, tempReferenceKeys);
  }

  input.logger.info(`[job:${jobId}] video-provider-complete task=${checkpoint.completedTask.providerTask.taskId}`);
  jobs.patch(jobId, {
    status: 'uploading',
    progress: { label: generationProgressLabel('video', 'saving') },
    checkpoint,
    recovery: buildRecoveryHint(checkpoint),
    providerTask: checkpoint.completedTask.providerTask,
    ...(checkpoint.usage ? { usage: checkpoint.usage } : {})
  });

  await finalizeVideoJob({
    jobs,
    jobId,
    checkpoint,
    storage: input.storage,
    videoAdapter: input.videoAdapter,
    logger: input.logger,
    retryPolicy: input.retryPolicy,
    signal: input.signal
  });
}

async function prepareVideoJobReferences(input: {
  jobs: JobStore;
  jobId: string;
  validated: ReturnType<typeof validateGenerateRequest>;
  storage: ObjectStorageAdapter;
  videoPreprocessor: VideoPreprocessor;
  keyPrefix: string;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  mediaRetryPolicy: RetryPolicy;
  tempReferenceKeys: string[];
  signal?: AbortSignal;
}): Promise<VideoReferenceInput[]> {
  const { jobs, jobId, validated, storage, videoPreprocessor, keyPrefix, logger, mediaRetryPolicy, tempReferenceKeys, signal } = input;
  const isExtend = validated.providerParams.task === 'extend';
  const extensionSpec = validated.model.capabilities.extensionInput;
  const extOpts = isExtend
    ? (validated.extension ?? { sourceMode: extensionSpec?.defaultSourceMode ?? 'tail_5s', includeSourceAudio: false })
    : undefined;

  const sourceVideoRefs = validated.references.filter((ref) => ref.intent === 'source_video');
  const imageOrFrameRefs = validated.references.filter((ref) => ref.intent !== 'source_video' && ref.intent !== 'audio_reference');
  const explicitAudioRefs = validated.references.filter((ref) => ref.intent === 'audio_reference');

  const hasFormatConstraints = Boolean(
    extensionSpec && (extensionSpec.fps !== undefined || extensionSpec.frameGroupSize !== undefined || extensionSpec.zeroRotation || extensionSpec.exactResolutionByRatio)
  );
  const needsSourcePreprocessing = Boolean(
    isExtend && extOpts && sourceVideoRefs.length > 0 && (extOpts.sourceMode === 'tail_5s' || extOpts.includeSourceAudio || hasFormatConstraints)
  );
  const needsVideoAudioExtraction = explicitAudioRefs.some((ref) => isVideoContentType(ref.media.contentType));

  if (needsSourcePreprocessing || needsVideoAudioExtraction) {
    jobs.patch(jobId, { status: 'running', progress: { label: 'Preparing references' } });
  } else {
    jobs.patch(jobId, { status: 'running', progress: { label: 'Creating task' } });
  }

  const presign = (key: string, contentType: string, assetRole: 'primary' | 'thumbnail' = 'primary') =>
    withRetry(
      () => storage.presignGet({ key, purpose: 'preview', contentType, assetRole }),
      { policy: mediaRetryPolicy, signal, isRetryable: (error) => isRetryablePostGenError(error, signal) }
    );

  const uploadTemp = async (label: string, body: Buffer, contentType: string): Promise<string> => {
    const tempKey = createGenerationObjectKey(keyPrefix, jobId, label, contentType);
    tempReferenceKeys.push(tempKey);
    logger.info(`[job:${jobId}] storage-put-temp-reference key=${tempKey} bytes=${body.length}`);
    await withRetry(
      () => storage.putObject({ key: tempKey, body, contentType, signal }),
      { policy: mediaRetryPolicy, signal, isRetryable: (error) => isRetryablePostGenError(error, signal) }
    );
    return tempKey;
  };

  const downloadVideoBytes = async (key: string, contentType: string): Promise<Buffer> => {
    logger.info(`[job:${jobId}] storage-get-reference key=${key}`);
    const obj = await withRetry(
      () => storage.getObject({ key, contentType, maxBytes: SOURCE_VIDEO_PREPROCESS_MAX_BYTES, signal }),
      { policy: mediaRetryPolicy, signal, isRetryable: (error) => isRetryablePostGenError(error, signal) }
    );
    return obj.body;
  };

  let totalAudioBytes = 0;
  const remainingAudioBytes = () => Math.max(0, REFERENCE_AUDIO_TOTAL_MAX_BYTES - totalAudioBytes);
  const addAudioBytes = (bytes: number) => {
    totalAudioBytes += bytes;
    if (totalAudioBytes > REFERENCE_AUDIO_TOTAL_MAX_BYTES) {
      throw new VideoProviderError('Total audio reference size exceeds the 128 MiB limit.');
    }
  };

  // Pre-flight already-uploaded audio references so oversized audio budgets reject
  // before downloading/transcoding videos or uploading temporary TOS objects.
  for (const reference of explicitAudioRefs) {
    if (!isAudioContentType(reference.media.contentType)) continue;
    let audioSize = reference.media.size;
    if (storage.headObject) {
      const head = await withRetry(
        () => storage.headObject!({ key: reference.media.key, signal }),
        { policy: mediaRetryPolicy, signal, isRetryable: (error) => isRetryablePostGenError(error, signal) }
      );
      audioSize = head.size;
    }
    addAudioBytes(audioSize);
  }
  const requiresSourceAudioExtraction = Boolean(needsSourcePreprocessing && extOpts?.includeSourceAudio && explicitAudioRefs.length > 0);
  if ((needsVideoAudioExtraction || requiresSourceAudioExtraction) && remainingAudioBytes() <= WAV_HEADER_BYTES) {
    throw new VideoProviderError('Total audio reference size exceeds the 128 MiB limit.');
  }

  const references: VideoReferenceInput[] = [];
  let sourceAudioRef: VideoReferenceInput | null = null;

  // 1. Source video(s): preprocess when extending (5s tail trim / 720p 24fps zero-rotation normalization + optional source audio extraction).
  for (const reference of sourceVideoRefs) {
    if (needsSourcePreprocessing && extOpts) {
      const sourceAudioMode = !extOpts.includeSourceAudio
        ? 'none'
        : explicitAudioRefs.length > 0
          ? 'required'
          : 'optional';
      const sourceBytes = await downloadVideoBytes(reference.media.key, reference.media.contentType);
      const prepared = await videoPreprocessor.prepareExtensionSourceVideo({
        bytes: sourceBytes,
        sourceMode: extOpts.sourceMode,
        targetRatio: validated.request.ratio,
        spec: extensionSpec,
        modelName: validated.model.displayName,
        sourceAudio: sourceAudioMode,
        maxAudioBytes: sourceAudioMode !== 'none' ? remainingAudioBytes() : undefined,
        signal
      });
      if (prepared.sourceAudio) {
        addAudioBytes(prepared.sourceAudio.bytes.length);
      }
      let videoKeyToPresign = reference.media.key;
      if (prepared.normalized && prepared.bytes) {
        const label = extOpts.sourceMode === 'tail_5s' ? 'ext_tail' : 'ext_norm';
        videoKeyToPresign = await uploadTemp(label, prepared.bytes, 'video/mp4');
      }
      logger.info(`[job:${jobId}] presign-video-reference key=${videoKeyToPresign} intent=source_video normalized=${prepared.normalized}`);
      const signedVideo = await presign(videoKeyToPresign, 'video/mp4', 'primary');
      references.push({
        generationId: reference.id,
        intent: 'source_video',
        url: signedVideo.url,
        contentType: 'video/mp4',
        kind: 'video',
        providerTask: reference.providerTask
      });

      if (prepared.sourceAudio) {
        const audioKey = await uploadTemp('ext_audio', prepared.sourceAudio.bytes, 'audio/wav');
        logger.info(`[job:${jobId}] presign-video-reference key=${audioKey} intent=audio_reference source=source_video`);
        const signedAudio = await presign(audioKey, 'audio/wav', 'primary');
        sourceAudioRef = {
          generationId: `${reference.id}:audio`,
          intent: 'audio_reference',
          url: signedAudio.url,
          contentType: 'audio/wav',
          kind: 'audio'
        };
      } else if (extOpts.includeSourceAudio) {
        logger.info(`[job:${jobId}] source-audio-skipped key=${reference.media.key} reason=no_audio_stream`);
      }
    } else {
      logger.info(`[job:${jobId}] presign-video-reference key=${reference.media.key} intent=source_video`);
      const signed = await presign(reference.media.key, reference.media.contentType, 'primary');
      references.push({
        generationId: reference.id,
        intent: 'source_video',
        url: signed.url,
        contentType: reference.media.contentType,
        kind: 'video',
        providerTask: reference.providerTask
      });
    }
  }

  // 2. Image / frame references in selection order (@Image1..@ImageN).
  for (const reference of imageOrFrameRefs) {
    const asset = referenceAssetForProvider(reference);
    logger.info(`[job:${jobId}] presign-video-reference key=${asset.key} intent=${reference.intent ?? 'image_reference'}`);
    const signed = await presign(asset.key, asset.contentType, asset.role === 'thumbnail' ? 'thumbnail' : 'primary');
    references.push({
      generationId: reference.id,
      intent: reference.intent ?? 'image_reference',
      url: signed.url,
      contentType: asset.contentType,
      kind: asset.kind ?? (asset.contentType.startsWith('video/') ? 'video' : 'image'),
      providerTask: reference.providerTask
    });
  }

  // 3. Audio references: auto-extracted source audio first (@Audio1), followed by explicit audio references (@Audio2..@AudioN).
  if (sourceAudioRef) {
    references.push(sourceAudioRef);
  }
  for (let index = 0; index < explicitAudioRefs.length; index += 1) {
    const reference = explicitAudioRefs[index];
    if (isAudioContentType(reference.media.contentType)) {
      logger.info(`[job:${jobId}] presign-video-reference key=${reference.media.key} intent=audio_reference`);
      const signed = await presign(reference.media.key, reference.media.contentType, 'primary');
      references.push({
        generationId: reference.id,
        intent: 'audio_reference',
        url: signed.url,
        contentType: reference.media.contentType,
        kind: 'audio'
      });
    } else {
      if (remainingAudioBytes() <= WAV_HEADER_BYTES) {
        throw new VideoProviderError('Total audio reference size exceeds the 128 MiB limit.');
      }
      const videoBytes = await downloadVideoBytes(reference.media.key, reference.media.contentType);
      const extracted = await videoPreprocessor.extractVideoAudioWav({
        bytes: videoBytes,
        maxAudioBytes: remainingAudioBytes(),
        signal
      });
      addAudioBytes(extracted.bytes.length);
      const audioKey = await uploadTemp(`ref_audio_${index}`, extracted.bytes, 'audio/wav');
      logger.info(`[job:${jobId}] presign-video-reference key=${audioKey} intent=audio_reference source=video_generation`);
      const signed = await presign(audioKey, 'audio/wav', 'primary');
      references.push({
        generationId: reference.id,
        intent: 'audio_reference',
        url: signed.url,
        contentType: 'audio/wav',
        kind: 'audio'
      });
    }
  }

  return references;
}

async function finalizeVideoJob(input: {
  jobs: JobStore;
  jobId: string;
  checkpoint: VideoJobCheckpoint;
  storage: ObjectStorageAdapter;
  videoAdapter: VideoGenerationAdapter;
  logger: Pick<Console, 'info' | 'warn' | 'error'>;
  retryPolicy: RetryPolicy;
  signal?: AbortSignal;
}) {
  const { jobs, jobId, checkpoint, signal } = input;
  const isCancelled = () => Boolean(jobs.get(jobId)?.cancelled || signal?.aborted);
  const cleanupOnCancel = async () => {
    await cleanupUploadedMedia(input.storage, input.logger, jobId, [checkpoint.uploadedThumbnail?.key, checkpoint.uploadedVideo?.key]);
  };

  if (isCancelled()) {
    await cleanupOnCancel();
    return;
  }

  try {
    const extractsThumbnailFromVideo = checkpoint.completedTask.thumbnailSource.kind === 'extract_from_video';
    const needsThumbnail = !checkpoint.uploadedThumbnail && !checkpoint.thumbnailBytes;
    const needsVideoBytes = (!checkpoint.uploadedVideo || (extractsThumbnailFromVideo && needsThumbnail)) && !checkpoint.videoBytes;

    // Step 1: Download video bytes if needed.
    if (needsVideoBytes) {
      let refreshedThisRun = false;
      const downloaded = await runPostGenStage(
        { jobs, jobId, stage: 'download_video', label: 'Downloading video', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        async () => {
          try {
            return await downloadCheckpointVideo(input.videoAdapter, checkpoint, signal);
          } catch (error) {
            if (isUrlExpiryHttpStatus(error) && !refreshedThisRun && input.videoAdapter.refreshCompletedTask) {
              refreshedThisRun = true;
              input.logger.warn(`[job:${jobId}] stage=download_video refreshing expired provider URL`);
              checkpoint.completedTask = await input.videoAdapter.refreshCompletedTask(
                checkpoint.completedTask.providerTask.taskId,
                checkpoint.modelId,
                signal
              );
              checkpoint.usage = mergeProviderUsage(checkpoint.completedTask.usage, checkpoint.usage);
              return await downloadCheckpointVideo(input.videoAdapter, checkpoint, signal);
            }
            throw error;
          }
        }
      );
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
      checkpoint.videoBytes = downloaded.bytes;
      checkpoint.videoContentType = downloaded.contentType;
      if (downloaded.durationSeconds !== undefined) checkpoint.durationSeconds = downloaded.durationSeconds;
    }

    // Step 2 (Gemini): Extract thumbnail while videoBytes are still in memory, before freeing them after upload.
    if (extractsThumbnailFromVideo && !checkpoint.uploadedThumbnail && !checkpoint.thumbnailBytes) {
      const thumbnail = await runPostGenStage(
        { jobs, jobId, stage: 'extract_thumbnail', label: 'Extracting thumbnail', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        () => prepareCheckpointThumbnail(input.videoAdapter, checkpoint, signal)
      );
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
      checkpoint.thumbnailBytes = thumbnail.bytes;
      checkpoint.thumbnailContentType = thumbnail.contentType;
      checkpoint.thumbnailWidth = thumbnail.width;
      checkpoint.thumbnailHeight = thumbnail.height;
      checkpoint.thumbnailKey = createGenerationObjectKey(checkpoint.keyPrefix, jobId, `${checkpoint.generationId}_thumb`, thumbnail.contentType);
    }

    // Step 3: Upload video MP4 to storage (and release videoBytes immediately once uploaded).
    if (!checkpoint.uploadedVideo) {
      input.logger.info(`[job:${jobId}] storage-put-video key=${checkpoint.videoKey}`);
      const primary = await runPostGenStage(
        { jobs, jobId, stage: 'upload_video', label: 'Saving video', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        () => input.storage.putObject({ key: checkpoint.videoKey, body: checkpoint.videoBytes!, contentType: checkpoint.videoContentType ?? 'video/mp4', signal })
      );
      checkpoint.uploadedVideo = primary;
      checkpoint.videoBytes = undefined;
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
      jobs.patch(jobId, { recovery: buildRecoveryHint(checkpoint) });
    } else {
      checkpoint.videoBytes = undefined;
    }

    // Step 4 (BytePlus): Download thumbnail from provider URL if not yet downloaded/uploaded.
    if (!extractsThumbnailFromVideo && !checkpoint.uploadedThumbnail && !checkpoint.thumbnailBytes) {
      let refreshedThisRun = false;
      const thumbnail = await runPostGenStage(
        { jobs, jobId, stage: 'download_thumbnail', label: 'Downloading thumbnail', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        async () => {
          try {
            return await prepareCheckpointThumbnail(input.videoAdapter, checkpoint, signal);
          } catch (error) {
            if (isUrlExpiryHttpStatus(error) && !refreshedThisRun && input.videoAdapter.refreshCompletedTask) {
              refreshedThisRun = true;
              input.logger.warn(`[job:${jobId}] stage=download_thumbnail refreshing expired provider URL`);
              checkpoint.completedTask = await input.videoAdapter.refreshCompletedTask(
                checkpoint.completedTask.providerTask.taskId,
                checkpoint.modelId,
                signal
              );
              checkpoint.usage = mergeProviderUsage(checkpoint.completedTask.usage, checkpoint.usage);
              return await prepareCheckpointThumbnail(input.videoAdapter, checkpoint, signal);
            }
            throw error;
          }
        }
      );
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
      checkpoint.thumbnailBytes = thumbnail.bytes;
      checkpoint.thumbnailContentType = thumbnail.contentType;
      checkpoint.thumbnailWidth = thumbnail.width;
      checkpoint.thumbnailHeight = thumbnail.height;
      checkpoint.thumbnailKey = createGenerationObjectKey(checkpoint.keyPrefix, jobId, `${checkpoint.generationId}_thumb`, thumbnail.contentType);
    }

    // Step 5: Upload thumbnail to storage (preserving uploadedVideo on failure!).
    if (!checkpoint.uploadedThumbnail) {
      const thumbContentType = checkpoint.thumbnailContentType ?? 'image/jpeg';
      const thumbnailKey = checkpoint.thumbnailKey ?? createGenerationObjectKey(checkpoint.keyPrefix, jobId, `${checkpoint.generationId}_thumb`, thumbContentType);
      checkpoint.thumbnailKey = thumbnailKey;
      input.logger.info(`[job:${jobId}] storage-put-thumbnail key=${thumbnailKey}`);
      const thumbnail = await runPostGenStage(
        { jobs, jobId, stage: 'upload_thumbnail', label: 'Saving thumbnail', logger: input.logger, retryPolicy: input.retryPolicy, signal },
        () => input.storage.putObject({ key: thumbnailKey, body: checkpoint.thumbnailBytes!, contentType: thumbContentType, signal })
      );
      checkpoint.uploadedThumbnail = thumbnail;
      checkpoint.thumbnailBytes = undefined;
      if (isCancelled()) {
        await cleanupOnCancel();
        return;
      }
    } else {
      checkpoint.thumbnailBytes = undefined;
    }

    const primary = checkpoint.uploadedVideo!;
    const thumbnail = checkpoint.uploadedThumbnail!;
    const finalUsage = mergeProviderUsage(checkpoint.usage, jobs.get(jobId)?.usage);
    jobs.patch(jobId, {
      status: 'complete',
      progress: { label: 'Complete', percent: 100 },
      error: undefined,
      retryable: undefined,
      failedStage: undefined,
      recovery: undefined,
      checkpoint: undefined,
      resumableTask: undefined,
      providerTask: checkpoint.completedTask.providerTask,
      ...(finalUsage ? { usage: finalUsage } : {}),
      result: {
        media: {
          ...primary,
          kind: 'video',
          role: 'primary',
          durationSeconds: checkpoint.durationSeconds,
          thumbnail: {
            ...thumbnail,
            kind: 'image',
            role: 'thumbnail',
            width: checkpoint.thumbnailWidth,
            height: checkpoint.thumbnailHeight
          },
          providerTask: checkpoint.completedTask.providerTask
        },
        usage: finalUsage
      }
    });
    input.logger.info(`[job:${jobId}] complete videoKey=${primary.key} thumbnailKey=${thumbnail.key} size=${primary.size}`);
  } catch (error) {
    if (isCancelled()) {
      await cleanupOnCancel();
      return;
    }
    throw error;
  }
}

async function downloadCheckpointVideo(
  adapter: VideoGenerationAdapter,
  checkpoint: VideoJobCheckpoint,
  signal?: AbortSignal
): Promise<{ bytes: Buffer; contentType: 'video/mp4'; durationSeconds?: number }> {
  if (adapter.downloadVideo) return adapter.downloadVideo(checkpoint.completedTask, signal);
  if (checkpoint.completedTask.videoSource.kind === 'inline') {
    return {
      bytes: checkpoint.completedTask.videoSource.bytes,
      contentType: 'video/mp4',
      durationSeconds: checkpoint.durationSeconds
    };
  }
  throw new Error('Video adapter does not support downloading video URLs.');
}

async function prepareCheckpointThumbnail(
  adapter: VideoGenerationAdapter,
  checkpoint: VideoJobCheckpoint,
  signal?: AbortSignal
): Promise<{ bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number }> {
  if (adapter.prepareThumbnail) return adapter.prepareThumbnail(checkpoint.completedTask, checkpoint.videoBytes, signal);
  throw new Error('Video adapter does not support preparing thumbnails separately.');
}

async function runPostGenStage<T>(
  ctx: {
    jobs: JobStore;
    jobId: string;
    stage: PostGenerationStage;
    label: string;
    logger: Pick<Console, 'warn'>;
    retryPolicy: RetryPolicy;
    signal?: AbortSignal;
  },
  operation: () => Promise<T>
): Promise<T> {
  if (!ctx.jobs.get(ctx.jobId)?.cancelled && !ctx.signal?.aborted) {
    ctx.jobs.patch(ctx.jobId, { status: 'uploading', progress: { label: ctx.label } });
  }
  try {
    return await withRetry(() => operation(), {
      policy: ctx.retryPolicy,
      signal: ctx.signal,
      isRetryable: (error) => isRetryablePostGenError(error, ctx.signal),
      onRetry: ({ nextAttempt, maxAttempts, delayMs, error }) => {
        ctx.logger.warn(`[job:${ctx.jobId}] stage=${ctx.stage} retry=${nextAttempt}/${maxAttempts} delayMs=${delayMs} ${safeErrorMessage(error)}`);
        if (!ctx.jobs.get(ctx.jobId)?.cancelled && !ctx.signal?.aborted) {
          ctx.jobs.patch(ctx.jobId, {
            status: 'uploading',
            progress: { label: `${ctx.label} (retry ${nextAttempt}/${maxAttempts})` }
          });
        }
      }
    });
  } catch (error) {
    if (ctx.jobs.get(ctx.jobId)?.cancelled || ctx.signal?.aborted) throw error;
    throw new PostGenerationStageError(ctx.stage, error);
  }
}

async function cleanupUploadedMedia(storage: ObjectStorageAdapter, logger: Pick<Console, 'warn'>, jobId: string, keys: Array<string | undefined>): Promise<void> {
  for (const key of keys.filter((item): item is string => Boolean(item))) {
    if (storage.deleteObject) {
      try { await storage.deleteObject(key); } catch (cleanupError) { logger.warn(`[job:${jobId}] cleanup-failed key=${key} ${safeErrorMessage(cleanupError)}`); }
    } else {
      logger.warn(`[job:${jobId}] orphaned-upload key=${key}`);
    }
  }
}

function referenceAssetForProvider(reference: ReturnType<typeof validateGenerateRequest>['references'][number]) {
  if (reference.media.contentType.startsWith('image/')) return reference.media;
  if (reference.thumbnail?.contentType.startsWith('image/')) return { ...reference.thumbnail, role: 'thumbnail' as const };
  return reference.media;
}

async function lookupProviderUsageBestEffort(
  fetchUsage: ProviderUsageLookup,
  lookupId: string,
  logger: Pick<Console, 'warn'>,
  jobId: string,
  timeoutMs = 10_000
): Promise<GenerationUsage | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Usage lookup timed out.')), timeoutMs);
  try {
    const result = await fetchUsage(lookupId, controller.signal);
    return result.found ? result.usage : undefined;
  } catch (error) {
    logger.warn(`[job:${jobId}] failure-usage-lookup-failed ${safeErrorMessage(error)}`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function unwrapProviderFailure(error: unknown): unknown {
  return error instanceof PostGenerationStageError && error.causeError instanceof ProviderError
    ? error.causeError
    : error;
}

function resolveJobFailureMetadata(
  existing: JobRecord,
  error: unknown
): { providerTask?: GenerationProviderTask; usage?: GenerationUsage } {
  const errorTask = error instanceof ProviderError ? error.providerTask : undefined;
  const errorUsage = error instanceof ProviderError ? error.usage : undefined;
  const checkpointTask = existing.checkpoint?.modality === 'video' ? existing.checkpoint.completedTask.providerTask : undefined;
  return {
    providerTask: errorTask ?? checkpointTask ?? existing.providerTask ?? existing.recovery?.providerTask,
    usage: mergeProviderUsage(errorUsage, existing.usage ?? existing.checkpoint?.usage)
  };
}

async function failJobWithUsageLookup(input: {
  jobs: JobStore;
  jobId: string;
  modality: GenerationModality;
  error: unknown;
  fetchUsage?: ProviderUsageLookup;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}): Promise<void> {
  const { jobs, jobId, modality, error, fetchUsage, logger = console } = input;
  const existing = jobs.get(jobId);
  if (!existing || existing.cancelled || existing.status === 'cancelled') return;

  const effectiveError = unwrapProviderFailure(error);
  const { providerTask, usage: initialUsage } = resolveJobFailureMetadata(existing, effectiveError);
  let usage = initialUsage;

  const alreadyChecked = effectiveError instanceof ProviderError && Boolean(effectiveError.usageChecked);
  const lookupId = providerTask?.generationId ?? providerTask?.taskId;
  if (fetchUsage && lookupId && !alreadyChecked && needsUsageCostLookup(usage, { verifyZeroCost: true })) {
    const fetchedUsage = await lookupProviderUsageBestEffort(fetchUsage, lookupId, logger, jobId);
    if (fetchedUsage) {
      usage = mergeProviderUsage(fetchedUsage, usage);
    }
  }

  safeFailJob(jobs, jobId, modality, effectiveError, logger, { providerTask, usage });
}

function safeFailJob(
  jobs: JobStore,
  jobId: string,
  modality: GenerationModality,
  error: unknown,
  logger: Pick<Console, 'info' | 'warn' | 'error'> = console,
  resolved?: { providerTask?: GenerationProviderTask; usage?: GenerationUsage }
) {
  const existing = jobs.get(jobId);
  if (!existing || existing.cancelled || existing.status === 'cancelled') return;
  const effectiveError = unwrapProviderFailure(error);
  const { providerTask, usage } = resolved ?? resolveJobFailureMetadata(existing, effectiveError);

  if (effectiveError instanceof PostGenerationStageError && existing.checkpoint) {
    if (usage) existing.checkpoint.usage = usage;
    logger.error(`[job:${jobId}] failed stage=${effectiveError.stage} ${safeErrorMessage(effectiveError.causeError)}`);
    jobs.patch(jobId, {
      status: 'failed',
      progress: { label: stageFailureLabel(effectiveError.stage) },
      error: publicPostGenFailureMessage(effectiveError.stage, effectiveError.causeError),
      retryable: true,
      failedStage: effectiveError.stage,
      checkpoint: existing.checkpoint,
      recovery: buildRecoveryHint(existing.checkpoint),
      ...(providerTask ? { providerTask } : {}),
      ...(usage ? { usage } : {})
    });
    return;
  }
  logger.error(`[job:${jobId}] failed ${safeErrorMessage(effectiveError)}`);
  const label = generationProgressLabel(modality, 'failed');
  jobs.patch(jobId, {
    status: 'failed',
    progress: { label },
    error: publicFailureError(effectiveError, label),
    retryable: false,
    failedStage: undefined,
    recovery: undefined,
    checkpoint: undefined,
    resumableTask: undefined,
    ...(providerTask ? { providerTask } : {}),
    ...(usage ? { usage } : {})
  });
}

function buildRecoveryHint(checkpoint: VideoJobCheckpoint | ImageJobCheckpoint): JobRecoveryHint {
  if (checkpoint.modality === 'video') {
    return {
      modelId: checkpoint.modelId,
      generationId: checkpoint.generationId,
      providerTask: checkpoint.completedTask.providerTask,
      uploadedVideo: checkpoint.uploadedVideo,
      uploadedThumbnail: checkpoint.uploadedThumbnail
    };
  }
  return {
    modelId: checkpoint.modelId,
    generationId: checkpoint.generationId
  };
}

function safeValidateRecoveredAsset(asset: StoredMediaAsset | undefined, keyPrefix: string, expectedKind: 'video' | 'image'): StoredMediaAsset | undefined {
  try {
    return validateRecoveredAsset(asset, keyPrefix, expectedKind);
  } catch {
    return undefined;
  }
}

function validateRecoveredAsset(asset: StoredMediaAsset | undefined, keyPrefix: string, expectedKind: 'video' | 'image'): StoredMediaAsset | undefined {
  if (!asset) return undefined;
  if (typeof asset.key !== 'string' || typeof asset.contentType !== 'string') {
    throw new RequestValidationError('Invalid recovery media', 'Recovered media asset must include key and contentType.');
  }
  validateObjectKey(asset.key, keyPrefix);
  assertContentTypeMatchesKey(asset.key, asset.contentType, keyPrefix);
  if (expectedKind === 'video' && !isVideoContentType(asset.contentType)) {
    throw new RequestValidationError('Invalid recovery media', 'Recovered video asset must be video/mp4.');
  }
  if (expectedKind === 'image' && !isImageContentType(asset.contentType)) {
    throw new RequestValidationError('Invalid recovery media', 'Recovered thumbnail asset must be an image.');
  }
  return asset;
}

function sanitizeGenerationId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^[A-Za-z0-9_-]{4,64}$/.test(value) ? value : undefined;
}

function stageInProgressLabel(stage: PostGenerationStage | undefined, modality: GenerationModality): string {
  switch (stage) {
    case 'download_video': return 'Downloading video';
    case 'download_thumbnail': return 'Downloading thumbnail';
    case 'extract_thumbnail': return 'Extracting thumbnail';
    case 'upload_video': return 'Saving video';
    case 'upload_thumbnail': return 'Saving thumbnail';
    case 'download_image': return 'Downloading image';
    case 'upload_image': return 'Saving image';
    default: return generationProgressLabel(modality, 'saving');
  }
}

function stageFailureLabel(stage: PostGenerationStage): string {
  switch (stage) {
    case 'download_video': return 'Failed to download video';
    case 'download_thumbnail': return 'Failed to download thumbnail';
    case 'extract_thumbnail': return 'Failed to extract thumbnail';
    case 'upload_video': return 'Failed to save video';
    case 'upload_thumbnail': return 'Failed to save thumbnail';
    case 'download_image': return 'Failed to download image';
    case 'upload_image': return 'Failed to save image';
  }
}

function publicPostGenFailureMessage(stage: PostGenerationStage, error: unknown): string {
  const action = stageActionPhrase(stage);
  const suffix = 'Generation completed; you can retry the remaining step without regenerating.';
  if (error instanceof HttpStatusError) {
    return `${action} failed (HTTP ${error.status}). ${suffix}`;
  }
  if (error instanceof Error && /timed?\s*out/i.test(error.message)) {
    return `${action} timed out. ${suffix}`;
  }
  return `${action} failed after retries. ${suffix}`;
}

function stageActionPhrase(stage: PostGenerationStage): string {
  switch (stage) {
    case 'download_video': return 'Downloading the generated video';
    case 'download_thumbnail': return 'Downloading the video thumbnail';
    case 'extract_thumbnail': return 'Extracting the video thumbnail';
    case 'upload_video': return 'Saving the generated video to storage';
    case 'upload_thumbnail': return 'Saving the video thumbnail to storage';
    case 'download_image': return 'Downloading the generated image';
    case 'upload_image': return 'Saving the generated image to storage';
  }
}

function generationProgressLabel(modality: GenerationModality, phase: 'generating' | 'saving' | 'failed'): string {
  if (phase === 'failed') return `Failed to generate ${modality}`;
  return `${phase === 'generating' ? 'Generating' : 'Saving'} ${modality}`;
}

function respondKnownError(res: express.Response, error: unknown) {
  if (error instanceof RequestValidationError) return res.status(400).json(apiError(error.message, error.details, 'validation_error'));
  if (error instanceof ProviderConfigError) return res.status(500).json(apiError(error.message, error.details, 'provider_config_error'));
  if (error instanceof Error && (error.message === 'Invalid media key' || error.message === 'Unsupported image content type' || error.message === 'Unsupported media content type' || error.message === 'Media content type does not match object key')) return res.status(400).json(apiError('Invalid media request', error.message, 'validation_error'));
  res.status(500).json(apiError('Unexpected server error', safeErrorMessage(error)));
}

function publicFailureError(error: unknown, fallback: string): string {
  if (!(error instanceof ProviderError)) return fallback;
  return sanitizeProviderErrorMessage(error.publicMessage, fallback);
}

function safeErrorMessage(error: unknown): string {
  return describeError(error).replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/AWS4-HMAC-SHA256 Credential=\S+/gi, 'AWS4-HMAC-SHA256 Credential=[redacted]').slice(0, 800);
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = 'cause' in error && error.cause ? `; cause: ${describeError(error.cause)}` : '';
  return `${error.name}: ${error.message}${cause}`;
}

import { getConfiguredSecret, type OpenRouterConfig } from '../providerConfig.js';
import type { CatalogValue } from '../modelCatalog.js';
import type { GenerationProviderTask, GenerationUsage } from '../contracts.js';
import {
  DEFAULT_POLL_RETRY_POLICY,
  DEFAULT_POST_GEN_RETRY_POLICY,
  HttpStatusError,
  isRetryablePostGenError,
  isTransientError,
  isTransientHttpStatus,
  parseRetryAfterMs,
  withRetry,
  type RetryPolicy
} from '../retry.js';
import { redactProviderSecrets, sanitizeProviderErrorMessage } from './providerError.js';
import { mergeProviderUsage, needsUsageCostLookup, normalizeProviderUsage } from './usage.js';
import {
  VideoProviderError,
  type CompletedVideoTask,
  type VideoGenerationAdapter,
  type VideoGenerationInput,
  type VideoGenerationResult,
  type VideoReferenceInput
} from './videoAdapter.js';
import { extractVideoThumbnail, type VideoThumbnail } from './videoThumbnail.js';

const OPENROUTER_GENERATION_ID_RE = /^gen-[0-9A-Za-z_-]+$/;

export function isOpenRouterGenerationId(value: string): boolean {
  return value.length <= 128 && OPENROUTER_GENERATION_ID_RE.test(value);
}

export interface OpenRouterVideoAdapterOptions {
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  fetchTimeoutMs?: number;
  maxVideoBytes?: number;
  extractThumbnail?: (mp4Bytes: Buffer) => Promise<VideoThumbnail>;
  retryPolicy?: RetryPolicy;
  pollRetryPolicy?: RetryPolicy;
}

interface JobSnapshot {
  jobId?: string;
  generationId?: string;
  pollingUrl?: string;
  status?: string;
  unsignedUrls?: string[];
  signedUrls?: string[];
  durationSeconds?: number;
  usage?: GenerationUsage;
  errorMessage?: string;
}

const DEFAULTS: Required<OpenRouterVideoAdapterOptions> = {
  pollIntervalMs: 5_000,
  pollTimeoutMs: 15 * 60_000,
  fetchTimeoutMs: 2 * 60_000,
  maxVideoBytes: 500 * 1024 * 1024,
  extractThumbnail: extractVideoThumbnail,
  retryPolicy: DEFAULT_POST_GEN_RETRY_POLICY,
  pollRetryPolicy: DEFAULT_POLL_RETRY_POLICY
};

const MAX_CACHED_POLLING_URLS = 256;

/**
 * Standardized OpenRouter Video Generation API adapter (`/api/v1/videos`).
 * Works across any OpenRouter video model declared in `server/model-catalog.yaml`
 * (e.g., `meta/muse-video-2`, `alibaba/wan-3.0`, etc.): submit a job, poll the
 * returned regional `polling_url` until completion, download the MP4 output, and
 * extract a WebP thumbnail from its first frame server-side.
 */
export class OpenRouterVideoAdapter implements VideoGenerationAdapter {
  private readonly options: Required<OpenRouterVideoAdapterOptions>;
  private readonly pollingUrlByTaskId = new Map<string, string>();

  constructor(
    private readonly config: OpenRouterConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    options: OpenRouterVideoAdapterOptions = {}
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  async generate(input: VideoGenerationInput): Promise<VideoGenerationResult> {
    const task = await this.generateTask(input);
    const video = await withRetry(() => this.downloadVideo(task, input.signal), {
      policy: this.options.retryPolicy,
      signal: input.signal,
      isRetryable: (error) => isRetryablePostGenError(error, input.signal)
    });
    const thumbnail = await withRetry(() => this.prepareThumbnail(task, video.bytes), {
      policy: this.options.retryPolicy,
      signal: input.signal,
      isRetryable: (error) => isRetryablePostGenError(error, input.signal)
    });
    return {
      video,
      thumbnail,
      providerTask: task.providerTask,
      usage: task.usage
    };
  }

  async generateTask(input: VideoGenerationInput): Promise<CompletedVideoTask> {
    const createSnapshot = await this.createJob(input);
    const taskId = createSnapshot.jobId;
    if (!taskId) throw new Error('OpenRouter video response did not include a job id.');
    const pollingUrl = this.resolvePollingUrl(taskId, createSnapshot.pollingUrl);
    this.rememberPollingUrl(taskId, pollingUrl);
    input.onTaskCreated?.(taskId);

    if (isFailureStatus(createSnapshot.status)) {
      throw await this.buildFailureError(taskId, input.model.id, createSnapshot, input.signal);
    }

    const finalSnapshot = isSuccessfulStatus(createSnapshot.status) && this.pickDownloadUrl(taskId, createSnapshot)
      ? createSnapshot
      : await this.pollJob(taskId, input.model.id, pollingUrl, input.signal);

    const enrichedSnapshot = await this.enrichSnapshotUsage(taskId, finalSnapshot, input.signal);
    return this.completedTaskFromSnapshot(taskId, input.model.id, enrichedSnapshot);
  }

  async refreshCompletedTask(taskId: string, modelId: string, signal?: AbortSignal): Promise<CompletedVideoTask> {
    const pollingUrl = this.pollingUrlByTaskId.get(taskId) ?? this.defaultPollingUrl(taskId);
    const snapshot = await withRetry(() => this.retrieveJob(pollingUrl, signal), {
      policy: this.options.pollRetryPolicy,
      signal,
      isRetryable: (error) => isTransientError(error, signal)
    });
    if (isFailureStatus(snapshot.status)) {
      throw await this.buildFailureError(taskId, modelId, snapshot, signal);
    }
    if (!isSuccessfulStatus(snapshot.status)) {
      throw new Error(`OpenRouter video job ${taskId} is not complete (status: ${redactProviderSecrets(snapshot.status || 'unknown')}).`);
    }
    const enrichedSnapshot = await this.enrichSnapshotUsage(taskId, snapshot, signal);
    return this.completedTaskFromSnapshot(taskId, modelId, enrichedSnapshot);
  }

  /**
   * Look up actual billed usage/cost for an OpenRouter generation via
   * `GET /api/v1/generation?id=<id>`, falling back to `GET /api/v1/videos/<id>`
   * (and its resolved `generation_id`) for video job IDs when needed.
   */
  async fetchGenerationUsage(
    generationId: string,
    signal?: AbortSignal
  ): Promise<{ found: boolean; usage?: GenerationUsage }> {
    const genLookup = await this.queryGenerationEndpoint(generationId, signal);
    const isVideoJobId = generationId.startsWith('gen-vid-');
    if (genLookup.found && !needsUsageCostLookup(genLookup.usage, { verifyZeroCost: isVideoJobId })) {
      return genLookup;
    }
    if (isVideoJobId) {
      try {
        const pollingUrl = this.pollingUrlByTaskId.get(generationId) ?? this.defaultPollingUrl(generationId);
        const snapshot = await this.retrieveJob(pollingUrl, signal);
        let merged = mergeProviderUsage(genLookup.usage, snapshot.usage);
        if (
          snapshot.generationId
          && snapshot.generationId !== generationId
          && isOpenRouterGenerationId(snapshot.generationId)
          && needsUsageCostLookup(merged, { verifyZeroCost: true })
        ) {
          const byResolvedId = await this.queryGenerationEndpoint(snapshot.generationId, signal);
          if (byResolvedId.found && byResolvedId.usage) {
            merged = mergeProviderUsage(byResolvedId.usage, merged);
          }
        }
        if (merged) return { found: true, usage: merged };
      } catch (error) {
        if (signal?.aborted || isTransientError(error, signal)) throw error;
        // Video job may have expired from regional storage; preserve /api/v1/generation result if any.
      }
    }
    return genLookup;
  }

  async downloadVideo(
    task: CompletedVideoTask,
    signal?: AbortSignal
  ): Promise<{ bytes: Buffer; contentType: 'video/mp4'; durationSeconds?: number }> {
    if (task.videoSource.kind === 'inline') {
      return { bytes: task.videoSource.bytes, contentType: 'video/mp4', durationSeconds: task.durationSeconds };
    }
    const url = task.videoSource.url;
    const isAuthenticatedOpenRouterUrl = isTrustedOpenRouterVideoUrl(url, this.config.baseUrl);
    const headers = isAuthenticatedOpenRouterUrl ? this.authHeaders(false) : undefined;
    const redirect: RequestInit['redirect'] = isAuthenticatedOpenRouterUrl ? 'error' : 'follow';

    const downloaded = await this.downloadBoundedVideo(url, headers, redirect, signal);
    return {
      bytes: downloaded.bytes,
      contentType: 'video/mp4',
      durationSeconds: task.durationSeconds
    };
  }

  async prepareThumbnail(
    _task: CompletedVideoTask,
    videoBytes: Buffer | undefined
  ): Promise<{ bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number }> {
    if (!videoBytes) throw new Error('OpenRouter thumbnail extraction requires downloaded video bytes.');
    const thumbnail = await this.options.extractThumbnail(videoBytes);
    return { bytes: thumbnail.bytes, contentType: thumbnail.contentType, width: thumbnail.width, height: thumbnail.height };
  }

  private async buildFailureError(
    taskId: string,
    modelId: string,
    snapshot: JobSnapshot,
    signal?: AbortSignal
  ): Promise<VideoProviderError> {
    const enriched = await this.enrichSnapshotUsage(taskId, snapshot, signal, { verifyZeroCost: true });
    const message = sanitizeProviderErrorMessage(enriched.errorMessage || enriched.status || 'unknown failure', 'Video generation failed.');
    return new VideoProviderError(message, {
      usage: enriched.usage,
      providerTask: this.providerTaskFromSnapshot(taskId, modelId, enriched),
      usageChecked: true
    });
  }

  private async enrichSnapshotUsage(
    taskId: string,
    snapshot: JobSnapshot,
    signal?: AbortSignal,
    options: { verifyZeroCost?: boolean } = {}
  ): Promise<JobSnapshot> {
    if (!needsUsageCostLookup(snapshot.usage, options)) return snapshot;
    const lookupId = [snapshot.generationId, taskId].find((id): id is string => Boolean(id && isOpenRouterGenerationId(id)));
    if (!lookupId) return snapshot;
    try {
      const result = await withRetry(() => this.queryGenerationEndpoint(lookupId, signal), {
        policy: this.options.pollRetryPolicy,
        signal,
        isRetryable: (error) => isTransientError(error, signal)
      });
      if (!result.found || !result.usage) return snapshot;
      return { ...snapshot, usage: mergeProviderUsage(result.usage, snapshot.usage) };
    } catch {
      // Cost lookup is best-effort and must never mask the generation outcome.
      return snapshot;
    }
  }

  private async queryGenerationEndpoint(
    generationId: string,
    signal?: AbortSignal
  ): Promise<{ found: boolean; usage?: GenerationUsage }> {
    const result = await this.getJson(
      `${this.config.baseUrl}/api/v1/generation?id=${encodeURIComponent(generationId)}`,
      'OpenRouter generation cost lookup',
      signal,
      true
    );
    if (!result.found) return { found: false };
    const root = asRecord(result.data);
    const data = asRecord(root?.data) ?? root;
    return { found: true, usage: normalizeProviderUsage(data) };
  }

  private providerTaskFromSnapshot(
    taskId: string,
    modelId: string,
    snapshot: JobSnapshot,
    completedAt?: string
  ): GenerationProviderTask {
    return {
      provider: 'openrouter',
      taskId,
      modelId,
      ...(completedAt ? { completedAt } : {}),
      ...(snapshot.generationId ? { generationId: snapshot.generationId } : {})
    };
  }

  private completedTaskFromSnapshot(taskId: string, modelId: string, snapshot: JobSnapshot): CompletedVideoTask {
    const downloadUrl = this.pickDownloadUrl(taskId, snapshot) ?? this.defaultContentUrl(taskId);
    const providerTask = this.providerTaskFromSnapshot(taskId, modelId, snapshot, new Date().toISOString());
    return {
      providerTask,
      videoSource: { kind: 'url', url: downloadUrl },
      thumbnailSource: { kind: 'extract_from_video' },
      durationSeconds: snapshot.durationSeconds,
      usage: snapshot.usage
    };
  }

  private pickDownloadUrl(taskId: string, snapshot: JobSnapshot): string | undefined {
    const unsigned = snapshot.unsignedUrls?.find((url) => isTrustedOpenRouterVideoUrl(url, this.config.baseUrl));
    if (unsigned) return unsigned;
    const signed = snapshot.signedUrls?.find((url) => isSafeHttpUrl(url));
    if (signed) return signed;
    if (isSuccessfulStatus(snapshot.status)) return this.defaultContentUrl(taskId);
    return undefined;
  }

  private async createJob(input: VideoGenerationInput): Promise<JobSnapshot> {
    const body = buildCreateRequestBody(input);
    let response: Response;
    try {
      response = await this.fetchWithTimeout(
        `${this.config.baseUrl}/api/v1/videos`,
        {
          method: 'POST',
          headers: this.authHeaders(true),
          redirect: 'error',
          body: JSON.stringify(body)
        },
        'OpenRouter video job create timed out.',
        input.signal
      );
    } catch (error) {
      throw new Error(
        `OpenRouter video job create failed before HTTP response: ${safeNetworkError(error)}. Check providers.openrouter.baseUrl and network access.`,
        { cause: error }
      );
    }
    const parsed = await parseJson(response);
    if (!response.ok) {
      const errorSnapshot = jobSnapshot(parsed);
      const errorTaskId = errorSnapshot.jobId;
      const providerTask = errorTaskId
        ? this.providerTaskFromSnapshot(errorTaskId, input.model.id, errorSnapshot)
        : undefined;
      const lookupId = [errorSnapshot.generationId, errorTaskId].find((id): id is string => Boolean(id && isOpenRouterGenerationId(id)));
      const enriched = lookupId
        ? await this.enrichSnapshotUsage(lookupId, errorSnapshot, input.signal, { verifyZeroCost: true })
        : errorSnapshot;
      throw new VideoProviderError(safeProviderError(response.status, parsed), {
        usage: enriched.usage,
        providerTask,
        usageChecked: Boolean(lookupId)
      });
    }
    return jobSnapshot(parsed);
  }

  private async pollJob(taskId: string, modelId: string, initialPollingUrl: string, signal?: AbortSignal): Promise<JobSnapshot> {
    const deadline = Date.now() + this.options.pollTimeoutMs;
    let pollingUrl = initialPollingUrl;
    let last: JobSnapshot = { jobId: taskId };
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('OpenRouter video job polling cancelled.');
      await sleep(this.options.pollIntervalMs, signal);
      const snapshot = await withRetry(() => this.retrieveJob(pollingUrl, signal), {
        policy: this.options.pollRetryPolicy,
        signal,
        isRetryable: (error) => isTransientError(error, signal)
      });
      last = snapshot;
      if (snapshot.pollingUrl) {
        const nextUrl = this.resolvePollingUrl(taskId, snapshot.pollingUrl);
        pollingUrl = nextUrl;
        this.rememberPollingUrl(taskId, nextUrl);
      }
      if (isFailureStatus(snapshot.status)) {
        throw await this.buildFailureError(taskId, modelId, snapshot, signal);
      }
      if (isSuccessfulStatus(snapshot.status)) {
        return snapshot;
      }
    }
    throw new Error(`OpenRouter video job timed out after ${this.options.pollTimeoutMs}ms; last status: ${redactProviderSecrets(last.status || 'unknown')}.`);
  }

  private async retrieveJob(pollingUrl: string, signal?: AbortSignal): Promise<JobSnapshot> {
    const result = await this.getJson(pollingUrl, 'OpenRouter video job retrieve', signal, false);
    return jobSnapshot(result.data);
  }

  private async getJson(
    url: string,
    operation: string,
    signal: AbortSignal | undefined,
    allowNotFound: boolean
  ): Promise<{ found: boolean; data: unknown }> {
    const headers = this.authHeaders(false);
    let response: Response;
    try {
      response = await this.fetchWithTimeout(
        url,
        {
          method: 'GET',
          headers,
          redirect: 'error'
        },
        `${operation} timed out.`,
        signal
      );
    } catch (error) {
      throw new Error(`${operation} failed before HTTP response: ${safeNetworkError(error)}.`, { cause: error });
    }
    const parsed = await parseJson(response);
    if (allowNotFound && response.status === 404) return { found: false, data: null };
    if (!response.ok) {
      if (isTransientHttpStatus(response.status)) {
        throw new HttpStatusError(
          `${operation} failed (${response.status}).`,
          response.status,
          parseRetryAfterMs(response.headers.get('retry-after'))
        );
      }
      throw new VideoProviderError(safeProviderError(response.status, parsed), {
        usage: jobSnapshot(parsed).usage
      });
    }
    return { found: true, data: parsed };
  }

  private async downloadBoundedVideo(
    url: string,
    headers: Record<string, string> | undefined,
    redirect: RequestInit['redirect'],
    signal?: AbortSignal
  ): Promise<{ bytes: Buffer; contentType: 'video/mp4' }> {
    const message = 'OpenRouter video download timed out.';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(message)), this.options.fetchTimeoutMs);
    const abortFromParent = () => controller.abort(signal?.reason ?? new Error('OpenRouter video request cancelled.'));
    let response: Response;
    try {
      if (signal?.aborted) abortFromParent();
      else signal?.addEventListener('abort', abortFromParent, { once: true });
      response = await this.fetchImpl(url, { method: 'GET', headers, redirect, signal: controller.signal });
    } catch (error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
      if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') throw new Error(message);
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw new Error(`OpenRouter video download failed before HTTP response: ${safeNetworkError(error)}.`, { cause: error });
    }
    try {
      if (!response.ok) {
        throw new HttpStatusError(
          `OpenRouter video download failed (${response.status}).`,
          response.status,
          parseRetryAfterMs(response.headers.get('retry-after'))
        );
      }
      const rawContentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if (!rawContentType) throw new Error('OpenRouter video download did not include a content-type header.');
      const contentType = normalizeVideoContentType(rawContentType);
      const lengthHeader = response.headers.get('content-length');
      const declaredLength = lengthHeader ? Number(lengthHeader) : undefined;
      if (declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength > this.options.maxVideoBytes) {
        throw new Error('OpenRouter video download exceeded configured size limit.');
      }
      const bytes = await readBoundedBody(response, this.options.maxVideoBytes, controller.signal, message);
      return { bytes, contentType };
    } catch (error) {
      if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') throw new Error(message);
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
    }
  }

  private authHeaders(includeJsonContentType: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${getConfiguredSecret(this.config.apiKeyEnv, 'OpenRouter API key')}`,
      'X-Title': this.config.appName ?? 'Lucidio Studio'
    };
    if (this.config.siteUrl) headers['HTTP-Referer'] = this.config.siteUrl;
    if (includeJsonContentType) headers['Content-Type'] = 'application/json';
    return headers;
  }

  private resolvePollingUrl(taskId: string, candidate: string | undefined): string {
    if (candidate && isTrustedOpenRouterVideoUrl(candidate, this.config.baseUrl)) return candidate;
    return this.defaultPollingUrl(taskId);
  }

  private defaultPollingUrl(taskId: string): string {
    return `${this.config.baseUrl}/api/v1/videos/${encodeURIComponent(taskId)}`;
  }

  private defaultContentUrl(taskId: string): string {
    return `${this.config.baseUrl}/api/v1/videos/${encodeURIComponent(taskId)}/content?index=0`;
  }

  private rememberPollingUrl(taskId: string, pollingUrl: string): void {
    if (this.pollingUrlByTaskId.has(taskId)) this.pollingUrlByTaskId.delete(taskId);
    this.pollingUrlByTaskId.set(taskId, pollingUrl);
    if (this.pollingUrlByTaskId.size > MAX_CACHED_POLLING_URLS) {
      const oldest = this.pollingUrlByTaskId.keys().next().value;
      if (oldest !== undefined) this.pollingUrlByTaskId.delete(oldest);
    }
  }

  private async fetchWithTimeout(
    input: Parameters<typeof fetch>[0],
    init: RequestInit,
    message: string,
    signal?: AbortSignal
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(message)), this.options.fetchTimeoutMs);
    const abortFromParent = () => controller.abort(signal?.reason ?? new Error('OpenRouter video request cancelled.'));
    try {
      if (signal?.aborted) abortFromParent();
      else signal?.addEventListener('abort', abortFromParent, { once: true });
      return await this.fetchImpl(input, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') throw new Error(message);
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
    }
  }
}

export function buildCreateRequestBody(input: VideoGenerationInput): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.endpointId,
    prompt: input.prompt
  };
  const activeTask = typeof input.params.task === 'string' ? input.params.task : undefined;
  const omitted = new Set(activeTask ? input.model.capabilities.taskRules?.[activeTask]?.omitParameters ?? [] : []);
  if (input.params.omni_reference_task_type === 'edit' || input.params.omni_reference_task_type === 'extend') {
    omitted.add('ratio');
  }
  applyStandardParams(body, input.params, omitted);
  applyReferences(body, input.references);
  applyProviderPassthroughOptions(body, input.model, input.params, omitted);
  return body;
}

function applyStandardParams(
  body: Record<string, unknown>,
  params: Record<string, CatalogValue>,
  omitted: Set<string>
): void {
  if (!omitted.has('resolution') && typeof params.resolution === 'string') body.resolution = params.resolution;
  if (!omitted.has('ratio') && typeof params.ratio === 'string' && params.ratio !== 'adaptive') {
    body.aspect_ratio = params.ratio;
  }
  if (!omitted.has('duration') && typeof params.duration === 'number') body.duration = params.duration;
  if (!omitted.has('generate_audio') && typeof params.generate_audio === 'boolean') body.generate_audio = params.generate_audio;
  if (!omitted.has('seed') && typeof params.seed === 'number') body.seed = params.seed;
  if (typeof params.task === 'string') body.task = params.task;
  if (!omitted.has('quality') && typeof params.quality === 'string') body.quality = params.quality;
}

function applyProviderPassthroughOptions(
  body: Record<string, unknown>,
  model: VideoGenerationInput['model'],
  params: Record<string, CatalogValue>,
  omitted: Set<string>
): void {
  const options: Record<string, Record<string, unknown>> = {};
  for (const param of model.parameters) {
    const passthrough = param.passthrough;
    if (!passthrough || omitted.has(param.name)) continue;
    const rawValue = params[param.name];
    if (rawValue === undefined) continue;
    const value = typeof rawValue === 'string' ? rawValue.trim() : rawValue;
    if (typeof value === 'string' && value === '') continue;
    if (!passthrough.sendDefault && param.default !== undefined && value === param.default) continue;

    for (const providerSlug of passthrough.providers) {
      const bucket = (options[providerSlug] ??= {});
      if (passthrough.nestedKey) {
        const nested = (bucket[passthrough.nestedKey] as Record<string, unknown> | undefined) ?? {};
        nested[passthrough.key] = value;
        bucket[passthrough.nestedKey] = nested;
      } else {
        bucket[passthrough.key] = value;
      }
    }
  }

  if (Object.keys(options).length > 0) {
    body.provider = { options };
  }
}

function applyReferences(body: Record<string, unknown>, references: VideoReferenceInput[]): void {
  const frameImages: Array<Record<string, unknown>> = [];
  const inputReferences: Array<Record<string, unknown>> = [];

  for (const reference of references) {
    if (reference.intent === 'first_frame' || reference.intent === 'last_frame') {
      frameImages.push({
        type: 'image_url',
        image_url: { url: reference.url },
        frame_type: reference.intent
      });
    } else if (reference.intent === 'image_reference') {
      inputReferences.push({
        type: 'image_url',
        image_url: { url: reference.url }
      });
    } else if (reference.intent === 'source_video') {
      inputReferences.push({
        type: 'video_url',
        video_url: { url: reference.url }
      });
    } else if (reference.intent === 'audio_reference') {
      inputReferences.push({
        type: 'audio_url',
        audio_url: { url: reference.url }
      });
    }
  }

  if (frameImages.length) body.frame_images = frameImages;
  if (inputReferences.length) body.input_references = inputReferences;
}

function isTrustedOpenRouterVideoUrl(candidate: string, baseUrl: string): boolean {
  try {
    const parsed = new URL(candidate);
    const base = new URL(baseUrl);
    const protocolOk = parsed.protocol === base.protocol || parsed.protocol === 'https:';
    if (!protocolOk) return false;
    const hostOk = parsed.hostname === base.hostname || parsed.hostname.endsWith(`.${base.hostname}`);
    if (!hostOk) return false;
    if (base.port && parsed.port !== base.port) return false;
    return parsed.pathname.startsWith('/api/v1/videos/');
  } catch {
    return false;
  }
}

function isSafeHttpUrl(candidate: string): boolean {
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

async function parseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function jobSnapshot(value: unknown): JobSnapshot {
  const root = asRecord(value);
  const output = asRecord(root?.output);
  const status = stringField(root, ['status', 'state']);
  const errorMessage = extractOpenRouterErrorMessage(root)
    ?? (isFailureStatus(status) ? stringField(root, ['status_detail', 'statusDetail']) : undefined);
  return {
    jobId: stringField(root, ['id', 'generation_id', 'job_id']),
    generationId: stringField(root, ['generation_id', 'generationId']),
    pollingUrl: stringField(root, ['polling_url', 'pollingUrl']),
    status,
    unsignedUrls: stringArrayField(root, ['unsigned_urls', 'unsignedUrls']),
    signedUrls: stringArrayField(root, ['urls']),
    durationSeconds: numberField(output, ['duration', 'duration_seconds', 'durationSeconds']) ?? numberField(root, ['duration', 'duration_seconds']),
    usage: normalizeProviderUsage(root?.usage),
    errorMessage
  };
}

function isSuccessfulStatus(status: string | undefined): boolean {
  return ['completed', 'complete', 'succeeded', 'success', 'done'].includes(status?.toLowerCase() ?? '');
}

function isFailureStatus(status: string | undefined): boolean {
  return ['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status?.toLowerCase() ?? '');
}

function normalizeVideoContentType(value: string): 'video/mp4' {
  if (value === 'video/mp4' || value === 'application/octet-stream') return 'video/mp4';
  throw new Error(`OpenRouter video output content type was ${value}, expected video/mp4.`);
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
  timeoutMessage: string
): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let rejectAbort: ((error: Error) => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
  const abortRead = () => {
    void reader.cancel(signal.reason ?? timeoutMessage).catch(() => undefined);
    rejectAbort?.(signal.reason instanceof Error ? signal.reason : new Error(timeoutMessage));
  };
  try {
    if (signal.aborted) abortRead();
    else signal.addEventListener('abort', abortRead, { once: true });
    while (true) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(timeoutMessage);
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > maxBytes) {
        await reader.cancel('OpenRouter video download exceeded configured size limit.').catch(() => undefined);
        throw new Error('OpenRouter video download exceeded configured size limit.');
      }
      chunks.push(chunk);
    }
  } finally {
    signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringField(record: Record<string, unknown> | undefined, keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    if (typeof record[key] === 'string' && (record[key] as string).trim()) return record[key] as string;
  }
  return undefined;
}

function stringArrayField(record: Record<string, unknown> | undefined, keys: string[]): string[] | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      const strings = value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
      if (strings.length) return strings;
    }
  }
  return undefined;
}

function numberField(record: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    if (typeof record[key] === 'number' && Number.isFinite(record[key])) return record[key] as number;
  }
  return undefined;
}

function extractRawProviderError(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = asRecord(JSON.parse(trimmed));
      const nested = stringField(asRecord(parsed?.error), ['message', 'detail'])
        ?? stringField(parsed, ['message', 'detail', 'error_message', 'error']);
      if (nested) return nested;
    } catch {
      // Fall through to plain text raw error.
    }
  }
  return trimmed;
}

function extractOpenRouterErrorMessage(record: Record<string, unknown> | undefined): string | undefined {
  if (!record) return undefined;
  const errorValue = record.error;
  if (typeof errorValue === 'string' && errorValue.trim()) return errorValue;
  const errorRecord = asRecord(errorValue);
  const message = stringField(errorRecord, ['message']);
  const rawDetail = extractRawProviderError(stringField(asRecord(errorRecord?.metadata), ['raw']));
  if (rawDetail && (!message || /^provider returned error\.?$/i.test(message.trim()))) {
    return rawDetail;
  }
  return message ?? rawDetail ?? stringField(record, ['error_message', 'message']);
}

function safeProviderError(status: number, parsed: unknown): string {
  const record = asRecord(parsed);
  const message = extractOpenRouterErrorMessage(record)
    ?? `OpenRouter video generation failed (${status}).`;
  return sanitizeProviderErrorMessage(message, 'Video generation failed.');
}

function safeNetworkError(error: unknown): string {
  return redactProviderSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('OpenRouter video job polling cancelled.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('OpenRouter video job polling cancelled.')); }, { once: true });
  });
}

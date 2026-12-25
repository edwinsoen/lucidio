import type { GeminiConfig } from '../providerConfig.js';
import type { CatalogValue } from '../modelCatalog.js';
import type { GenerationUsage } from '../contracts.js';
import {
  DEFAULT_CONNECT_RETRY_POLICY,
  DEFAULT_POLL_RETRY_POLICY,
  DEFAULT_POST_GEN_RETRY_POLICY,
  HttpStatusError,
  isPreConnectError,
  isRetryablePostGenError,
  isTransientError,
  isTransientHttpStatus,
  parseRetryAfterMs,
  withRetry,
  type RetryPolicy
} from '../retry.js';
import { normalizeProviderUsage } from './usage.js';
import {
  VideoProviderError,
  type CompletedVideoTask,
  type VideoGenerationAdapter,
  type VideoGenerationInput,
  type VideoGenerationResult,
  type VideoReferenceInput
} from './videoAdapter.js';
import { extractVideoThumbnail, type VideoThumbnail } from './videoThumbnail.js';
import {
  GEMINI_API_KEY_HEADER, asRecord, downloadBounded, fetchInlineData, geminiAuthHeaders, geminiFetch,
  numberField, parseJson, safeNetworkError, safeProviderError, safeProviderErrorMessage,
  sleep, stringField
} from './geminiShared.js';
import { getConfiguredSecret } from '../providerConfig.js';

interface GeminiVeoAdapterOptions {
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  maxVideoBytes?: number;
  extractThumbnail?: (mp4Bytes: Buffer) => Promise<VideoThumbnail>;
  retryPolicy?: RetryPolicy;
  pollRetryPolicy?: RetryPolicy;
  connectRetryPolicy?: RetryPolicy;
}

const DEFAULTS: Required<GeminiVeoAdapterOptions> = {
  pollIntervalMs: 5_000,
  pollTimeoutMs: 10 * 60_000,
  maxVideoBytes: 500 * 1024 * 1024,
  extractThumbnail: extractVideoThumbnail,
  retryPolicy: DEFAULT_POST_GEN_RETRY_POLICY,
  pollRetryPolicy: DEFAULT_POLL_RETRY_POLICY,
  connectRetryPolicy: DEFAULT_CONNECT_RETRY_POLICY
};
const VEO_DURATIONS = [4, 6, 8];

interface OperationSnapshot {
  name?: string;
  done?: boolean;
  videoUri?: string;
  videoBytes?: string;
  durationSeconds?: number;
  usage?: GenerationUsage;
  errorMessage?: string;
}

/**
 * Veo video generation via the Gemini `:predictLongRunning` API: submit an
 * operation, poll until done, then download the resulting MP4 and derive a
 * thumbnail from its first frame (Veo returns no thumbnail image).
 */
export class GeminiVeoAdapter implements VideoGenerationAdapter {
  private readonly options: Required<GeminiVeoAdapterOptions>;

  constructor(private readonly config: GeminiConfig, private readonly fetchImpl: typeof fetch = fetch, options: GeminiVeoAdapterOptions = {}) {
    this.options = { ...DEFAULTS, ...options };
  }

  async generate(input: VideoGenerationInput): Promise<VideoGenerationResult> {
    const task = await this.generateTask(input);
    const video = await withRetry(() => this.downloadVideo(task, input.signal), {
      policy: this.options.retryPolicy,
      signal: input.signal,
      isRetryable: (error) => isRetryablePostGenError(error, input.signal)
    });
    const thumbnail = await withRetry(() => this.prepareThumbnail(task, video.bytes, input.signal), {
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
    const operationName = await this.createOperation(input);
    input.onTaskCreated?.(operationName);
    const snapshot = await this.pollOperation(operationName, input.model.id, input.signal);
    return this.completedTaskFromSnapshot(operationName, input.model.id, snapshot);
  }

  async resumeTask(taskId: string, modelId: string, signal?: AbortSignal): Promise<CompletedVideoTask> {
    const initial = await withRetry(() => this.retrieveOperation(taskId, signal), {
      policy: this.options.pollRetryPolicy,
      signal,
      isRetryable: (error) => isTransientError(error, signal)
    });
    if (initial.errorMessage) {
      throw new VideoProviderError(safeProviderErrorMessage(initial.errorMessage), {
        usage: initial.usage,
        providerTask: { provider: 'gemini', taskId, modelId }
      });
    }
    const finalSnapshot = initial.done ? initial : await this.pollOperation(taskId, modelId, signal);
    return this.completedTaskFromSnapshot(taskId, modelId, finalSnapshot);
  }

  async refreshCompletedTask(taskId: string, modelId: string, signal?: AbortSignal): Promise<CompletedVideoTask> {
    const snapshot = await withRetry(() => this.retrieveOperation(taskId, signal), {
      policy: this.options.pollRetryPolicy,
      signal,
      isRetryable: (error) => isTransientError(error, signal)
    });
    if (snapshot.errorMessage) {
      throw new VideoProviderError(safeProviderErrorMessage(snapshot.errorMessage), {
        usage: snapshot.usage,
        providerTask: { provider: 'gemini', taskId, modelId }
      });
    }
    if (!snapshot.done) throw new Error(`Veo operation ${taskId} is not complete.`);
    return this.completedTaskFromSnapshot(taskId, modelId, snapshot);
  }

  async downloadVideo(task: CompletedVideoTask, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: 'video/mp4'; durationSeconds?: number }> {
    if (task.videoSource.kind === 'inline') {
      return { bytes: task.videoSource.bytes, contentType: 'video/mp4', durationSeconds: task.durationSeconds };
    }
    const downloaded = await downloadBounded(this.fetchImpl, task.videoSource.url, this.downloadHeaders(), 'video', this.options.maxVideoBytes, signal);
    return { bytes: downloaded.bytes, contentType: 'video/mp4', durationSeconds: task.durationSeconds };
  }

  async prepareThumbnail(
    _task: CompletedVideoTask,
    videoBytes: Buffer | undefined,
    _signal?: AbortSignal
  ): Promise<{ bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number }> {
    if (!videoBytes) throw new Error('Veo thumbnail extraction requires downloaded video bytes.');
    const thumbnail = await this.options.extractThumbnail(videoBytes);
    return { bytes: thumbnail.bytes, contentType: thumbnail.contentType, width: thumbnail.width, height: thumbnail.height };
  }

  private completedTaskFromSnapshot(operationName: string, modelId: string, snapshot: OperationSnapshot): CompletedVideoTask {
    let videoSource: CompletedVideoTask['videoSource'];
    if (snapshot.videoBytes) {
      videoSource = { kind: 'inline', bytes: Buffer.from(snapshot.videoBytes, 'base64'), contentType: 'video/mp4' };
    } else if (snapshot.videoUri) {
      videoSource = { kind: 'url', url: snapshot.videoUri };
    } else {
      throw new Error('Veo operation completed without a video URI or inline video bytes.');
    }
    return {
      providerTask: { provider: 'gemini', taskId: operationName, modelId, completedAt: new Date().toISOString() },
      videoSource,
      thumbnailSource: { kind: 'extract_from_video' },
      durationSeconds: snapshot.durationSeconds,
      usage: snapshot.usage
    };
  }

  private async createOperation(input: VideoGenerationInput): Promise<string> {
    const instance = await this.buildInstance(input);
    const body = { instances: [instance], parameters: buildParameters(input.params) };
    let response: Response;
    try {
      response = await withRetry(
        () => geminiFetch(this.fetchImpl, `${this.config.baseUrl}/v1beta/models/${encodeURIComponent(input.endpointId)}:predictLongRunning`, {
          method: 'POST',
          headers: geminiAuthHeaders(this.config),
          body: JSON.stringify(body)
        }, 'Veo operation create timed out.', input.signal),
        {
          policy: this.options.connectRetryPolicy,
          signal: input.signal,
          isRetryable: (error) => isPreConnectError(error, input.signal)
        }
      );
    } catch (error) {
      throw new Error(`Veo operation create failed before HTTP response: ${safeNetworkError(error)}. Check providers.gemini.baseUrl and network access.`, { cause: error });
    }
    const parsed = await parseJson(response);
    if (!response.ok) {
      const snapshot = operationSnapshot(parsed);
      throw new VideoProviderError(safeProviderError(response.status, parsed), { usage: snapshot.usage });
    }
    const name = stringField(asRecord(parsed), ['name']);
    if (!name) throw new Error('Veo predictLongRunning response did not include an operation name.');
    return name;
  }

  private async pollOperation(operationName: string, modelId: string, signal?: AbortSignal): Promise<OperationSnapshot> {
    const deadline = Date.now() + this.options.pollTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Veo operation polling cancelled.');
      await sleep(this.options.pollIntervalMs, signal);
      const snapshot = await withRetry(() => this.retrieveOperation(operationName, signal), {
        policy: this.options.pollRetryPolicy,
        signal,
        isRetryable: (error) => isTransientError(error, signal)
      });
      if (snapshot.errorMessage) {
        throw new VideoProviderError(safeProviderErrorMessage(snapshot.errorMessage), {
          usage: snapshot.usage,
          providerTask: { provider: 'gemini', taskId: operationName, modelId }
        });
      }
      if (snapshot.done) {
        if (!snapshot.videoUri && !snapshot.videoBytes) throw new Error('Veo operation reported done without a video result.');
        return snapshot;
      }
    }
    throw new Error(`Veo operation timed out after ${this.options.pollTimeoutMs}ms.`);
  }

  private async retrieveOperation(operationName: string, signal?: AbortSignal): Promise<OperationSnapshot> {
    let response: Response;
    try {
      response = await geminiFetch(this.fetchImpl, `${this.config.baseUrl}/v1beta/${operationName}`, {
        method: 'GET',
        headers: geminiAuthHeaders(this.config)
      }, 'Veo operation retrieve timed out.', signal);
    } catch (error) {
      throw new Error(`Veo operation retrieve failed before HTTP response: ${safeNetworkError(error)}.`, { cause: error });
    }
    const parsed = await parseJson(response);
    if (!response.ok) {
      const message = safeProviderError(response.status, parsed);
      if (isTransientHttpStatus(response.status)) {
        throw new HttpStatusError(message, response.status, parseRetryAfterMs(response.headers.get('retry-after')));
      }
      const snapshot = operationSnapshot(parsed);
      throw new VideoProviderError(message, { usage: snapshot.usage });
    }
    return operationSnapshot(parsed);
  }

  private async buildInstance(input: VideoGenerationInput): Promise<Record<string, unknown>> {
    const instance: Record<string, unknown> = { prompt: input.prompt };
    const referenceImages: Array<Record<string, unknown>> = [];
    for (const reference of input.references) {
      const inline = await this.referenceInline(reference, input.signal);
      if (!inline) continue;
      if (reference.intent === 'first_frame') instance.image = { inlineData: inline };
      else if (reference.intent === 'last_frame') instance.lastFrame = { inlineData: inline };
      else referenceImages.push({ image: { inlineData: inline }, referenceType: 'asset' });
    }
    if (referenceImages.length) instance.referenceImages = referenceImages;
    return instance;
  }

  private async referenceInline(reference: VideoReferenceInput, signal?: AbortSignal): Promise<{ mimeType: string; data: string } | undefined> {
    if (!reference.contentType.startsWith('image/')) return undefined;
    return withRetry(() => fetchInlineData(this.fetchImpl, reference.url, undefined, signal), {
      policy: this.options.pollRetryPolicy,
      signal,
      isRetryable: (error) => isTransientError(error, signal)
    });
  }

  private downloadHeaders(): Record<string, string> {
    return { [GEMINI_API_KEY_HEADER]: getConfiguredSecret(this.config.apiKeyEnv, 'Gemini API key') };
  }
}

function buildParameters(params: Record<string, CatalogValue>): Record<string, unknown> {
  const out: Record<string, unknown> = { numberOfVideos: 1 };
  if (typeof params.resolution === 'string') out.resolution = params.resolution;
  if (typeof params.ratio === 'string') out.aspectRatio = params.ratio;
  if (typeof params.duration === 'number') out.durationSeconds = coerceDuration(params.duration);
  if (typeof params.generate_audio === 'boolean') out.generateAudio = params.generate_audio;
  if (typeof params.person_generation === 'string') out.personGeneration = params.person_generation;
  if (typeof params.negative_prompt === 'string' && params.negative_prompt.trim()) out.negativePrompt = params.negative_prompt;
  return out;
}

function coerceDuration(value: number): number {
  return VEO_DURATIONS.reduce((best, option) => Math.abs(option - value) < Math.abs(best - value) ? option : best, VEO_DURATIONS[0]);
}

function operationSnapshot(value: unknown): OperationSnapshot {
  const root = asRecord(value);
  const response = asRecord(root?.response);
  const generateVideoResponse = asRecord(response?.generateVideoResponse);
  const samples = firstArray(response?.generatedSamples) ?? firstArray(response?.videos) ?? firstArray(response?.generateVideoResponse) ?? firstArray(generateVideoResponse?.generatedSamples);
  const sample = asRecord(samples?.[0]) ?? asRecord(response?.video) ?? response;
  const video = asRecord(sample?.video) ?? sample;
  const errorRecord = asRecord(root?.error);
  const videoUri = stringField(video, ['uri', 'url', 'video_uri', 'videoUri']);
  const videoBytes = stringField(video, ['bytesBase64Encoded', 'videoBytes', 'data']);
  const raiReasons = !videoUri && !videoBytes
    ? (stringArray(generateVideoResponse?.raiMediaFilteredReasons) ?? stringArray(response?.raiMediaFilteredReasons))
    : undefined;
  return {
    name: stringField(root, ['name']),
    done: root?.done === true,
    videoUri,
    videoBytes,
    durationSeconds: numberField(video, ['durationSeconds', 'duration_seconds', 'duration']),
    usage: normalizeProviderUsage(response?.usageMetadata) ?? normalizeProviderUsage(response?.usage) ?? normalizeProviderUsage(root?.metadata),
    errorMessage: stringField(errorRecord, ['message']) ?? stringField(response, ['error']) ?? raiReasons?.[0]
  };
}

function firstArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
  return strings.length ? strings : undefined;
}

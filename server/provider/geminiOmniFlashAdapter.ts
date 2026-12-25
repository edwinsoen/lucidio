import type { GeminiConfig } from '../providerConfig.js';
import { getConfiguredSecret } from '../providerConfig.js';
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
  isFailureStatus, parseJson, safeNetworkError, safeProviderError,
  safeProviderErrorMessage, sleep, stringField
} from './geminiShared.js';

interface GeminiOmniFlashAdapterOptions {
  createTimeoutMs?: number;
  filePollIntervalMs?: number;
  filePollTimeoutMs?: number;
  maxVideoBytes?: number;
  extractThumbnail?: (mp4Bytes: Buffer) => Promise<VideoThumbnail>;
  retryPolicy?: RetryPolicy;
  pollRetryPolicy?: RetryPolicy;
  connectRetryPolicy?: RetryPolicy;
}

const DEFAULTS: Required<GeminiOmniFlashAdapterOptions> = {
  createTimeoutMs: 6 * 60_000,
  filePollIntervalMs: 3_000,
  filePollTimeoutMs: 5 * 60_000,
  maxVideoBytes: 500 * 1024 * 1024,
  extractThumbnail: extractVideoThumbnail,
  retryPolicy: DEFAULT_POST_GEN_RETRY_POLICY,
  pollRetryPolicy: DEFAULT_POLL_RETRY_POLICY,
  connectRetryPolicy: DEFAULT_CONNECT_RETRY_POLICY
};

interface OmniSnapshot {
  interactionId?: string;
  status?: string;
  videoData?: string;
  videoUri?: string;
  usage?: GenerationUsage;
  errorMessage?: string;
}

/**
 * Gemini Omni Flash video generation via the Interactions API
 * (POST /v1beta/interactions).
 *
 * NOTE: Omni Flash is a public-preview model. The interaction call is synchronous
 * (it blocks until status `completed` and returns the video in a `model_output`
 * step). `response_format` for video accepts only `type`, `aspect_ratio`, and
 * `delivery` — resolution/duration are not client-controllable. With
 * `delivery: "uri"` (used here so videos >4MB are supported) the video is a Files
 * API reference that must reach state `ACTIVE` before it can be downloaded.
 */
export class GeminiOmniFlashAdapter implements VideoGenerationAdapter {
  private readonly options: Required<GeminiOmniFlashAdapterOptions>;

  constructor(private readonly config: GeminiConfig, private readonly fetchImpl: typeof fetch = fetch, options: GeminiOmniFlashAdapterOptions = {}) {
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
    const snapshot = await this.createInteraction(input);
    if (snapshot.interactionId) input.onTaskCreated?.(snapshot.interactionId);
    if (isFailureStatus(snapshot.status) || snapshot.errorMessage) {
      throw new VideoProviderError(safeProviderErrorMessage(snapshot.errorMessage || snapshot.status || 'unknown failure'), {
        usage: snapshot.usage,
        ...(snapshot.interactionId ? { providerTask: { provider: 'gemini', taskId: snapshot.interactionId, modelId: input.model.id } } : {})
      });
    }

    let videoSource: CompletedVideoTask['videoSource'];
    if (snapshot.videoData) {
      videoSource = { kind: 'inline', bytes: Buffer.from(snapshot.videoData, 'base64'), contentType: 'video/mp4' };
    } else if (snapshot.videoUri) {
      videoSource = { kind: 'url', url: snapshot.videoUri, waitForFileId: extractFileId(snapshot.videoUri) };
    } else {
      throw new Error('Omni Flash interaction completed without a video result.');
    }

    return {
      providerTask: { provider: 'gemini', taskId: snapshot.interactionId ?? input.model.id, modelId: input.model.id, completedAt: new Date().toISOString() },
      videoSource,
      thumbnailSource: { kind: 'extract_from_video' },
      usage: snapshot.usage
    };
  }

  async downloadVideo(task: CompletedVideoTask, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: 'video/mp4' }> {
    if (task.videoSource.kind === 'inline') {
      return { bytes: task.videoSource.bytes, contentType: 'video/mp4' };
    }
    const fileId = task.videoSource.waitForFileId;
    if (fileId) {
      await this.waitForFileActive(fileId, signal);
      task.videoSource.waitForFileId = undefined;
    }
    const { bytes } = await downloadBounded(this.fetchImpl, task.videoSource.url, this.downloadHeaders(), 'video', this.options.maxVideoBytes, signal);
    return { bytes, contentType: 'video/mp4' };
  }

  async prepareThumbnail(
    _task: CompletedVideoTask,
    videoBytes: Buffer | undefined,
    _signal?: AbortSignal
  ): Promise<{ bytes: Buffer; contentType: 'image/jpeg' | 'image/png' | 'image/webp'; width?: number; height?: number }> {
    if (!videoBytes) throw new Error('Omni Flash thumbnail extraction requires downloaded video bytes.');
    const thumbnail = await this.options.extractThumbnail(videoBytes);
    return { bytes: thumbnail.bytes, contentType: thumbnail.contentType, width: thumbnail.width, height: thumbnail.height };
  }

  private async createInteraction(input: VideoGenerationInput): Promise<OmniSnapshot> {
    // Docs place image parts before the text prompt for image-to-video.
    const imageParts: Array<Record<string, unknown>> = [];
    let hasImageInput = false;
    for (const reference of input.references) {
      const inline = await this.referenceInline(reference, input.signal);
      if (inline) {
        imageParts.push({ type: 'image', mime_type: inline.mimeType, data: inline.data });
        hasImageInput = true;
      }
    }
    const body: Record<string, unknown> = {
      model: input.endpointId,
      input: [...imageParts, { type: 'text', text: input.prompt }],
      response_format: stripUndefined({ type: 'video', aspect_ratio: aspectRatio(input), delivery: 'uri' })
    };
    if (hasImageInput) body.generation_config = { video_config: { task: 'image_to_video' } };

    let response: Response;
    try {
      response = await withRetry(
        () => geminiFetch(this.fetchImpl, `${this.config.baseUrl}/v1beta/interactions`, {
          method: 'POST',
          headers: geminiAuthHeaders(this.config),
          body: JSON.stringify(body)
        }, 'Omni Flash interaction timed out.', input.signal, this.options.createTimeoutMs),
        {
          policy: this.options.connectRetryPolicy,
          signal: input.signal,
          isRetryable: (error) => isPreConnectError(error, input.signal)
        }
      );
    } catch (error) {
      throw new Error(`Omni Flash interaction failed before HTTP response: ${safeNetworkError(error)}. Check providers.gemini.baseUrl and network access.`, { cause: error });
    }
    const parsed = await parseJson(response);
    if (!response.ok) {
      const snapshot = omniSnapshot(parsed);
      throw new VideoProviderError(safeProviderError(response.status, parsed), { usage: snapshot.usage });
    }
    return omniSnapshot(parsed);
  }

  private async waitForFileActive(fileId: string, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + this.options.filePollTimeoutMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('Omni Flash file activation cancelled.');
      const state = await withRetry(() => this.retrieveFileState(fileId, signal), {
        policy: this.options.pollRetryPolicy,
        signal,
        isRetryable: (error) => isTransientError(error, signal)
      });
      if (state === 'ACTIVE') return;
      if (state === 'FAILED') throw new VideoProviderError('Omni Flash video file processing failed.');
      await sleep(this.options.filePollIntervalMs, signal);
    }
    throw new Error(`Omni Flash video file did not become ACTIVE within ${this.options.filePollTimeoutMs}ms.`);
  }

  private async retrieveFileState(fileId: string, signal?: AbortSignal): Promise<string | undefined> {
    let response: Response;
    try {
      response = await geminiFetch(this.fetchImpl, `${this.config.baseUrl}/v1beta/files/${encodeURIComponent(fileId)}`, {
        method: 'GET',
        headers: this.downloadHeaders()
      }, 'Omni Flash file status timed out.', signal);
    } catch (error) {
      throw new Error(`Omni Flash file status failed before HTTP response: ${safeNetworkError(error)}.`, { cause: error });
    }
    const parsed = await parseJson(response);
    if (!response.ok) {
      const message = safeProviderError(response.status, parsed);
      if (isTransientHttpStatus(response.status)) {
        throw new HttpStatusError(message, response.status, parseRetryAfterMs(response.headers.get('retry-after')));
      }
      throw new VideoProviderError(message);
    }
    return stringField(asRecord(parsed), ['state', 'status'])?.toUpperCase();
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

function aspectRatio(input: VideoGenerationInput): string | undefined {
  const ratio = input.params.ratio;
  return typeof ratio === 'string' && (ratio === '16:9' || ratio === '9:16') ? ratio : undefined;
}

function extractFileId(uri: string): string | undefined {
  return uri.match(/\/files\/([^/:?]+)/)?.[1];
}

function omniSnapshot(value: unknown): OmniSnapshot {
  const root = asRecord(value);
  const video = findVideoContent(root);
  const errorRecord = asRecord(root?.error);
  return {
    interactionId: stringField(root, ['id', 'interaction_id', 'interactionId', 'name']),
    status: stringField(root, ['status', 'state']),
    videoData: video ? stringField(video, ['data', 'bytesBase64Encoded', 'b64_json']) : undefined,
    videoUri: video ? stringField(video, ['uri', 'url']) : undefined,
    usage: normalizeProviderUsage(root?.usage ?? root?.usageMetadata),
    errorMessage: stringField(errorRecord, ['message']) ?? stringField(root, ['error_message'])
  };
}

/** Locate the `{ type: 'video', mime_type, data|uri }` part inside the model_output step content. */
function findVideoContent(root: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!root) return undefined;
  const steps = Array.isArray(root.steps) ? root.steps : [];
  // Prefer the last model_output step (the final generated/edited video).
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = asRecord(steps[i]);
    if (step && stringField(step, ['type']) !== 'model_output' && step.type !== undefined) continue;
    const content = Array.isArray(step?.content) ? step!.content : [];
    for (const item of content) {
      const record = asRecord(item);
      if (record && isVideoPart(record)) return record;
    }
  }
  // Fallbacks for shapes that inline the video outside of steps.
  const direct = asRecord(root.output_video) ?? asRecord(root.video);
  return direct && isVideoPart(direct) ? direct : undefined;
}

function isVideoPart(record: Record<string, unknown>): boolean {
  const mime = stringField(record, ['mime_type', 'mimeType']);
  const type = stringField(record, ['type']);
  const hasPayload = Boolean(stringField(record, ['data', 'uri', 'url', 'bytesBase64Encoded']));
  return hasPayload && (type === 'video' || Boolean(mime?.startsWith('video/')));
}

function stripUndefined<T extends object>(record: T): T {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== '')) as T;
}

import { getConfiguredSecret, type BytePlusModelArkConfig } from '../providerConfig.js';
import {
  DEFAULT_CONNECT_RETRY_POLICY,
  DEFAULT_POST_GEN_RETRY_POLICY,
  HttpStatusError,
  isPreConnectError,
  isRetryablePostGenError,
  parseRetryAfterMs,
  withRetry,
  type RetryPolicy
} from '../retry.js';
import { ImageProviderError, type CompletedImageTask, type ImageGenerationAdapter, type ImageGenerationInput, type ImageGenerationResult } from './imageAdapter.js';
import { redactProviderSecrets, sanitizeProviderErrorMessage } from './providerError.js';
import { normalizeProviderUsage } from './usage.js';

interface BytePlusImageResponse {
  data?: Array<{ url?: string; b64_json?: string; revised_prompt?: string }>;
  usage?: unknown;
  error?: { message?: string; code?: string };
}

interface BytePlusImageAdapterOptions {
  fetchTimeoutMs?: number;
  retryPolicy?: RetryPolicy;
  connectRetryPolicy?: RetryPolicy;
}

const DEFAULTS: Required<BytePlusImageAdapterOptions> = {
  fetchTimeoutMs: 2 * 60_000,
  retryPolicy: DEFAULT_POST_GEN_RETRY_POLICY,
  connectRetryPolicy: DEFAULT_CONNECT_RETRY_POLICY
};

export class BytePlusImageAdapter implements ImageGenerationAdapter {
  private readonly options: Required<BytePlusImageAdapterOptions>;

  constructor(
    private readonly config: BytePlusModelArkConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    options: BytePlusImageAdapterOptions = {}
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  async generate(input: ImageGenerationInput): Promise<ImageGenerationResult> {
    const task = await this.generateTask(input);
    const downloaded = task.imageSource.kind === 'inline'
      ? { bytes: task.imageSource.bytes, contentType: task.imageSource.contentType }
      : await withRetry(() => this.downloadImage(task, input.signal), {
          policy: this.options.retryPolicy,
          signal: input.signal,
          isRetryable: (error) => isRetryablePostGenError(error, input.signal)
        });
    return { bytes: downloaded.bytes, contentType: downloaded.contentType, usage: task.usage };
  }

  async generateTask(input: ImageGenerationInput): Promise<CompletedImageTask> {
    const body: Record<string, unknown> = {
      ...input.params,
      model: input.endpointId,
      prompt: input.prompt,
      response_format: 'b64_json',
      stream: false
    };
    if (input.references.length) body.image = input.references.length === 1 ? input.references[0].url : input.references.map((ref) => ref.url);

    let response: Response;
    try {
      response = await withRetry(
        () => this.fetchWithTimeout(`${this.config.baseUrl}/api/v3/images/generations`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${getConfiguredSecret(this.config.apiKeyEnv, 'BytePlus ModelArk API key')}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(body)
        }, 'BytePlus image generation timed out.', input.signal),
        {
          policy: this.options.connectRetryPolicy,
          signal: input.signal,
          isRetryable: (error) => isPreConnectError(error, input.signal)
        }
      );
    } catch (error) {
      throw new Error(`BytePlus ModelArk request failed before HTTP response: ${safeNetworkError(error)}. Check providers.byteplus.modelArk.baseUrl, endpoint region, and network access.`, { cause: error });
    }
    const text = await response.text();
    let parsed: BytePlusImageResponse | null = null;
    try { parsed = text ? JSON.parse(text) as BytePlusImageResponse : null; } catch { parsed = null; }
    const usage = normalizeProviderUsage(parsed?.usage);
    if (!response.ok) {
      throw new ImageProviderError(safeProviderError(response.status, parsed), { usage });
    }

    const first = parsed?.data?.[0];
    if (!first) {
      if (parsed?.error?.message) {
        throw new ImageProviderError(sanitizeProviderErrorMessage(parsed.error.message, 'Image generation failed.'), { usage });
      }
      throw new Error('BytePlus image response did not contain image data.');
    }
    if (first.b64_json) {
      return {
        imageSource: {
          kind: 'inline',
          bytes: Buffer.from(stripDataUrlPrefix(first.b64_json), 'base64'),
          contentType: contentTypeFromDataUrl(first.b64_json) ?? (input.params.output_format === 'png' ? 'image/png' : 'image/jpeg')
        },
        usage
      };
    }
    if (first.url) {
      return {
        imageSource: { kind: 'url', url: first.url },
        usage
      };
    }
    throw new Error('BytePlus image response did not include url or b64_json.');
  }

  async downloadImage(task: CompletedImageTask, signal?: AbortSignal): Promise<{ bytes: Buffer; contentType: string }> {
    if (task.imageSource.kind === 'inline') {
      return { bytes: task.imageSource.bytes, contentType: task.imageSource.contentType };
    }
    let imageResponse: Response;
    try {
      imageResponse = await this.fetchWithTimeout(
        task.imageSource.url,
        { method: 'GET' },
        'BytePlus generated image download timed out.',
        signal
      );
    } catch (error) {
      throw new Error(`BytePlus generated image download failed before HTTP response: ${safeNetworkError(error)}. The generated URL may be unreachable from the backend.`, { cause: error });
    }
    if (!imageResponse.ok) {
      throw new HttpStatusError(
        `BytePlus image URL fetch failed (${imageResponse.status}).`,
        imageResponse.status,
        parseRetryAfterMs(imageResponse.headers.get('retry-after'))
      );
    }
    const contentType = imageResponse.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() || 'image/jpeg';
    return { bytes: Buffer.from(await imageResponse.arrayBuffer()), contentType };
  }

  private async fetchWithTimeout(input: Parameters<typeof fetch>[0], init: RequestInit, message: string, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(message)), this.options.fetchTimeoutMs);
    const abortFromParent = () => controller.abort(signal?.reason ?? new Error('BytePlus image request cancelled.'));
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

function safeProviderError(status: number, parsed: BytePlusImageResponse | null): string {
  const message = parsed?.error?.message || `BytePlus image generation failed (${status}).`;
  return sanitizeProviderErrorMessage(message, 'Image generation failed.');
}
function safeNetworkError(error: unknown): string {
  return redactProviderSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300);
}
function stripDataUrlPrefix(value: string): string { return value.includes(',') ? value.split(',').at(-1) ?? '' : value; }
function contentTypeFromDataUrl(value: string): string | undefined { return value.match(/^data:([^;]+);base64,/)?.[1]; }

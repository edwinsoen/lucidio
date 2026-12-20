export interface RetryPolicy {
  /** Total attempts including the initial try (e.g. 5 = 1 initial + 4 retries). */
  maxAttempts: number;
  /** Initial backoff delay in ms before retry #1. */
  baseDelayMs: number;
  /** Maximum backoff delay cap in ms. */
  maxDelayMs: number;
  /** Backoff multiplier (default 2). */
  factor?: number;
  /** Symmetric jitter fraction 0..1 around computed delay (default 0.2). */
  jitter?: number;
}

export const DEFAULT_POST_GEN_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 16_000,
  factor: 2,
  jitter: 0.2
};

export const DEFAULT_MEDIA_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 400,
  maxDelayMs: 3_200,
  factor: 2,
  jitter: 0.2
};

export const DEFAULT_POLL_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
  factor: 2,
  jitter: 0.2
};

export const DEFAULT_CONNECT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 1_000,
  maxDelayMs: 6_000,
  factor: 2,
  jitter: 0.2
};

export class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'HttpStatusError';
  }
}

export function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) return Math.max(0, parsedDate - now);
  return undefined;
}

export function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function isUrlExpiryHttpStatus(error: unknown): boolean {
  return error instanceof HttpStatusError && (error.status === 403 || error.status === 404 || error.status === 410);
}

const PERMANENT_ERROR_PATTERNS = [
  /exceeded configured size limit/i,
  /exceeded the inline size limit/i,
  /content type was .+ expected/i,
  /does not match object key/i,
  /invalid media key/i,
  /unsupported (?:image|media) content type/i,
  /did not include a (?:valid )?content-(?:type|length) header/i,
  /ffmpeg-static binary path is unavailable/i,
  /cancelled/i,
  /canceled/i
];

export function isPermanentError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!error) return false;
  if (error instanceof HttpStatusError) return !isTransientHttpStatus(error.status);
  if (error instanceof Error) {
    if (
      error.name === 'RequestValidationError'
      || error.name === 'ProviderConfigError'
      || error.name === 'VideoProviderError'
    ) {
      return true;
    }
    const message = error.message || '';
    if (PERMANENT_ERROR_PATTERNS.some((pattern) => pattern.test(message))) return true;
  }
  return false;
}

/**
 * Broad retry predicate for post-generation steps (downloading generated media,
 * extracting thumbnails, uploading to object storage): retry everything except
 * explicit permanent/validation/4xx/cancellation failures.
 */
export function isRetryablePostGenError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || !error) return false;
  return !isPermanentError(error, signal);
}

const PRE_CONNECT_ERROR_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ETIMEDOUT'
]);

/**
 * True only when a request failed before TCP/TLS connection establishment,
 * meaning zero HTTP request bytes reached the remote server (safe to retry
 * even on non-idempotent POST creation calls with zero duplicate-billing risk).
 */
export function isPreConnectError(error: unknown, signal?: AbortSignal, seen = new Set<unknown>()): boolean {
  if (signal?.aborted || !error || seen.has(error)) return false;
  seen.add(error);
  if (isPermanentError(error, signal)) return false;
  if (error instanceof Error) {
    if (error.name === 'ConnectTimeoutError') return true;
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && PRE_CONNECT_ERROR_CODES.has(code)) return true;
    const message = error.message || '';
    if (/Connect Timeout Error|UND_ERR_CONNECT_TIMEOUT|\b(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EHOSTDOWN)\b/i.test(message)) {
      return true;
    }
    if ('cause' in error && error.cause) {
      return isPreConnectError(error.cause, signal, seen);
    }
  }
  return false;
}

export function isTransientError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || !error) return false;
  if (isPermanentError(error, signal)) return false;
  if (error instanceof HttpStatusError) return isTransientHttpStatus(error.status);
  if (error instanceof Error) {
    const message = error.message || '';
    if (
      error.name === 'AbortError'
      || error.name === 'TimeoutError'
      || error.name === 'TypeError'
      || /timed?\s*out|timeout|before HTTP response|network|fetch failed|socket|premature close|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR|other side closed|thumbnail extraction/i.test(message)
    ) {
      return true;
    }
    const code = (error as { code?: unknown; cause?: { code?: unknown } }).code
      ?? (error as { cause?: { code?: unknown } }).cause?.code;
    if (typeof code === 'string' && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/i.test(code)) {
      return true;
    }
    if ('cause' in error && error.cause && error.cause !== error) {
      return isTransientError(error.cause, signal);
    }
  }
  return false;
}

export function computeBackoffDelayMs(attempt: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const factor = policy.factor ?? 2;
  const jitter = Math.min(Math.max(policy.jitter ?? 0.2, 0), 1);
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(factor, Math.max(0, attempt - 1)));
  if (jitter === 0 || raw <= 0) return Math.round(raw);
  const offset = (random() * 2 - 1) * jitter * raw;
  return Math.max(0, Math.round(raw + offset));
}

export function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new Error('Operation cancelled.');
}

export interface RetryInfo {
  attempt: number;
  nextAttempt: number;
  maxAttempts: number;
  delayMs: number;
  error: unknown;
}

export interface WithRetryOptions {
  policy: RetryPolicy;
  signal?: AbortSignal;
  isRetryable?: (error: unknown, attempt: number) => boolean;
  onRetry?: (info: RetryInfo) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: WithRetryOptions
): Promise<T> {
  const maxAttempts = Math.max(1, Math.floor(options.policy.maxAttempts));
  const sleep = options.sleep ?? sleepWithSignal;
  const checkRetryable = options.isRetryable ?? ((error) => isTransientError(error, options.signal));

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (options.signal?.aborted) throw abortError(options.signal);
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || options.signal?.aborted || !checkRetryable(error, attempt)) {
        throw error;
      }
      const computed = computeBackoffDelayMs(attempt, options.policy, options.random);
      const retryAfter = error instanceof HttpStatusError ? error.retryAfterMs : undefined;
      const delayMs = retryAfter !== undefined ? Math.min(options.policy.maxDelayMs, Math.max(computed, retryAfter)) : computed;
      options.onRetry?.({ attempt, nextAttempt: attempt + 1, maxAttempts, delayMs, error });
      await sleep(delayMs, options.signal);
    }
  }
  throw lastError;
}

export interface ClientRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  factor?: number;
  jitter?: number;
}

export const DEFAULT_CLIENT_MEDIA_RETRY_POLICY: ClientRetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 4_000,
  factor: 2,
  jitter: 0.2
};

export class ClientHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'ClientHttpError';
  }
}

export function isTransientClientError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof ClientHttpError) {
    if (error.code === 'auth_config_error') return false;
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError') return false;
    return error.name === 'TypeError' || /No HTTP response|timed?\s*out|network|fetch/i.test(error.message);
  }
  return false;
}

export function computeClientBackoffMs(attempt: number, policy: ClientRetryPolicy, random: () => number = Math.random): number {
  const factor = policy.factor ?? 2;
  const jitter = Math.min(Math.max(policy.jitter ?? 0.2, 0), 1);
  const raw = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(factor, Math.max(0, attempt - 1)));
  if (jitter === 0 || raw <= 0) return Math.round(raw);
  const offset = (random() * 2 - 1) * jitter * raw;
  return Math.max(0, Math.round(raw + offset));
}

export async function withClientRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: {
    policy?: ClientRetryPolicy;
    isRetryable?: (error: unknown) => boolean;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  } = {}
): Promise<T> {
  const policy = options.policy ?? DEFAULT_CLIENT_MEDIA_RETRY_POLICY;
  const maxAttempts = Math.max(1, Math.floor(policy.maxAttempts));
  const checkRetryable = options.isRetryable ?? isTransientClientError;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !checkRetryable(error)) throw error;
      await sleep(computeClientBackoffMs(attempt, policy, options.random));
    }
  }
  throw lastError;
}

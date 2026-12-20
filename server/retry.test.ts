import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  HttpStatusError,
  computeBackoffDelayMs,
  isPreConnectError,
  isRetryablePostGenError,
  isTransientError,
  parseRetryAfterMs,
  withRetry,
  type RetryPolicy
} from './retry.js';
import { VideoProviderError } from './provider/videoAdapter.js';
import { RequestValidationError } from './generationValidation.js';

const deterministicPolicy: RetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 100,
  maxDelayMs: 500,
  factor: 2,
  jitter: 0
};

describe('server retry utility', () => {
  it('computes exponential backoff with max cap and symmetric jitter', () => {
    assert.equal(computeBackoffDelayMs(1, deterministicPolicy), 100);
    assert.equal(computeBackoffDelayMs(2, deterministicPolicy), 200);
    assert.equal(computeBackoffDelayMs(3, deterministicPolicy), 400);
    assert.equal(computeBackoffDelayMs(4, deterministicPolicy), 500);

    const jitterPolicy: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 8_000, factor: 2, jitter: 0.2 };
    assert.equal(computeBackoffDelayMs(1, jitterPolicy, () => 0), 800);
    assert.equal(computeBackoffDelayMs(1, jitterPolicy, () => 0.5), 1_000);
    assert.equal(computeBackoffDelayMs(1, jitterPolicy, () => 1), 1_200);
  });

  it('parses Retry-After header seconds and HTTP dates', () => {
    assert.equal(parseRetryAfterMs('3'), 3_000);
    const now = Date.parse('2026-10-01T12:00:00.000Z');
    assert.equal(parseRetryAfterMs('Thu, 01 Oct 2026 12:00:05 GMT', now), 5_000);
    assert.equal(parseRetryAfterMs(null, now), undefined);
  });

  it('retries transient failures with exponential backoff until success', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const retryEvents: Array<{ attempt: number; nextAttempt: number; maxAttempts: number; delayMs: number }> = [];

    const result = await withRetry(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new HttpStatusError(`temporary ${attempts}`, 503);
        return 'ok';
      },
      {
        policy: deterministicPolicy,
        sleep: async (ms) => { delays.push(ms); },
        onRetry: ({ attempt, nextAttempt, maxAttempts, delayMs }) => {
          retryEvents.push({ attempt, nextAttempt, maxAttempts, delayMs });
        }
      }
    );

    assert.equal(result, 'ok');
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [100, 200]);
    assert.deepEqual(retryEvents, [
      { attempt: 1, nextAttempt: 2, maxAttempts: 4, delayMs: 100 },
      { attempt: 2, nextAttempt: 3, maxAttempts: 4, delayMs: 200 }
    ]);
  });

  it('exhausts maxAttempts and rethrows the final error', async () => {
    let attempts = 0;
    const delays: number[] = [];
    await assert.rejects(
      withRetry(
        async () => {
          attempts += 1;
          throw new Error(`network timeout attempt ${attempts}`);
        },
        {
          policy: deterministicPolicy,
          sleep: async (ms) => { delays.push(ms); }
        }
      ),
      /network timeout attempt 4/
    );
    assert.equal(attempts, 4);
    assert.deepEqual(delays, [100, 200, 400]);
  });

  it('short-circuits non-retryable errors without sleeping', async () => {
    let attempts = 0;
    const delays: number[] = [];
    await assert.rejects(
      withRetry(
        async () => {
          attempts += 1;
          throw new HttpStatusError('bad request', 400);
        },
        {
          policy: deterministicPolicy,
          sleep: async (ms) => { delays.push(ms); }
        }
      ),
      /bad request/
    );
    assert.equal(attempts, 1);
    assert.deepEqual(delays, []);
  });

  it('classifies transient vs permanent errors accurately', () => {
    assert.equal(isTransientError(new HttpStatusError('rate limited', 429)), true);
    assert.equal(isTransientError(new HttpStatusError('timeout', 408)), true);
    assert.equal(isTransientError(new HttpStatusError('gateway', 502)), true);
    assert.equal(isTransientError(new HttpStatusError('not found', 404)), false);
    assert.equal(isTransientError(new VideoProviderError('content policy')), false);
    assert.equal(isTransientError(new RequestValidationError('bad', 'details')), false);
    assert.equal(isTransientError(new Error('BytePlus video download exceeded configured size limit.')), false);
    assert.equal(isTransientError(new Error('BytePlus TOS head response did not include a valid content-length header.')), false);
    assert.equal(isTransientError(new Error('BytePlus TOS upload timed out.')), true);

    assert.equal(isRetryablePostGenError(new Error('unexpected socket error')), true);
    assert.equal(isRetryablePostGenError(new HttpStatusError('forbidden', 403)), false);
    assert.equal(isRetryablePostGenError(new HttpStatusError('service unavailable', 503)), true);

    const connectTimeoutCause = Object.assign(
      new Error('Connect Timeout Error (attempted address: ark.ap-southeast.bytepluses.com:443, timeout: 10000ms)'),
      { name: 'ConnectTimeoutError', code: 'UND_ERR_CONNECT_TIMEOUT' }
    );
    const wrappedFetchFail = new TypeError('fetch failed', { cause: connectTimeoutCause });
    assert.equal(isPreConnectError(wrappedFetchFail), true);
    assert.equal(isPreConnectError(Object.assign(new Error('dns'), { code: 'EAI_AGAIN' })), true);
    assert.equal(isPreConnectError(new Error('BytePlus video task create timed out.')), false);
    assert.equal(isPreConnectError(new HttpStatusError('server error', 503)), false);
    assert.equal(isPreConnectError(new VideoProviderError('bad prompt')), false);
  });

  it('aborts immediately when AbortSignal fires during backoff sleep', async () => {
    const controller = new AbortController();
    let attempts = 0;
    const promise = withRetry(
      async () => {
        attempts += 1;
        throw new Error('BytePlus TOS upload timed out.');
      },
      {
        policy: { maxAttempts: 4, baseDelayMs: 5_000, maxDelayMs: 10_000, factor: 2, jitter: 0 },
        signal: controller.signal,
        onRetry: () => {
          controller.abort(new Error('user cancelled'));
        }
      }
    );
    await assert.rejects(promise, /user cancelled/);
    assert.equal(attempts, 1);
  });
});

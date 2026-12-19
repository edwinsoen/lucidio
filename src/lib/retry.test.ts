import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ClientHttpError, computeClientBackoffMs, isTransientClientError, withClientRetry, type ClientRetryPolicy } from './retry';
import { reconnectBackoffMs } from '../app/useGenerationJobs';

const policy: ClientRetryPolicy = {
  maxAttempts: 4,
  baseDelayMs: 50,
  maxDelayMs: 200,
  factor: 2,
  jitter: 0
};

describe('client retry utility', () => {
  it('computes exponential backoff with cap', () => {
    assert.equal(computeClientBackoffMs(1, policy), 50);
    assert.equal(computeClientBackoffMs(2, policy), 100);
    assert.equal(computeClientBackoffMs(3, policy), 200);
    assert.equal(computeClientBackoffMs(4, policy), 200);
  });

  it('retries transient HTTP and network failures with exponential backoff', async () => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await withClientRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('No HTTP response from POST /api/media/presign: fetch failed');
        if (attempts === 2) throw new ClientHttpError('503 Service Unavailable', 503);
        return 'https://signed.example.test/video.mp4';
      },
      {
        policy,
        sleep: async (ms) => { delays.push(ms); }
      }
    );
    assert.equal(result, 'https://signed.example.test/video.mp4');
    assert.equal(attempts, 3);
    assert.deepEqual(delays, [50, 100]);
  });

  it('does not retry permanent 4xx errors', async () => {
    let attempts = 0;
    await assert.rejects(
      withClientRetry(
        async () => {
          attempts += 1;
          throw new ClientHttpError('Invalid media key', 400, 'validation_error');
        },
        { policy, sleep: async () => undefined }
      ),
      /Invalid media key/
    );
    assert.equal(attempts, 1);
    assert.equal(isTransientClientError(new ClientHttpError('Too many requests', 429)), true);
    assert.equal(isTransientClientError(new ClientHttpError('Not found', 404)), false);
  });

  it('caps SSE reconnect backoff at 5 seconds during server restarts', () => {
    assert.equal(reconnectBackoffMs(0), 1_000);
    assert.equal(reconnectBackoffMs(1), 2_000);
    assert.equal(reconnectBackoffMs(2), 4_000);
    assert.equal(reconnectBackoffMs(3), 5_000);
    assert.equal(reconnectBackoffMs(10), 5_000);
  });
});

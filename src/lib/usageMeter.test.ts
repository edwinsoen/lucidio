import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatCostUsd, formatTokens, summarizeUsageRecords } from './usageMeter';

test('formats small counts verbatim', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(129), '129');
  assert.equal(formatTokens(999), '999');
});

test('formats thousands with a trimmed k suffix', () => {
  assert.equal(formatTokens(129_000), '129k');
  assert.equal(formatTokens(1_234), '1.2k');
});

test('formats millions with a trimmed M suffix', () => {
  assert.equal(formatTokens(14_400_000), '14.4M');
  assert.equal(formatTokens(2_000_000), '2M');
});

test('formats billions and guards against invalid input', () => {
  assert.equal(formatTokens(3_500_000_000), '3.5B');
  assert.equal(formatTokens(-10), '0');
  assert.equal(formatTokens(Number.NaN), '0');
});

test('formats USD costs cleanly across sub-cent, cent, and dollar ranges', () => {
  assert.equal(formatCostUsd(0), '$0.00');
  assert.equal(formatCostUsd(-0.5), '$0.00');
  assert.equal(formatCostUsd(Number.NaN), '$0.00');
  assert.equal(formatCostUsd(0.00004), '<$0.0001');
  assert.equal(formatCostUsd(0.0015), '$0.0015');
  assert.equal(formatCostUsd(0.006), '$0.006');
  assert.equal(formatCostUsd(0.0135), '$0.0135');
  assert.equal(formatCostUsd(0.25), '$0.25');
  assert.equal(formatCostUsd(0.5), '$0.50');
  assert.equal(formatCostUsd(0.1 + 0.2), '$0.30');
  assert.equal(formatCostUsd(0.99999), '$1.00');
  assert.equal(formatCostUsd(10.48), '$10.48');
});

test('aggregates OpenRouter total cost separately from token-only providers and per model', () => {
  const summary = summarizeUsageRecords([
    {
      jobId: 'job-1',
      modelId: 'meta/muse-video-2',
      mode: 'video',
      provider: 'openrouter',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0.96,
      createdAt: '2026-12-24T00:00:00.000Z'
    },
    {
      jobId: 'job-2',
      modelId: 'google/veo-3.1',
      mode: 'video',
      provider: 'openrouter',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 2.4,
      createdAt: '2026-12-24T00:01:00.000Z'
    },
    {
      jobId: 'job-3',
      modelId: 'meta/muse-video-2',
      mode: 'video',
      provider: 'openrouter',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0.48,
      createdAt: '2026-12-24T00:02:00.000Z'
    },
    {
      jobId: 'job-4',
      modelId: 'seedream-5-0-lite-260128',
      mode: 'image',
      provider: 'byteplus',
      inputTokens: 100,
      outputTokens: 4096,
      totalTokens: 4196,
      createdAt: '2026-12-24T00:03:00.000Z'
    },
    {
      jobId: 'job-5',
      modelId: 'gemini-veo',
      mode: 'video',
      provider: 'gemini',
      inputTokens: 50,
      outputTokens: 200,
      totalTokens: 250,
      costUsd: 9.99,
      createdAt: '2026-12-24T00:04:00.000Z'
    }
  ]);

  assert.equal(summary.count, 5);
  assert.equal(summary.inputTokens, 150);
  assert.equal(summary.outputTokens, 4296);
  assert.equal(summary.totalTokens, 4446);
  assert.equal(Math.round(summary.openRouterCostUsd * 100) / 100, 3.84);
  assert.equal(summary.openRouterCount, 3);

  const muse = summary.models.find((item) => item.modelId === 'meta/muse-video-2');
  assert.ok(muse);
  assert.equal(Math.round(muse.costUsd * 100) / 100, 1.44);
  assert.equal(muse.costCount, 2);
});

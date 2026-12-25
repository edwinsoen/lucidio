import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeProviderUsage, normalizeProviderUsage } from './usage.js';

test('normalizes BytePlus image usage (output + total, no input)', () => {
  const usage = normalizeProviderUsage({ generated_images: 1, output_tokens: 4096, total_tokens: 4096 });
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 4096, totalTokens: 4096 });
});

test('normalizes BytePlus video usage (completion + total)', () => {
  const usage = normalizeProviderUsage({ completion_tokens: 1_200_000, total_tokens: 1_200_000 });
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 1_200_000, totalTokens: 1_200_000 });
});

test('derives output from total minus input when output is absent', () => {
  const usage = normalizeProviderUsage({ prompt_tokens: 30, total_tokens: 100 });
  assert.deepEqual(usage, { inputTokens: 30, outputTokens: 70, totalTokens: 100 });
});

test('derives total when only input and output are present', () => {
  const usage = normalizeProviderUsage({ input_tokens: 12, output_tokens: 88 });
  assert.deepEqual(usage, { inputTokens: 12, outputTokens: 88, totalTokens: 100 });
});

test('normalizes Gemini usageMetadata token counts', () => {
  const usage = normalizeProviderUsage({ promptTokenCount: 40, candidatesTokenCount: 120, totalTokenCount: 160 });
  assert.deepEqual(usage, { inputTokens: 40, outputTokens: 120, totalTokens: 160 });
});

test('normalizes OpenRouter video poll usage with USD cost and preserves floating point precision', () => {
  assert.deepEqual(normalizeProviderUsage({ cost: 0.96, is_byok: false }), {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0.96
  });
  assert.deepEqual(normalizeProviderUsage({ cost: 0 }), {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0
  });
});

test('normalizes OpenRouter /api/v1/generation metadata including BYOK upstream cost and native tokens', () => {
  const usage = normalizeProviderUsage({
    total_cost: 0.0015,
    is_byok: true,
    upstream_inference_cost: 0.42,
    native_tokens_prompt: 10,
    native_tokens_completion: 25
  });
  assert.deepEqual(usage, {
    inputTokens: 10,
    outputTokens: 25,
    totalTokens: 35,
    costUsd: 0.0015,
    isByok: true,
    upstreamCostUsd: 0.42
  });
});

test('extracts nested cost_details.upstream_inference_cost', () => {
  const usage = normalizeProviderUsage({
    cost: 0,
    is_byok: true,
    cost_details: { upstream_inference_cost: 1.25 }
  });
  assert.deepEqual(usage, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    isByok: true,
    upstreamCostUsd: 1.25
  });
});

test('merges partial primary usage with fallback OpenRouter generation stats without clobbering positive costs with $0', () => {
  const byokMerged = mergeProviderUsage(
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, isByok: true, upstreamCostUsd: 0 },
    { inputTokens: 12, outputTokens: 30, totalTokens: 42, costUsd: 0.01, upstreamCostUsd: 0.5 }
  );
  assert.deepEqual(byokMerged, {
    inputTokens: 12,
    outputTokens: 30,
    totalTokens: 42,
    costUsd: 0,
    isByok: true,
    upstreamCostUsd: 0.5
  });

  const nonByokZeroDoesNotClobber = mergeProviderUsage(
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.45 }
  );
  assert.deepEqual(nonByokZeroDoesNotClobber, {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0.45
  });
});

test('returns undefined when no token or cost fields are present', () => {
  assert.equal(normalizeProviderUsage({ generated_images: 2 }), undefined);
  assert.equal(normalizeProviderUsage({ cost: null, is_byok: false }), undefined);
  assert.equal(normalizeProviderUsage(null), undefined);
  assert.equal(normalizeProviderUsage('nope'), undefined);
});

test('ignores negative or non-finite counts and costs', () => {
  const usage = normalizeProviderUsage({ output_tokens: -5, total_tokens: 500, cost: -1 });
  assert.deepEqual(usage, { inputTokens: 0, outputTokens: 500, totalTokens: 500 });
});

import type { GenerationUsage } from '../contracts.js';

const INPUT_KEYS = ['input_tokens', 'prompt_tokens', 'inputTokens', 'promptTokens', 'promptTokenCount', 'native_tokens_prompt', 'tokens_prompt'];
const OUTPUT_KEYS = ['output_tokens', 'completion_tokens', 'generated_tokens', 'outputTokens', 'completionTokens', 'candidatesTokenCount', 'native_tokens_completion', 'tokens_completion'];
const TOTAL_KEYS = ['total_tokens', 'totalTokens', 'totalTokenCount'];
const COST_KEYS = ['cost', 'total_cost'];
const UPSTREAM_COST_KEYS = ['upstream_inference_cost'];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function firstNonNegativeNumber(record: Record<string, unknown> | undefined, keys: string[]): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function firstInteger(record: Record<string, unknown>, keys: string[]): number | undefined {
  const value = firstNonNegativeNumber(record, keys);
  return value === undefined ? undefined : Math.round(value);
}

/**
 * Normalize a provider `usage` payload into the shared { input, output, total, costUsd? } shape.
 * Field names vary across BytePlus image (output_tokens/total_tokens), BytePlus video
 * (completion_tokens/total_tokens), Gemini (usageMetadata), and OpenRouter (cost / total_cost,
 * is_byok, upstream_inference_cost). Returns undefined when neither token counts nor cost
 * fields are present so callers can skip metering.
 */
export function normalizeProviderUsage(raw: unknown): GenerationUsage | undefined {
  const record = asRecord(raw);
  if (!record) return undefined;
  const input = firstInteger(record, INPUT_KEYS);
  const output = firstInteger(record, OUTPUT_KEYS);
  const total = firstInteger(record, TOTAL_KEYS);
  const costUsd = firstNonNegativeNumber(record, COST_KEYS);
  const costDetails = asRecord(record.cost_details);
  const upstreamCostUsd = firstNonNegativeNumber(record, UPSTREAM_COST_KEYS)
    ?? firstNonNegativeNumber(costDetails, UPSTREAM_COST_KEYS);
  const isByok = record.is_byok === true;

  if (
    input === undefined
    && output === undefined
    && total === undefined
    && costUsd === undefined
    && upstreamCostUsd === undefined
  ) {
    return undefined;
  }

  const inputTokens = input ?? 0;
  const totalTokens = total ?? inputTokens + (output ?? 0);
  const outputTokens = output ?? Math.max(totalTokens - inputTokens, 0);
  const normalized: GenerationUsage = { inputTokens, outputTokens, totalTokens };
  if (costUsd !== undefined) normalized.costUsd = costUsd;
  if (isByok) normalized.isByok = true;
  if (upstreamCostUsd !== undefined) normalized.upstreamCostUsd = upstreamCostUsd;
  return normalized;
}

export function mergeProviderUsage(
  primary: GenerationUsage | undefined,
  fallback: GenerationUsage | undefined
): GenerationUsage | undefined {
  if (!primary) return fallback;
  if (!fallback) return primary;
  const inputTokens = primary.inputTokens || fallback.inputTokens;
  const outputTokens = primary.outputTokens || fallback.outputTokens;
  const totalTokens = primary.totalTokens || fallback.totalTokens || (inputTokens + outputTokens);
  const merged: GenerationUsage = { inputTokens, outputTokens, totalTokens };
  const isByok = Boolean(primary.isByok || fallback.isByok);
  const costUsd = primary.costUsd === 0 && !isByok && typeof fallback.costUsd === 'number' && fallback.costUsd > 0
    ? fallback.costUsd
    : (primary.costUsd ?? fallback.costUsd);
  const upstreamCostUsd = primary.upstreamCostUsd === 0 && typeof fallback.upstreamCostUsd === 'number' && fallback.upstreamCostUsd > 0
    ? fallback.upstreamCostUsd
    : (primary.upstreamCostUsd ?? fallback.upstreamCostUsd);
  if (costUsd !== undefined) merged.costUsd = costUsd;
  if (isByok) merged.isByok = true;
  if (upstreamCostUsd !== undefined) merged.upstreamCostUsd = upstreamCostUsd;
  return merged;
}

export function needsUsageCostLookup(
  usage: GenerationUsage | undefined,
  options: { verifyZeroCost?: boolean } = {}
): boolean {
  if (usage?.costUsd === undefined) return true;
  if (options.verifyZeroCost && usage.costUsd === 0 && !usage.isByok) return true;
  return Boolean(usage.isByok && usage.upstreamCostUsd === undefined);
}


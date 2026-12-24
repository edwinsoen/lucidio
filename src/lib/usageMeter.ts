import type { ModelProvider, OutputMode } from '../types';
import { listUsageRecords, saveUsageRecord } from './idb';

export interface UsageRecord {
  jobId: string;
  modelId: string;
  mode: OutputMode;
  provider?: ModelProvider;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd?: number;
  createdAt: string;
}

export interface ModelUsageSummary {
  modelId: string;
  mode: OutputMode;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  costCount: number;
  count: number;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  openRouterCostUsd: number;
  openRouterCount: number;
  count: number;
  models: ModelUsageSummary[];
}

export function isValidCost(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Client-side usage metering. Each completed generation is persisted to IndexedDB
// keyed by jobId (idempotent, with cost backfill upgrades), and aggregated into a
// summary the header renders.
const records = new Map<string, UsageRecord>();
const pendingWrites = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let loadPromise: Promise<void> | null = null;
let snapshot: UsageSummary = emptySummary();

function emptySummary(): UsageSummary {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, openRouterCostUsd: 0, openRouterCount: 0, count: 0, models: [] };
}

export function summarizeUsageRecords(items: Iterable<UsageRecord>): UsageSummary {
  const byModel = new Map<string, ModelUsageSummary>();
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let openRouterCostUsd = 0;
  let openRouterCount = 0;
  let count = 0;

  for (const record of items) {
    count += 1;
    inputTokens += record.inputTokens;
    outputTokens += record.outputTokens;
    totalTokens += record.totalTokens;

    const existing = byModel.get(record.modelId) ?? {
      modelId: record.modelId,
      mode: record.mode,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costCount: 0,
      count: 0
    };
    existing.inputTokens += record.inputTokens;
    existing.outputTokens += record.outputTokens;
    existing.totalTokens += record.totalTokens;
    if (isValidCost(record.costUsd)) {
      existing.costUsd += record.costUsd;
      existing.costCount += 1;
      if (record.provider === undefined || record.provider === 'openrouter') {
        openRouterCostUsd += record.costUsd;
        openRouterCount += 1;
      }
    }
    existing.count += 1;
    byModel.set(record.modelId, existing);
  }

  const models = [...byModel.values()].sort((a, b) => {
    if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return b.count - a.count;
  });
  return { inputTokens, outputTokens, totalTokens, openRouterCostUsd, openRouterCount, count, models };
}

function recompute(): void {
  snapshot = summarizeUsageRecords(records.values());
}

function emit(): void {
  recompute();
  for (const listener of [...listeners]) listener();
}

function persistUsageToIdb(jobId: string): Promise<void> {
  const previous = pendingWrites.get(jobId) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      const latest = records.get(jobId);
      if (!latest) return;
      try {
        await saveUsageRecord(latest);
      } catch {
        // Metering is best-effort; a failed persist still counts for this session.
      }
    })
    .finally(() => {
      if (pendingWrites.get(jobId) === next) pendingWrites.delete(jobId);
    });
  pendingWrites.set(jobId, next);
  return next;
}

export function ensureUsageLoaded(): Promise<void> {
  if (!loadPromise) {
    loadPromise = listUsageRecords()
      .then((rows) => {
        for (const row of rows) if (row?.jobId) records.set(row.jobId, row);
        recompute();
      })
      .catch(() => undefined);
  }
  return loadPromise;
}

export async function recordUsage(record: UsageRecord): Promise<void> {
  await ensureUsageLoaded();
  const existing = records.get(record.jobId);
  let next = record;
  if (existing) {
    const existingCost = isValidCost(existing.costUsd) ? existing.costUsd : undefined;
    const incomingCost = isValidCost(record.costUsd) ? record.costUsd : undefined;
    const nextCost = incomingCost !== undefined && (existingCost === undefined || (existingCost === 0 && incomingCost > 0))
      ? incomingCost
      : existingCost;
    const canUpgradeCost = nextCost !== undefined && (existingCost === undefined || nextCost !== existingCost);
    const canUpgradeProvider = existing.provider === undefined && record.provider !== undefined;
    const canUpgradeTokens = existing.totalTokens === 0 && record.totalTokens > 0;
    if (!canUpgradeCost && !canUpgradeProvider && !canUpgradeTokens) return;

    next = {
      ...existing,
      provider: existing.provider ?? record.provider,
      inputTokens: existing.inputTokens || record.inputTokens,
      outputTokens: existing.outputTokens || record.outputTokens,
      totalTokens: existing.totalTokens || record.totalTokens,
      ...(nextCost !== undefined ? { costUsd: nextCost } : {})
    };
  }

  records.set(record.jobId, next);
  emit();
  await persistUsageToIdb(record.jobId);
}

export function subscribeUsage(listener: () => void): () => void {
  listeners.add(listener);
  void ensureUsageLoaded().then(() => listener());
  return () => { listeners.delete(listener); };
}

export function getUsageSnapshot(): UsageSummary {
  return snapshot;
}

function trimTokens(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? rounded.toFixed(0) : rounded.toFixed(1);
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1_000) return String(Math.round(value));
  if (value < 1_000_000) return `${trimTokens(value / 1_000)}k`;
  if (value < 1_000_000_000) return `${trimTokens(value / 1_000_000)}M`;
  return `${trimTokens(value / 1_000_000_000)}B`;
}

export function formatCostUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0.00';
  const clean = Math.round(value * 1_000_000) / 1_000_000;
  if (clean < 0.0001) return '<$0.0001';
  const rounded4 = Math.round(clean * 10_000) / 10_000;
  if (rounded4 < 1) {
    return `$${rounded4.toFixed(4).replace(/(\.\d{2,}?)0+$/, '$1')}`;
  }
  return `$${rounded4.toFixed(2)}`;
}

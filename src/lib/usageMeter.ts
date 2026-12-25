import type { Generation, GenerationProviderTask, GenerationUsage, ModelProvider, OutputMode, ProviderQuotaSummary, QuotaUnit } from '../types';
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

export interface ProviderUsageSummary {
  provider: ModelProvider;
  totalTokens: number;
  costUsd: number;
  costCount: number;
  count: number;
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalCostUsd: number;
  billedCount: number;
  count: number;
  providers: ProviderUsageSummary[];
  models: ModelUsageSummary[];
}

export interface ProviderQuotaPillSummary {
  status: ProviderQuotaSummary['status'];
  primary: string;
  secondary?: string;
  title: string;
}

export function isValidCost(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function providerDisplayName(provider: ModelProvider): string {
  switch (provider) {
    case 'openrouter': return 'OpenRouter';
    case 'gemini': return 'Gemini';
    case 'byteplus': return 'BytePlus';
  }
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
  return {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    totalCostUsd: 0,
    billedCount: 0,
    count: 0,
    providers: [],
    models: []
  };
}

export function summarizeUsageRecords(items: Iterable<UsageRecord>): UsageSummary {
  const byModel = new Map<string, ModelUsageSummary>();
  const byProvider = new Map<ModelProvider, ProviderUsageSummary>();
  let inputTokens = 0;
  let outputTokens = 0;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let billedCount = 0;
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

    const validCost = isValidCost(record.costUsd);
    const resolvedProvider: ModelProvider | undefined = record.provider ?? (validCost ? 'openrouter' : undefined);

    if (validCost) {
      existing.costUsd += record.costUsd!;
      existing.costCount += 1;
      totalCostUsd += record.costUsd!;
      billedCount += 1;
    }
    existing.count += 1;
    byModel.set(record.modelId, existing);

    if (resolvedProvider) {
      const prov = byProvider.get(resolvedProvider) ?? {
        provider: resolvedProvider,
        totalTokens: 0,
        costUsd: 0,
        costCount: 0,
        count: 0
      };
      prov.totalTokens += record.totalTokens;
      if (validCost) {
        prov.costUsd += record.costUsd!;
        prov.costCount += 1;
      }
      prov.count += 1;
      byProvider.set(resolvedProvider, prov);
    }
  }

  const models = [...byModel.values()].sort((a, b) => {
    if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return b.count - a.count;
  });

  const providers = [...byProvider.values()].sort((a, b) => {
    if (b.costUsd !== a.costUsd) return b.costUsd - a.costUsd;
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return b.count - a.count;
  });

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    totalCostUsd,
    billedCount,
    count,
    providers,
    models
  };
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
  if (clean === 0) return '$0.00';
  if (clean < 0.0001) return '<$0.0001';
  const rounded4 = Math.round(clean * 10_000) / 10_000;
  if (rounded4 < 1) {
    return `$${rounded4.toFixed(4).replace(/(\.\d{2,}?)0+$/, '$1')}`;
  }
  return `$${rounded4.toFixed(2)}`;
}

export function formatSignedUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const clean = Math.round(value * 1_000_000) / 1_000_000;
  if (clean === 0) return '$0.00';
  if (clean < 0) {
    const abs = Math.abs(clean);
    return abs < 0.0001 ? '-$0.0001' : `-${formatCostUsd(abs)}`;
  }
  return formatCostUsd(clean);
}

export function formatQuotaAmount(value: number, unit: QuotaUnit): string {
  switch (unit) {
    case 'usd': return formatSignedUsd(value);
    case 'requests': return `${Math.round(value).toLocaleString('en-US')} req`;
    case 'tokens': return value < 0 ? `-${formatTokens(Math.abs(value))} tok` : `${formatTokens(value)} tok`;
  }
}

export function formatTimeUntil(isoTimestamp: string, nowMs = Date.now()): string | null {
  const targetMs = Date.parse(isoTimestamp);
  if (!Number.isFinite(targetMs)) return null;
  if (targetMs <= nowMs) return 'now';

  const totalMinutes = Math.floor((targetMs - nowMs) / 60_000);
  if (totalMinutes <= 0) return '<1m';

  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

export function summarizeProviderQuotaPill(providers: readonly ProviderQuotaSummary[]): ProviderQuotaPillSummary | null {
  if (providers.length === 0) return null;

  if (providers.length === 1) {
    const provider = providers[0];
    if (provider.status === 'blocked') {
      const blockerText = provider.blockers.find((item) => item.severity === 'blocked')?.message ?? 'Quota or credit limit reached.';
      const showZeroOrNegative = provider.effectiveRemainingUsd !== undefined && provider.effectiveRemainingUsd <= 0;
      return {
        status: 'blocked',
        primary: showZeroOrNegative ? formatSignedUsd(provider.effectiveRemainingUsd!) : 'Blocked',
        secondary: provider.displayName,
        title: `${provider.displayName}: ${blockerText}`
      };
    }
    if (provider.status === 'error') {
      return {
        status: 'error',
        primary: 'Unavailable',
        secondary: provider.displayName,
        title: `${provider.displayName}: ${provider.error ?? 'Unable to check credits and quotas.'}`
      };
    }
    const warningNote = provider.status === 'warning' && provider.blockers[0]?.message
      ? ` · ${provider.blockers[0].message}`
      : '';
    if (provider.effectiveRemainingUsd !== undefined) {
      const source = provider.effectiveLimitSource ? ` (${provider.effectiveLimitSource})` : '';
      return {
        status: provider.status,
        primary: formatSignedUsd(provider.effectiveRemainingUsd),
        secondary: `${provider.displayName} left`,
        title: `${provider.displayName}: ${formatSignedUsd(provider.effectiveRemainingUsd)} available${source}${warningNote}`
      };
    }
    if (provider.keySpend) {
      return {
        status: provider.status,
        primary: formatCostUsd(provider.keySpend.total),
        secondary: `${provider.displayName} key`,
        title: `${provider.displayName}: ${formatCostUsd(provider.keySpend.total)} key spend${warningNote}${provider.creditsUnavailableReason ? ` · ${provider.creditsUnavailableReason}` : ''}`
      };
    }
    return {
      status: provider.status,
      primary: provider.displayName,
      secondary: provider.status === 'warning' ? 'warning' : 'active',
      title: `${provider.displayName} quota status${warningNote}`
    };
  }

  const blocked = providers.filter((item) => item.status === 'blocked');
  if (blocked.length > 0) {
    const names = blocked.map((item) => item.displayName).join(', ');
    return {
      status: 'blocked',
      primary: blocked.length === 1 ? 'Blocked' : `${blocked.length} blocked`,
      secondary: blocked.length === 1 ? blocked[0].displayName : 'providers',
      title: `Blocked provider quotas: ${names}`
    };
  }

  const warnings = providers.filter((item) => item.status === 'warning');
  if (warnings.length > 0) {
    const first = warnings[0];
    if (warnings.length === 1 && first.effectiveRemainingUsd !== undefined) {
      return {
        status: 'warning',
        primary: formatSignedUsd(first.effectiveRemainingUsd),
        secondary: `${first.displayName} warning`,
        title: `${first.displayName}: ${first.blockers[0]?.message ?? 'Quota warning'}`
      };
    }
    return {
      status: 'warning',
      primary: `${warnings.length} quota ${warnings.length === 1 ? 'warning' : 'warnings'}`,
      title: `Quota warnings: ${warnings.map((item) => item.displayName).join(', ')}`
    };
  }

  const errors = providers.filter((item) => item.status === 'error');
  const withRemaining = providers.filter((item) => item.effectiveRemainingUsd !== undefined);
  if (errors.length === 0 && withRemaining.length > 0) {
    const allTitle = providers
      .map((item) => `${item.displayName}: ${item.effectiveRemainingUsd !== undefined ? formatSignedUsd(item.effectiveRemainingUsd) : item.status}`)
      .join(' · ');
    if (withRemaining.length === 1) {
      return {
        status: 'ok',
        primary: formatSignedUsd(withRemaining[0].effectiveRemainingUsd!),
        secondary: `${withRemaining[0].displayName} left`,
        title: allTitle
      };
    }
    const totalRemaining = withRemaining.reduce((sum, item) => sum + (item.effectiveRemainingUsd ?? 0), 0);
    return {
      status: 'ok',
      primary: formatSignedUsd(totalRemaining),
      secondary: `${withRemaining.length} providers`,
      title: allTitle
    };
  }

  if (errors.length === providers.length) {
    return {
      status: 'error',
      primary: 'Unavailable',
      secondary: 'quotas',
      title: 'Unable to check provider credits and quotas.'
    };
  }

  return {
    status: errors.length > 0 ? 'warning' : 'ok',
    primary: `${providers.length - errors.length}/${providers.length}`,
    secondary: 'providers',
    title: providers.map((item) => `${item.displayName}: ${item.effectiveRemainingUsd !== undefined ? formatSignedUsd(item.effectiveRemainingUsd) : item.status}`).join(' · ')
  };
}

export const RECENT_GENERATION_WINDOW_MS = 20 * 60_000;
const OPENROUTER_GEN_ID_RE = /^gen-[0-9A-Za-z_-]+$/;

function isOpenRouterGenId(value: string | undefined): value is string {
  return Boolean(value && value.length <= 128 && OPENROUTER_GEN_ID_RE.test(value));
}

export function resolveGenerationProviderTask(
  generation: Pick<Generation, 'providerTask' | 'media' | 'recovery'>
): GenerationProviderTask | undefined {
  return generation.providerTask ?? generation.media?.providerTask ?? generation.recovery?.providerTask;
}

export function needsOpenRouterCostLookup(
  usage: GenerationUsage | undefined,
  options: { verifyZeroCost?: boolean } = {}
): boolean {
  if (!isValidCost(usage?.costUsd)) return true;
  if (options.verifyZeroCost && usage.costUsd === 0 && !usage.isByok) return true;
  return Boolean(usage.isByok && !isValidCost(usage.upstreamCostUsd));
}

export function hasBillableUsage(usage: GenerationUsage | undefined): boolean {
  if (!usage) return false;
  return (isValidCost(usage.costUsd) && usage.costUsd > 0)
    || (isValidCost(usage.upstreamCostUsd) && usage.upstreamCostUsd > 0)
    || usage.totalTokens > 0;
}

export function isRecentForCostVerification(
  createdAt: string,
  options: { nowMs?: number; terminatedAtMs?: number } = {}
): boolean {
  const nowMs = options.nowMs ?? Date.now();
  const referenceMs = options.terminatedAtMs ?? Date.parse(createdAt);
  return Number.isFinite(referenceMs) && nowMs - referenceMs < RECENT_GENERATION_WINDOW_MS;
}

export function shouldSyncOpenRouterUsageRecord(
  generation: Pick<Generation, 'status' | 'usage' | 'providerTask' | 'media' | 'recovery'>
): boolean {
  if (generation.status !== 'complete' && generation.status !== 'failed' && generation.status !== 'cancelled') return false;
  const providerTask = resolveGenerationProviderTask(generation);
  if (providerTask?.provider !== 'openrouter') return false;
  if (!isValidCost(generation.usage?.costUsd)) return false;
  const isUnsuccessful = generation.status === 'failed' || generation.status === 'cancelled';
  return !isUnsuccessful || hasBillableUsage(generation.usage);
}

export function openRouterCostLookupIdForGeneration(
  generation: Pick<Generation, 'status' | 'usage' | 'providerTask' | 'media' | 'recovery' | 'createdAt'>,
  options: { nowMs?: number; terminatedAtMs?: number } = {}
): string | null {
  if (generation.status !== 'complete' && generation.status !== 'failed' && generation.status !== 'cancelled') return null;
  const providerTask = resolveGenerationProviderTask(generation);
  if (providerTask?.provider !== 'openrouter') return null;
  const isUnsuccessful = generation.status === 'failed' || generation.status === 'cancelled';
  const isRecent = isRecentForCostVerification(generation.createdAt, options);
  if (!needsOpenRouterCostLookup(generation.usage, { verifyZeroCost: isUnsuccessful && isRecent })) return null;
  return [providerTask.generationId, providerTask.taskId].find(isOpenRouterGenId) ?? null;
}


import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderQuotaSummary } from '../types';
import {
  formatCostUsd,
  formatQuotaAmount,
  formatSignedUsd,
  formatTimeUntil,
  formatTokens,
  hasBillableUsage,
  openRouterCostLookupIdForGeneration,
  shouldSyncOpenRouterUsageRecord,
  summarizeProviderQuotaPill,
  summarizeUsageRecords
} from './usageMeter';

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

test('formats signed USD balances and quota amounts accurately', () => {
  assert.equal(formatCostUsd(1e-7), '$0.00');
  assert.equal(formatSignedUsd(0), '$0.00');
  assert.equal(formatSignedUsd(-0), '$0.00');
  assert.equal(formatSignedUsd(-1e-7), '$0.00');
  assert.equal(formatSignedUsd(-0.00004), '-$0.0001');
  assert.equal(formatSignedUsd(-0.42), '-$0.42');
  assert.equal(formatSignedUsd(-12.5), '-$12.50');
  assert.equal(formatSignedUsd(42.5), '$42.50');
  assert.equal(formatQuotaAmount(12.5, 'usd'), '$12.50');
  assert.equal(formatQuotaAmount(38, 'requests'), '38 req');
  assert.equal(formatQuotaAmount(12_500, 'tokens'), '12.5k tok');
  assert.equal(formatQuotaAmount(-1_500, 'tokens'), '-1.5k tok');
});

test('formats reset countdowns cleanly across days, hours, minutes, and elapsed times', () => {
  const now = Date.parse('2026-12-25T00:00:00.000Z');
  assert.equal(formatTimeUntil('2026-12-24T23:59:00.000Z', now), 'now');
  assert.equal(formatTimeUntil('2026-12-25T00:00:30.000Z', now), '<1m');
  assert.equal(formatTimeUntil('2026-12-25T00:25:00.000Z', now), '25m');
  assert.equal(formatTimeUntil('2026-12-25T03:15:00.000Z', now), '3h 15m');
  assert.equal(formatTimeUntil('2026-12-27T04:00:00.000Z', now), '2d 4h');
  assert.equal(formatTimeUntil('not-a-date', now), null);
});

test('aggregates per-provider usage, total billed cost, OpenRouter cost, and per-model breakdowns', () => {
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
  assert.equal(Math.round(summary.totalCostUsd * 100) / 100, 13.83);
  assert.equal(summary.billedCount, 4);

  assert.equal(summary.providers.length, 3);
  assert.equal(summary.providers[0].provider, 'gemini');
  assert.equal(summary.providers[1].provider, 'openrouter');
  assert.equal(Math.round(summary.providers[1].costUsd * 100) / 100, 3.84);
  assert.equal(summary.providers[1].costCount, 3);
  assert.equal(summary.providers[2].provider, 'byteplus');
  assert.equal(summary.providers[2].costCount, 0);

  const muse = summary.models.find((item) => item.modelId === 'meta/muse-video-2');
  assert.ok(muse);
  assert.equal(Math.round(muse.costUsd * 100) / 100, 1.44);
  assert.equal(muse.costCount, 2);
});

test('summarizes header quota pill across single and multiple providers', () => {
  const baseProvider = (overrides: Partial<ProviderQuotaSummary>): ProviderQuotaSummary => ({
    provider: 'openrouter',
    displayName: 'OpenRouter',
    status: 'ok',
    quotas: [],
    blockers: [],
    ...overrides
  });

  assert.equal(summarizeProviderQuotaPill([]), null);

  const singleOk = summarizeProviderQuotaPill([
    baseProvider({ effectiveRemainingUsd: 42.5, effectiveLimitSource: 'Account balance' })
  ]);
  assert.equal(singleOk?.status, 'ok');
  assert.equal(singleOk?.primary, '$42.50');
  assert.equal(singleOk?.secondary, 'OpenRouter left');

  const singleWarning = summarizeProviderQuotaPill([
    baseProvider({
      status: 'warning',
      effectiveRemainingUsd: 40,
      blockers: [{ code: 'key_expiring_soon', severity: 'warning', message: 'OpenRouter API key expires soon.' }]
    })
  ]);
  assert.equal(singleWarning?.status, 'warning');
  assert.match(singleWarning?.title ?? '', /expires soon/i);

  const singleBlockedZero = summarizeProviderQuotaPill([
    baseProvider({
      status: 'blocked',
      effectiveRemainingUsd: 0,
      blockers: [{ code: 'workspace_exhausted', severity: 'blocked', message: 'Workspace budget reached.' }]
    })
  ]);
  assert.equal(singleBlockedZero?.status, 'blocked');
  assert.equal(singleBlockedZero?.primary, '$0.00');
  assert.equal(singleBlockedZero?.secondary, 'OpenRouter');

  const singleBlockedPositive = summarizeProviderQuotaPill([
    baseProvider({
      status: 'blocked',
      effectiveRemainingUsd: 90,
      blockers: [{ code: 'key_expired', severity: 'blocked', message: 'OpenRouter API key has expired.' }]
    })
  ]);
  assert.equal(singleBlockedPositive?.status, 'blocked');
  assert.equal(singleBlockedPositive?.primary, 'Blocked');
  assert.equal(singleBlockedPositive?.secondary, 'OpenRouter');

  const multiOk = summarizeProviderQuotaPill([
    baseProvider({ provider: 'openrouter', displayName: 'OpenRouter', effectiveRemainingUsd: 42.5 }),
    baseProvider({ provider: 'byteplus', displayName: 'BytePlus', effectiveRemainingUsd: 17.5 })
  ]);
  assert.equal(multiOk?.status, 'ok');
  assert.equal(multiOk?.primary, '$60.00');
  assert.equal(multiOk?.secondary, '2 providers');

  const multiOkMixedUnits = summarizeProviderQuotaPill([
    baseProvider({ provider: 'openrouter', displayName: 'OpenRouter', effectiveRemainingUsd: 42.5 }),
    baseProvider({ provider: 'gemini', displayName: 'Gemini', status: 'ok' })
  ]);
  assert.equal(multiOkMixedUnits?.status, 'ok');
  assert.equal(multiOkMixedUnits?.primary, '$42.50');
  assert.equal(multiOkMixedUnits?.secondary, 'OpenRouter left');

  const multiWarnings = summarizeProviderQuotaPill([
    baseProvider({
      provider: 'openrouter',
      displayName: 'OpenRouter',
      status: 'warning',
      effectiveRemainingUsd: 1.25,
      blockers: [{ code: 'credits_low', severity: 'warning', message: 'Low credits.' }]
    }),
    baseProvider({
      provider: 'byteplus',
      displayName: 'BytePlus',
      status: 'warning',
      effectiveRemainingUsd: 0.8,
      blockers: [{ code: 'credits_low', severity: 'warning', message: 'Low credits.' }]
    })
  ]);
  assert.equal(multiWarnings?.status, 'warning');
  assert.equal(multiWarnings?.primary, '2 quota warnings');
  assert.equal(multiWarnings?.secondary, undefined);

  const multiMixedBlocked = summarizeProviderQuotaPill([
    baseProvider({ provider: 'openrouter', displayName: 'OpenRouter', status: 'blocked' }),
    baseProvider({ provider: 'gemini', displayName: 'Gemini', status: 'ok', effectiveRemainingUsd: 50 })
  ]);
  assert.equal(multiMixedBlocked?.status, 'blocked');
  assert.equal(multiMixedBlocked?.primary, 'Blocked');
  assert.equal(multiMixedBlocked?.secondary, 'OpenRouter');

  const multiMixedError = summarizeProviderQuotaPill([
    baseProvider({ provider: 'openrouter', displayName: 'OpenRouter', status: 'ok', effectiveRemainingUsd: 25 }),
    baseProvider({ provider: 'gemini', displayName: 'Gemini', status: 'error', error: 'Down' })
  ]);
  assert.equal(multiMixedError?.status, 'warning');
  assert.equal(multiMixedError?.primary, '1/2');
});

test('selects OpenRouter cost lookup IDs only for terminal jobs and verifies recent $0 failures across slow video runs', () => {
  const now = Date.parse('2026-12-25T00:20:00.000Z');
  const recent = '2026-12-25T00:19:00.000Z';
  const slowVideoCreatedAt = '2026-12-25T00:08:00.000Z'; // 12 minutes earlier (within 20m window)
  const old = '2026-12-24T23:00:00.000Z';
  const openRouterTask = {
    provider: 'openrouter' as const,
    taskId: 'gen-vid-123',
    generationId: 'gen-canonical-456',
    modelId: 'meta/muse-video-2'
  };

  assert.equal(
    openRouterCostLookupIdForGeneration({ status: 'failed', providerTask: openRouterTask, createdAt: recent }, { nowMs: now }),
    'gen-canonical-456'
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({ status: 'cancelled', providerTask: { ...openRouterTask, generationId: undefined }, createdAt: recent }, { nowMs: now }),
    'gen-vid-123'
  );
  // Active uploading jobs must not trigger premature client lookups before server-side finalization finishes.
  assert.equal(
    openRouterCostLookupIdForGeneration({ status: 'uploading', recovery: { modelId: 'meta/muse-video-2', providerTask: openRouterTask }, createdAt: recent }, { nowMs: now }),
    null
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({ status: 'running', providerTask: openRouterTask, createdAt: recent }, { nowMs: now }),
    null
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.45 },
      createdAt: recent
    }, { nowMs: now }),
    null
  );
  // Recent failed/cancelled non-BYOK $0 jobs (including >5m slow video runs or newly terminated jobs) are verified; old $0 ones are not.
  assert.equal(
    openRouterCostLookupIdForGeneration({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      createdAt: slowVideoCreatedAt
    }, { nowMs: now }),
    'gen-canonical-456'
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      createdAt: old
    }, { nowMs: now, terminatedAtMs: now - 5_000 }),
    'gen-canonical-456'
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
      createdAt: old
    }, { nowMs: now }),
    null
  );
  assert.equal(
    openRouterCostLookupIdForGeneration({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, isByok: true },
      createdAt: old
    }, { nowMs: now }),
    'gen-canonical-456'
  );
});

test('distinguishes billable failed usage from free $0 failures and gates usageMeter sync to terminal statuses', () => {
  assert.equal(hasBillableUsage(undefined), false);
  assert.equal(hasBillableUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }), false);
  assert.equal(hasBillableUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.35 }), true);
  assert.equal(hasBillableUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, isByok: true, upstreamCostUsd: 0.2 }), true);
  assert.equal(hasBillableUsage({ inputTokens: 120, outputTokens: 0, totalTokens: 120 }), true);

  const openRouterTask = {
    provider: 'openrouter' as const,
    taskId: 'gen-vid-sync-1',
    modelId: 'meta/muse-video-2'
  };
  // Non-terminal uploading jobs must never write premature $0 (or intermediate) records into usageMeter.
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'uploading',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
    }),
    false
  );
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'uploading',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.96 }
    }),
    false
  );
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
    }),
    false
  );
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'failed',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.35 }
    }),
    true
  );
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'cancelled',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0.18 }
    }),
    true
  );
  assert.equal(
    shouldSyncOpenRouterUsageRecord({
      status: 'complete',
      providerTask: openRouterTask,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 }
    }),
    true
  );
});


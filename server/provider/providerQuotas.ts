import type {
  ProviderCreditBalance,
  ProviderKeySpend,
  ProviderQuotaBlocker,
  ProviderQuotaCap,
  ProviderQuotasResponse,
  ProviderQuotaSummary,
  QuotaResetInterval,
  QuotaScope,
  QuotaSeverity
} from '../contracts.js';
import type { ModelProvider } from '../modelCatalog.js';
import { getConfiguredSecret, hasConfiguredOpenRouterProvider, ProviderConfigError, type OpenRouterConfig, type ProviderConfig } from '../providerConfig.js';
import { HttpStatusError, isTransientError, isTransientHttpStatus, parseRetryAfterMs, withRetry, type RetryPolicy } from '../retry.js';

const DEFAULT_QUOTA_FETCH_TIMEOUT_MS = 6_000;
const DEFAULT_QUOTA_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2,
  baseDelayMs: 300,
  maxDelayMs: 1_000,
  factor: 2,
  jitter: 0.2
};
const BUDGET_WARNING_RATIO = 0.85;
const LOW_BALANCE_WARNING_USD = 1;
const KEY_EXPIRY_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

export interface ProviderQuotaFetchOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  retryPolicy?: RetryPolicy;
  timeoutMs?: number;
  now?: () => number;
}

export interface ProviderQuotaFetcher {
  readonly provider: ModelProvider;
  readonly displayName: string;
  isConfigured(config: ProviderConfig): boolean;
  fetch(config: ProviderConfig, options?: ProviderQuotaFetchOptions): Promise<ProviderQuotaSummary>;
}

interface OpenRouterBudgetRaw {
  scope: string;
  guardrail_id?: string | null;
  budget_id?: string | null;
  limit_usd: number;
  spend_usd: number;
  remaining_usd: number;
  reset_interval?: string | null;
  resets_at?: string | null;
  include_byok?: boolean;
}

interface OpenRouterKeyData {
  label?: string;
  isManagementKey?: boolean;
  isFreeTier?: boolean;
  expiresAt?: string;
  organizationId?: string;
  workspaceId?: string | null;
  allowedDataRegions?: string[];
  limit?: number;
  limitReset?: QuotaResetInterval;
  limitRemaining?: number;
  includeByokInLimit?: boolean;
  keySpend?: ProviderKeySpend;
  byokWindowSpend?: { total?: number; daily?: number; weekly?: number; monthly?: number };
  budgets: OpenRouterBudgetRaw[];
  effectiveBudget?: OpenRouterBudgetRaw;
  freeModelDailyRequests?: { used: number; limit: number; remaining: number };
}

type JsonFetchResult =
  | { ok: true; data: unknown }
  | { ok: false; status: number; message: string };

export const openRouterQuotaFetcher: ProviderQuotaFetcher = {
  provider: 'openrouter',
  displayName: 'OpenRouter',
  isConfigured(config) {
    return hasConfiguredOpenRouterProvider(config);
  },
  async fetch(config, options = {}) {
    const nowMs = (options.now ?? Date.now)();
    const openRouter = config.providers.openrouter;
    if (!openRouter) {
      return errorSummary('openrouter', 'OpenRouter', 'OpenRouter provider is not configured.');
    }
    return fetchOpenRouterQuotaSummary(openRouter, options, nowMs);
  }
};

export const DEFAULT_PROVIDER_QUOTA_FETCHERS: readonly ProviderQuotaFetcher[] = [
  openRouterQuotaFetcher
];

export async function fetchAllProviderQuotas(
  config: ProviderConfig,
  options: ProviderQuotaFetchOptions & {
    fetchers?: readonly ProviderQuotaFetcher[];
  } = {}
): Promise<ProviderQuotasResponse> {
  const nowMs = (options.now ?? Date.now)();
  const fetchedAt = new Date(nowMs).toISOString();
  const fetchers = (options.fetchers ?? DEFAULT_PROVIDER_QUOTA_FETCHERS).filter((fetcher) => fetcher.isConfigured(config));

  const providers = await Promise.all(
    fetchers.map(async (fetcher) => {
      try {
        return await fetcher.fetch(config, options);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        return errorSummary(fetcher.provider, fetcher.displayName, safeErrorMessage(error));
      }
    })
  );

  return { ok: true, fetchedAt, providers };
}

async function fetchOpenRouterQuotaSummary(
  config: OpenRouterConfig,
  options: ProviderQuotaFetchOptions,
  nowMs: number
): Promise<ProviderQuotaSummary> {
  let apiKey: string;
  try {
    apiKey = getConfiguredSecret(config.apiKeyEnv, 'OpenRouter API key').trim();
  } catch (error) {
    const message = error instanceof ProviderConfigError
      ? `${error.message}${error.details ? `: ${error.details}` : ''}`
      : safeErrorMessage(error);
    return errorSummary('openrouter', 'OpenRouter', message);
  }

  const secrets = [apiKey];
  const managementKey = config.managementApiKeyEnv ? process.env[config.managementApiKeyEnv]?.trim() : undefined;
  if (managementKey && managementKey !== apiKey) secrets.push(managementKey);

  const fetchImpl = options.fetchImpl ?? fetch;
  const retryPolicy = options.retryPolicy ?? DEFAULT_QUOTA_RETRY_POLICY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUOTA_FETCH_TIMEOUT_MS;
  const signal = options.signal;

  const [keySettled, creditsSettled] = await Promise.allSettled([
    fetchOpenRouterJson(`${config.baseUrl}/api/v1/key`, config, apiKey, secrets, fetchImpl, retryPolicy, timeoutMs, signal),
    fetchOpenRouterJson(`${config.baseUrl}/api/v1/credits`, config, apiKey, secrets, fetchImpl, retryPolicy, timeoutMs, signal)
  ]);

  if (signal?.aborted) throw new Error('Provider quota lookup cancelled.');

  if (keySettled.status === 'rejected') {
    return errorSummary('openrouter', 'OpenRouter', safeErrorMessage(keySettled.reason, secrets));
  }
  const keyRes = keySettled.value;
  if (!keyRes.ok) {
    if (keyRes.status === 401) {
      return {
        provider: 'openrouter',
        displayName: 'OpenRouter',
        status: 'blocked',
        quotas: [],
        blockers: [{
          code: 'invalid_api_key',
          severity: 'blocked',
          message: 'OpenRouter API key was rejected (invalid or revoked).'
        }]
      };
    }
    return errorSummary('openrouter', 'OpenRouter', keyRes.message);
  }

  const keyData = parseOpenRouterKeyPayload(keyRes.data);
  if (!keyData) {
    return errorSummary('openrouter', 'OpenRouter', 'OpenRouter did not return a valid API key payload.');
  }

  let creditsResult = creditsSettled.status === 'fulfilled' ? creditsSettled.value : undefined;
  let creditsError = creditsSettled.status === 'rejected' ? creditsSettled.reason : undefined;

  if (creditsResult && !creditsResult.ok && creditsResult.status === 403 && managementKey && managementKey !== apiKey) {
    try {
      creditsResult = await fetchOpenRouterJson(
        `${config.baseUrl}/api/v1/credits`,
        config,
        managementKey,
        secrets,
        fetchImpl,
        retryPolicy,
        timeoutMs,
        signal
      );
      creditsError = undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      creditsError = error;
    }
  }

  let credits: ProviderCreditBalance | undefined;
  let creditsUnavailableReason: string | undefined;
  if (creditsError) {
    creditsUnavailableReason = 'Account credit balance lookup failed temporarily.';
  } else if (creditsResult) {
    if (creditsResult.ok) {
      credits = parseOpenRouterCreditsPayload(creditsResult.data);
      if (!credits) {
        creditsUnavailableReason = 'OpenRouter did not return a valid credit balance payload.';
      }
    } else if (creditsResult.status === 403) {
      creditsUnavailableReason = config.managementApiKeyEnv
        ? `Account credit balance requires an account-level management key (${config.managementApiKeyEnv}) or org admin key.`
        : 'Account credit balance requires a personal key, org admin key, or configured managementApiKeyEnv.';
    } else if (creditsResult.status === 401) {
      creditsUnavailableReason = 'Account credit balance could not be read with the configured credentials.';
    } else {
      creditsUnavailableReason = creditsResult.message;
    }
  }

  return buildOpenRouterSummary({
    nowMs,
    keyData,
    credits,
    creditsUnavailableReason
  });
}

function buildOpenRouterSummary(input: {
  nowMs: number;
  keyData: OpenRouterKeyData;
  credits?: ProviderCreditBalance;
  creditsUnavailableReason?: string;
}): ProviderQuotaSummary {
  const { nowMs, keyData, credits, creditsUnavailableReason } = input;
  const quotas: ProviderQuotaCap[] = [];
  const blockers: ProviderQuotaBlocker[] = [];
  const notes: string[] = [];

  if (keyData.isManagementKey) {
    blockers.push({
      code: 'management_key',
      severity: 'blocked',
      message: 'Configured OpenRouter key is a management key and cannot run inference requests.'
    });
  }

  if (keyData.expiresAt) {
    const expiresMs = Date.parse(keyData.expiresAt);
    if (Number.isFinite(expiresMs)) {
      if (expiresMs <= nowMs) {
        blockers.push({
          code: 'key_expired',
          severity: 'blocked',
          message: 'OpenRouter API key has expired.',
          resetsAt: keyData.expiresAt
        });
      } else if (expiresMs - nowMs <= KEY_EXPIRY_WARNING_MS) {
        blockers.push({
          code: 'key_expiring_soon',
          severity: 'warning',
          message: 'OpenRouter API key expires soon.',
          resetsAt: keyData.expiresAt
        });
      }
    }
  }

  if (keyData.allowedDataRegions !== undefined) {
    if (keyData.allowedDataRegions.length === 0) {
      blockers.push({
        code: 'no_allowed_regions',
        severity: 'blocked',
        message: 'No data regions are permitted by guardrail policies for this API key.'
      });
    } else if (!keyData.allowedDataRegions.includes('global')) {
      notes.push(`Allowed data regions: ${keyData.allowedDataRegions.join(', ')}.`);
    }
  }

  if (keyData.organizationId && keyData.workspaceId === null) {
    blockers.push({
      code: 'no_active_workspace',
      severity: 'warning',
      message: 'No active workspace resolved for this organization API key (its workspace may have been deleted).'
    });
  }

  const enforcedCaps = buildEnforcedCaps(keyData);
  quotas.push(...enforcedCaps);

  for (const cap of enforcedCaps) {
    const intervalTag = cap.resetInterval ? ` (${cap.resetInterval})` : '';
    if (cap.status === 'blocked') {
      blockers.push({
        code: `${cap.scope}_exhausted`,
        severity: 'blocked',
        message: `${cap.label}${intervalTag} reached (${formatUsdPlain(cap.used)} / ${formatUsdPlain(cap.limit)}).`,
        ...(cap.resetsAt ? { resetsAt: cap.resetsAt } : {})
      });
    } else if (cap.status === 'warning') {
      const pct = cap.limit > 0 ? Math.min(99, Math.round((cap.used / cap.limit) * 100)) : 100;
      blockers.push({
        code: `${cap.scope}_low`,
        severity: 'warning',
        message: `${cap.label}${intervalTag} is ${pct}% used (${formatUsdPlain(cap.remaining)} remaining).`,
        ...(cap.resetsAt ? { resetsAt: cap.resetsAt } : {})
      });
    }
  }

  if (keyData.freeModelDailyRequests && keyData.freeModelDailyRequests.limit > 0) {
    const free = keyData.freeModelDailyRequests;
    quotas.push({
      id: 'openrouter:free_model_daily_requests',
      label: 'Free-model requests',
      scope: 'free_tier',
      unit: 'requests',
      limit: free.limit,
      used: free.used,
      remaining: free.remaining,
      resetInterval: 'daily',
      isAdvisory: true,
      status: free.remaining <= 0 ? 'warning' : 'ok'
    });
  }

  if (credits) {
    const hasGrantBalance = credits.grantRemaining !== undefined && credits.grantRemaining > 0;
    if (credits.remaining < 0) {
      blockers.push({
        code: 'negative_balance',
        severity: 'blocked',
        message: `Account credit balance is negative (${formatSignedUsdPlain(credits.remaining)}). Add credits to resume requests.`
      });
    } else if (credits.remaining <= 0 && !hasGrantBalance) {
      blockers.push({
        code: 'credits_exhausted',
        severity: 'blocked',
        message: 'No OpenRouter credits remaining ($0.00). Add credits to run paid generations.'
      });
    } else if (credits.remaining <= 0 && hasGrantBalance) {
      blockers.push({
        code: 'grants_only',
        severity: 'warning',
        message: `Purchased balance is $0.00; active grant credits (${formatUsdPlain(credits.grantRemaining!)}) may carry model or provider restrictions.`
      });
    } else if (credits.remaining < LOW_BALANCE_WARNING_USD) {
      blockers.push({
        code: 'credits_low',
        severity: 'warning',
        message: hasGrantBalance
          ? `Low purchased credit balance (${formatUsdPlain(credits.remaining)} remaining; active grants may have model restrictions).`
          : `Low OpenRouter credit balance (${formatUsdPlain(credits.remaining)} remaining).`
      });
    }
  }

  const effectiveCap = enforcedCaps.find((cap) => cap.isEffective);

  let accountSpendable: number | undefined;
  let accountSource: string | undefined;
  if (credits) {
    const hasGrantBalance = credits.grantRemaining !== undefined && credits.grantRemaining > 0;
    if (credits.remaining === 0 && hasGrantBalance) {
      accountSpendable = credits.grantRemaining!;
      accountSource = 'Grant credits';
    } else {
      accountSpendable = credits.remaining;
      accountSource = 'Account balance';
    }
  }

  let effectiveRemainingUsd: number | undefined;
  let effectiveLimitSource: string | undefined;
  if (accountSpendable !== undefined && effectiveCap !== undefined) {
    if (effectiveCap.remaining < accountSpendable) {
      effectiveRemainingUsd = effectiveCap.remaining;
      effectiveLimitSource = formatCapSource(effectiveCap);
    } else {
      effectiveRemainingUsd = accountSpendable;
      effectiveLimitSource = accountSource;
    }
  } else if (accountSpendable !== undefined) {
    effectiveRemainingUsd = accountSpendable;
    effectiveLimitSource = accountSource;
  } else if (effectiveCap !== undefined) {
    effectiveRemainingUsd = effectiveCap.remaining;
    effectiveLimitSource = formatCapSource(effectiveCap);
  }

  notes.push('In-flight spending holds (402) and enterprise RPM/TPM capacity buckets (429 headers) are dynamic and only reported during active requests.');

  const status: ProviderQuotaSummary['status'] = blockers.some((item) => item.severity === 'blocked')
    ? 'blocked'
    : blockers.some((item) => item.severity === 'warning')
      ? 'warning'
      : 'ok';

  return {
    provider: 'openrouter',
    displayName: 'OpenRouter',
    status,
    ...(keyData.label ? { keyLabel: keyData.label } : {}),
    ...(keyData.isFreeTier !== undefined ? { isFreeTier: keyData.isFreeTier } : {}),
    ...(keyData.expiresAt ? { expiresAt: keyData.expiresAt } : {}),
    ...(credits ? { credits } : {}),
    ...(creditsUnavailableReason ? { creditsUnavailableReason } : {}),
    ...(keyData.keySpend ? { keySpend: keyData.keySpend } : {}),
    ...(effectiveRemainingUsd !== undefined ? { effectiveRemainingUsd } : {}),
    ...(effectiveLimitSource ? { effectiveLimitSource } : {}),
    quotas,
    blockers,
    notes
  };
}

function buildEnforcedCaps(keyData: OpenRouterKeyData): ProviderQuotaCap[] {
  const rawBudgets = [...keyData.budgets];
  let matchedEffectiveIndex = -1;
  if (keyData.effectiveBudget) {
    matchedEffectiveIndex = rawBudgets.findIndex((budget) => budgetsMatch(budget, keyData.effectiveBudget!));
    if (matchedEffectiveIndex === -1) {
      matchedEffectiveIndex = rawBudgets.length;
      rawBudgets.push(keyData.effectiveBudget);
    }
  }

  const caps: ProviderQuotaCap[] = rawBudgets.map((budget, index) => {
    const scope = normalizeScope(budget.scope);
    const resetInterval = normalizeResetInterval(budget.reset_interval);
    const remaining = roundUsd(budget.remaining_usd);
    const limit = roundUsd(budget.limit_usd);
    const used = roundUsd(budget.spend_usd);
    return {
      id: `openrouter:${budget.scope}:${budget.budget_id ?? budget.guardrail_id ?? 'none'}:${resetInterval}:${index}`,
      label: scopeLabel(budget.scope),
      scope,
      unit: 'usd',
      limit,
      used,
      remaining,
      resetInterval,
      ...(budget.resets_at ? { resetsAt: budget.resets_at } : {}),
      ...(budget.include_byok ? { includeByok: true } : {}),
      ...(index === matchedEffectiveIndex ? { isEffective: true } : {}),
      status: capSeverity(used, limit, remaining)
    };
  });

  // Fallback for keys/responses where per-key limit is returned on top-level fields without a `key_limit` entry in `budgets`.
  const hasKeyLimitInBudgets = caps.some((cap) => cap.scope === 'key_limit');
  if (!hasKeyLimitInBudgets && keyData.limit !== undefined) {
    const limit = roundUsd(keyData.limit);
    let remaining: number;
    let used: number;
    if (keyData.limitRemaining !== undefined) {
      remaining = roundUsd(keyData.limitRemaining);
      used = roundUsd(Math.max(0, limit - remaining));
    } else {
      used = roundUsd(windowSpendForReset(keyData, keyData.limitReset, Boolean(keyData.includeByokInLimit)));
      remaining = roundUsd(limit - used);
    }
    const fallbackCap: ProviderQuotaCap = {
      id: `openrouter:key_limit:self:${keyData.limitReset ?? 'lifetime'}`,
      label: scopeLabel('key_limit'),
      scope: 'key_limit',
      unit: 'usd',
      limit,
      used,
      remaining,
      resetInterval: keyData.limitReset ?? 'lifetime',
      ...(keyData.includeByokInLimit ? { includeByok: true } : {}),
      status: capSeverity(used, limit, remaining)
    };
    caps.push(fallbackCap);
    if (matchedEffectiveIndex !== -1 && fallbackCap.remaining < caps[matchedEffectiveIndex].remaining) {
      delete caps[matchedEffectiveIndex].isEffective;
      fallbackCap.isEffective = true;
    }
  }

  if (matchedEffectiveIndex === -1 && caps.length > 0) {
    let tightestIndex = 0;
    for (let i = 1; i < caps.length; i += 1) {
      if (caps[i].remaining < caps[tightestIndex].remaining) tightestIndex = i;
    }
    caps[tightestIndex].isEffective = true;
  }

  return caps;
}

function budgetsMatch(a: OpenRouterBudgetRaw, b: OpenRouterBudgetRaw): boolean {
  return a.scope === b.scope
    && (a.budget_id ?? null) === (b.budget_id ?? null)
    && (a.guardrail_id ?? null) === (b.guardrail_id ?? null)
    && (a.reset_interval ?? null) === (b.reset_interval ?? null)
    && Math.abs(a.limit_usd - b.limit_usd) < 1e-6
    && Math.abs(a.remaining_usd - b.remaining_usd) < 1e-6;
}

function windowSpendForReset(
  keyData: OpenRouterKeyData,
  reset: QuotaResetInterval | undefined,
  includeByok: boolean
): number {
  const spend = keyData.keySpend;
  const byok = keyData.byokWindowSpend;
  const pick = (base: number | undefined, ext: number | undefined) => (base ?? 0) + (includeByok ? (ext ?? 0) : 0);
  switch (reset) {
    case 'daily': return pick(spend?.daily, byok?.daily);
    case 'weekly': return pick(spend?.weekly, byok?.weekly);
    case 'monthly': return pick(spend?.monthly, byok?.monthly);
    default: return pick(spend?.total, byok?.total);
  }
}

function capSeverity(used: number, limit: number, remaining: number): QuotaSeverity {
  if (remaining <= 0) return 'blocked';
  if (limit > 0 && used / limit >= BUDGET_WARNING_RATIO) return 'warning';
  return 'ok';
}

function creditsSeverity(remaining: number, grantRemaining: number | undefined): QuotaSeverity {
  const hasGrantBalance = grantRemaining !== undefined && grantRemaining > 0;
  if (remaining < 0 || (remaining <= 0 && !hasGrantBalance)) return 'blocked';
  if (remaining < LOW_BALANCE_WARNING_USD) return 'warning';
  return 'ok';
}

function normalizeScope(scope: string): QuotaScope {
  switch (scope) {
    case 'workspace':
    case 'workspace_default_member':
    case 'workspace_default_key':
    case 'member':
    case 'api_key':
    case 'key_limit':
      return scope;
    default:
      return 'other';
  }
}

function scopeLabel(scope: string): string {
  switch (scope) {
    case 'workspace': return 'Workspace budget';
    case 'workspace_default_member': return 'Workspace default (member)';
    case 'workspace_default_key': return 'Workspace default (key)';
    case 'member': return 'Member guardrail';
    case 'api_key': return 'Key guardrail';
    case 'key_limit': return 'API key limit';
    default: {
      const cleaned = scope.replace(/[_-]+/g, ' ').trim();
      return cleaned ? `${cleaned[0].toUpperCase()}${cleaned.slice(1)}` : 'Spend cap';
    }
  }
}

function formatCapSource(cap: ProviderQuotaCap): string {
  if (!cap.resetInterval || cap.resetInterval === 'lifetime') return cap.label;
  return `${cap.label} (${cap.resetInterval})`;
}

function normalizeResetInterval(value: string | null | undefined): QuotaResetInterval {
  switch (value?.toLowerCase()) {
    case 'daily': return 'daily';
    case 'weekly': return 'weekly';
    case 'monthly': return 'monthly';
    default: return 'lifetime';
  }
}

const RECOGNIZED_KEY_FIELDS = ['usage', 'limit', 'budgets', 'label', 'is_free_tier', 'is_management_key', 'is_provisioning_key'];

function parseOpenRouterKeyPayload(payload: unknown): OpenRouterKeyData | undefined {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  if (!data) return undefined;
  if (!RECOGNIZED_KEY_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(data, field))) {
    return undefined;
  }

  const usage = finiteNumber(data.usage);
  const usageDaily = finiteNumber(data.usage_daily);
  const usageWeekly = finiteNumber(data.usage_weekly);
  const usageMonthly = finiteNumber(data.usage_monthly);
  const byokUsage = finiteNumber(data.byok_usage);
  const byokDaily = finiteNumber(data.byok_usage_daily);
  const byokWeekly = finiteNumber(data.byok_usage_weekly);
  const byokMonthly = finiteNumber(data.byok_usage_monthly);

  const keySpend: ProviderKeySpend | undefined = usage !== undefined
    ? {
        total: roundUsd(usage),
        ...(usageDaily !== undefined ? { daily: roundUsd(usageDaily) } : {}),
        ...(usageWeekly !== undefined ? { weekly: roundUsd(usageWeekly) } : {}),
        ...(usageMonthly !== undefined ? { monthly: roundUsd(usageMonthly) } : {}),
        ...(byokUsage !== undefined && byokUsage > 0 ? { byokTotal: roundUsd(byokUsage) } : {})
      }
    : undefined;

  const byokWindowSpend = (byokUsage !== undefined || byokDaily !== undefined || byokWeekly !== undefined || byokMonthly !== undefined)
    ? { total: byokUsage, daily: byokDaily, weekly: byokWeekly, monthly: byokMonthly }
    : undefined;

  const budgets = Array.isArray(data.budgets)
    ? data.budgets.map(parseBudget).filter((item): item is OpenRouterBudgetRaw => item !== undefined)
    : [];
  const effectiveBudget = parseBudget(data.effective_budget);

  const freeRaw = asRecord(data.free_model_daily_requests);
  const freeUsed = finiteNumber(freeRaw?.used);
  const freeLimit = finiteNumber(freeRaw?.limit);
  const freeRemaining = finiteNumber(freeRaw?.remaining);
  const freeModelDailyRequests = freeUsed !== undefined && freeLimit !== undefined
    ? {
        used: Math.max(0, Math.round(freeUsed)),
        limit: Math.max(0, Math.round(freeLimit)),
        remaining: Math.max(0, Math.round(freeRemaining ?? (freeLimit - freeUsed)))
      }
    : undefined;

  const allowedDataRegions = Array.isArray(data.allowed_data_regions)
    ? data.allowed_data_regions.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    : undefined;

  const isManagementKey = data.is_management_key === true || data.is_provisioning_key === true;

  return {
    label: nonEmptyString(data.label),
    isManagementKey,
    isFreeTier: typeof data.is_free_tier === 'boolean' ? data.is_free_tier : undefined,
    expiresAt: nonEmptyString(data.expires_at),
    organizationId: nonEmptyString(data.organization_id),
    workspaceId: nonEmptyString(data.workspace_id) ?? (data.workspace_id === null ? null : undefined),
    allowedDataRegions,
    limit: finiteNumber(data.limit),
    limitReset: data.limit_reset === null || typeof data.limit_reset === 'string' ? normalizeResetInterval(data.limit_reset) : undefined,
    limitRemaining: finiteNumber(data.limit_remaining),
    includeByokInLimit: typeof data.include_byok_in_limit === 'boolean' ? data.include_byok_in_limit : undefined,
    keySpend,
    byokWindowSpend,
    budgets,
    effectiveBudget,
    freeModelDailyRequests
  };
}

function parseBudget(value: unknown): OpenRouterBudgetRaw | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const scope = nonEmptyString(record.scope);
  const limitUsd = finiteNumber(record.limit_usd);
  const spendUsd = finiteNumber(record.spend_usd);
  if (!scope || limitUsd === undefined || spendUsd === undefined) return undefined;
  const remainingUsd = finiteNumber(record.remaining_usd) ?? (limitUsd - spendUsd);
  return {
    scope,
    guardrail_id: nonEmptyString(record.guardrail_id) ?? null,
    budget_id: nonEmptyString(record.budget_id) ?? null,
    limit_usd: limitUsd,
    spend_usd: spendUsd,
    remaining_usd: remainingUsd,
    reset_interval: nonEmptyString(record.reset_interval) ?? null,
    resets_at: nonEmptyString(record.resets_at) ?? null,
    include_byok: record.include_byok === true
  };
}

function parseOpenRouterCreditsPayload(payload: unknown): ProviderCreditBalance | undefined {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  if (!data) return undefined;
  const totalCredits = finiteNumber(data.total_credits);
  const totalUsage = finiteNumber(data.total_usage);
  if (totalCredits === undefined || totalUsage === undefined) return undefined;

  const remaining = roundUsd(totalCredits - totalUsage);
  const grantCredits = finiteNumber(data.grant_credits);
  const grantUsage = finiteNumber(data.grant_usage);
  const hasGrants = grantCredits !== undefined && grantCredits > 0;
  const grantRemaining = hasGrants ? roundUsd(grantCredits - (grantUsage ?? 0)) : undefined;

  return {
    total: roundUsd(totalCredits),
    used: roundUsd(totalUsage),
    remaining,
    status: creditsSeverity(remaining, grantRemaining),
    ...(hasGrants ? {
      grantTotal: roundUsd(grantCredits),
      grantRemaining
    } : {})
  };
}

async function fetchOpenRouterJson(
  url: string,
  config: OpenRouterConfig,
  apiKey: string,
  secrets: readonly string[],
  fetchImpl: typeof fetch,
  retryPolicy: RetryPolicy,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<JsonFetchResult> {
  return withRetry(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('OpenRouter quota request timed out.')), timeoutMs);
    const abortFromParent = () => controller.abort(signal?.reason ?? new Error('OpenRouter quota request cancelled.'));
    try {
      if (signal?.aborted) abortFromParent();
      else signal?.addEventListener('abort', abortFromParent, { once: true });

      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        'X-Title': config.appName ?? 'Lucidio Studio'
      };
      if (config.siteUrl) headers['HTTP-Referer'] = config.siteUrl;

      const response = await fetchImpl(url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal
      });
      const parsed = await parseJson(response);
      if (!response.ok) {
        if (isTransientHttpStatus(response.status)) {
          throw new HttpStatusError(
            `OpenRouter quota request failed (${response.status}).`,
            response.status,
            parseRetryAfterMs(response.headers.get('retry-after'))
          );
        }
        return {
          ok: false,
          status: response.status,
          message: safeUpstreamError(response.status, parsed, secrets)
        };
      }
      return { ok: true, data: parsed };
    } catch (error) {
      if (error instanceof HttpStatusError) throw error;
      if (controller.signal.aborted && controller.signal.reason instanceof Error) {
        throw controller.signal.reason;
      }
      if (controller.signal.aborted && error instanceof Error && error.name === 'AbortError') {
        throw new Error('OpenRouter quota request timed out.');
      }
      throw new Error(`OpenRouter quota request failed: ${safeErrorMessage(error, secrets)}`, { cause: error });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromParent);
    }
  }, {
    policy: retryPolicy,
    signal,
    isRetryable: (error) => isTransientError(error, signal)
  });
}

function errorSummary(
  provider: ModelProvider,
  displayName: string,
  error: string
): ProviderQuotaSummary {
  return {
    provider,
    displayName,
    status: 'error',
    quotas: [],
    blockers: [],
    error
  };
}

async function parseJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function roundUsd(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatUsdPlain(value: number): string {
  const clean = Math.max(0, roundUsd(value));
  if (clean === 0) return '$0.00';
  if (clean < 0.0001) return '<$0.0001';
  const rounded4 = Math.round(clean * 10_000) / 10_000;
  if (rounded4 < 1) {
    return `$${rounded4.toFixed(4).replace(/(\.\d{2,}?)0+$/, '$1')}`;
  }
  return `$${rounded4.toFixed(2)}`;
}

function formatSignedUsdPlain(value: number): string {
  const clean = roundUsd(value);
  if (clean === 0) return '$0.00';
  if (clean < 0) {
    const abs = Math.abs(clean);
    return abs < 0.0001 ? '-$0.0001' : `-${formatUsdPlain(abs)}`;
  }
  return formatUsdPlain(clean);
}

function safeUpstreamError(status: number, parsed: unknown, secrets: readonly string[]): string {
  const record = asRecord(parsed);
  const nested = asRecord(record?.error);
  const message = nonEmptyString(nested?.message) ?? nonEmptyString(record?.message) ?? `OpenRouter returned HTTP ${status}.`;
  return redact(message, secrets).slice(0, 240);
}

function safeErrorMessage(error: unknown, secrets: readonly string[] = []): string {
  return redact(error instanceof Error ? error.message : String(error), secrets).slice(0, 240);
}

function redact(value: string, secrets: readonly string[] = []): string {
  let result = value;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join('[redacted]');
  }
  return result
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/sk-or-[A-Za-z0-9_-]+/gi, 'sk-or-[redacted]')
    .replace(/https?:\/\/\S+/gi, '[redacted-url]');
}

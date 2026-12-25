import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ProviderConfig } from '../providerConfig.js';
import type { RetryPolicy } from '../retry.js';
import { fetchAllProviderQuotas, type ProviderQuotaFetcher } from './providerQuotas.js';

const noRetry: RetryPolicy = { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, factor: 1, jitter: 0 };

function baseConfig(overrides: Partial<ProviderConfig['providers']> = {}): ProviderConfig {
  return {
    providers: {
      openrouter: {
        baseUrl: 'https://openrouter.example.test',
        apiKeyEnv: 'TEST_OR_QUOTA_KEY',
        siteUrl: 'https://lucidio.example.test',
        appName: 'Lucidio Test'
      },
      ...overrides
    },
    storage: {
      provider: 'byteplus-tos',
      byteplusTos: {
        endpoint: 'https://tos.example.test',
        region: 'ap-southeast-1',
        bucket: 'test-bucket',
        accessKeyIdEnv: 'TEST_TOS_AK',
        secretAccessKeyEnv: 'TEST_TOS_SK',
        keyPrefix: 'generations',
        presignTtlSeconds: 900
      }
    }
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('providerQuotas (OpenRouter + multi-provider registry)', () => {
  it('combines GET /api/v1/key budgets and GET /api/v1/credits balances including grants and tighter effective budget', async () => {
    const prevKey = process.env.TEST_OR_QUOTA_KEY;
    process.env.TEST_OR_QUOTA_KEY = 'sk-or-test-inference';
    try {
      const seenUrls: string[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url === 'https://openrouter.example.test/api/v1/key') {
          return jsonResponse({
            data: {
              label: 'sk-or-v1-abc...789',
              is_management_key: false,
              is_free_tier: false,
              limit: 200,
              limit_reset: 'monthly',
              limit_remaining: 140,
              include_byok_in_limit: false,
              usage: 60,
              usage_daily: 4.25,
              usage_weekly: 18.5,
              usage_monthly: 60,
              byok_usage: 12.5,
              byok_usage_daily: 1.5,
              byok_usage_weekly: 5,
              byok_usage_monthly: 12.5,
              expires_at: '2027-06-01T00:00:00.000Z',
              organization_id: 'org-1',
              workspace_id: 'ws-123',
              allowed_data_regions: ['global', 'us'],
              budgets: [
                {
                  scope: 'workspace',
                  budget_id: 'bud-ws-monthly',
                  guardrail_id: null,
                  limit_usd: 100,
                  spend_usd: 88,
                  remaining_usd: 12,
                  reset_interval: 'monthly',
                  resets_at: '2027-01-01T00:00:00.000Z',
                  include_byok: true
                },
                {
                  scope: 'key_limit',
                  budget_id: null,
                  guardrail_id: null,
                  limit_usd: 200,
                  spend_usd: 60,
                  remaining_usd: 140,
                  reset_interval: 'monthly',
                  resets_at: '2027-01-01T00:00:00.000Z',
                  include_byok: false
                }
              ],
              effective_budget: {
                scope: 'workspace',
                budget_id: 'bud-ws-monthly',
                guardrail_id: null,
                limit_usd: 100,
                spend_usd: 88,
                remaining_usd: 12,
                reset_interval: 'monthly',
                resets_at: '2027-01-01T00:00:00.000Z',
                include_byok: true
              },
              free_model_daily_requests: { used: 3, limit: 1000, remaining: 997 }
            }
          });
        }
        if (url === 'https://openrouter.example.test/api/v1/credits') {
          return jsonResponse({
            data: {
              total_credits: 150,
              total_usage: 60,
              grant_credits: 250,
              grant_usage: 100
            }
          });
        }
        return jsonResponse({ error: { message: 'Not found' } }, 404);
      };

      const res = await fetchAllProviderQuotas(baseConfig(), {
        fetchImpl,
        retryPolicy: noRetry,
        now: () => Date.parse('2026-12-25T00:00:00.000Z')
      });

      assert.equal(res.ok, true);
      assert.equal(res.providers.length, 1);
      assert.deepEqual(seenUrls.sort(), [
        'https://openrouter.example.test/api/v1/credits',
        'https://openrouter.example.test/api/v1/key'
      ]);

      const or = res.providers[0];
      assert.equal(or.provider, 'openrouter');
      assert.equal(or.status, 'warning');
      assert.equal(or.keyLabel, 'sk-or-v1-abc...789');
      assert.deepEqual(or.credits, {
        total: 150,
        used: 60,
        remaining: 90,
        status: 'ok',
        grantTotal: 250,
        grantRemaining: 150
      });
      assert.equal(or.effectiveRemainingUsd, 12);
      assert.equal(or.effectiveLimitSource, 'Workspace budget (monthly)');
      assert.equal(or.keySpend?.daily, 4.25);
      assert.equal(or.keySpend?.byokTotal, 12.5);

      const enforced = or.quotas.filter((q) => !q.isAdvisory);
      assert.equal(enforced.length, 2);
      assert.equal(enforced[0].scope, 'workspace');
      assert.equal(enforced[0].isEffective, true);
      assert.equal(enforced[0].includeByok, true);
      assert.equal(enforced[0].status, 'warning');
      assert.equal(enforced[1].scope, 'key_limit');
      assert.equal(enforced[1].isEffective, undefined);

      const advisory = or.quotas.filter((q) => q.isAdvisory);
      assert.equal(advisory.length, 1);
      assert.equal(advisory[0].scope, 'free_tier');
      assert.equal(advisory[0].remaining, 997);

      assert.equal(or.blockers.some((b) => b.code === 'workspace_low' && b.severity === 'warning'), true);
    } finally {
      if (prevKey === undefined) delete process.env.TEST_OR_QUOTA_KEY;
      else process.env.TEST_OR_QUOTA_KEY = prevKey;
    }
  });

  it('does not flag workspace_id: null on personal accounts and picks tightest cap when effective_budget is null', async () => {
    const prevKey = process.env.TEST_OR_QUOTA_KEY;
    process.env.TEST_OR_QUOTA_KEY = 'sk-or-personal-key';
    try {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith('/api/v1/key')) {
          return jsonResponse({
            data: {
              label: 'sk-or-v1-per...001',
              organization_id: null,
              workspace_id: null,
              limit: 200,
              limit_reset: 'monthly',
              limit_remaining: 150,
              usage: 50,
              budgets: [
                {
                  scope: 'workspace',
                  budget_id: 'ws-cap',
                  guardrail_id: null,
                  limit_usd: 40,
                  spend_usd: 20,
                  remaining_usd: 20,
                  reset_interval: 'weekly',
                  resets_at: '2026-12-28T00:00:00.000Z',
                  include_byok: false
                }
              ],
              effective_budget: null
            }
          });
        }
        return jsonResponse({ data: { total_credits: 100, total_usage: 50 } });
      };

      const res = await fetchAllProviderQuotas(baseConfig(), { fetchImpl, retryPolicy: noRetry });
      const or = res.providers[0];
      assert.equal(or.status, 'ok');
      assert.equal(or.blockers.length, 0);
      assert.equal(or.effectiveRemainingUsd, 20);
      assert.equal(or.effectiveLimitSource, 'Workspace budget (weekly)');
      assert.equal(or.quotas.find((q) => q.scope === 'workspace')?.isEffective, true);
      assert.equal(or.quotas.find((q) => q.scope === 'key_limit')?.isEffective, undefined);

      // Tighter fallback key_limit must override a looser effective_budget
      const tighterFallback = await fetchAllProviderQuotas(baseConfig(), {
        retryPolicy: noRetry,
        fetchImpl: async (input) => {
          if (String(input).endsWith('/api/v1/key')) {
            return jsonResponse({
              data: {
                limit: 10,
                limit_reset: 'daily',
                limit_remaining: 5,
                usage: 5,
                budgets: [
                  {
                    scope: 'workspace',
                    budget_id: 'ws-cap',
                    guardrail_id: null,
                    limit_usd: 100,
                    spend_usd: 20,
                    remaining_usd: 80,
                    reset_interval: 'monthly',
                    resets_at: '2027-01-01T00:00:00.000Z',
                    include_byok: false
                  }
                ],
                effective_budget: {
                  scope: 'workspace',
                  budget_id: 'ws-cap',
                  guardrail_id: null,
                  limit_usd: 100,
                  spend_usd: 20,
                  remaining_usd: 80,
                  reset_interval: 'monthly',
                  resets_at: '2027-01-01T00:00:00.000Z',
                  include_byok: false
                }
              }
            });
          }
          return jsonResponse({ data: { total_credits: 200, total_usage: 20 } });
        }
      });
      const orTight = tighterFallback.providers[0];
      assert.equal(orTight.effectiveRemainingUsd, 5);
      assert.equal(orTight.effectiveLimitSource, 'API key limit (daily)');
      assert.equal(orTight.quotas.find((q) => q.scope === 'key_limit')?.isEffective, true);
      assert.equal(orTight.quotas.find((q) => q.scope === 'workspace')?.isEffective, undefined);
    } finally {
      if (prevKey === undefined) delete process.env.TEST_OR_QUOTA_KEY;
      else process.env.TEST_OR_QUOTA_KEY = prevKey;
    }
  });

  it('falls back gracefully on /api/v1/credits 403 and retries with optional managementApiKeyEnv when configured', async () => {
    const prevKey = process.env.TEST_OR_QUOTA_KEY;
    const prevMgmt = process.env.TEST_OR_MGMT_KEY;
    process.env.TEST_OR_QUOTA_KEY = 'sk-or-member-key';
    delete process.env.TEST_OR_MGMT_KEY;

    try {
      const seenCreditsAuth: string[] = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = String(input);
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        if (url === 'https://openrouter.example.test/api/v1/key') {
          return jsonResponse({
            data: {
              label: 'sk-or-v1-mem...001',
              limit: 50,
              limit_reset: 'weekly',
              limit_remaining: 32.5,
              include_byok_in_limit: false,
              usage: 17.5,
              usage_daily: 2,
              usage_weekly: 17.5,
              usage_monthly: 17.5,
              budgets: [],
              effective_budget: null,
              workspace_id: 'ws-org-1'
            }
          });
        }
        if (url === 'https://openrouter.example.test/api/v1/credits') {
          seenCreditsAuth.push(auth);
          if (auth === 'Bearer sk-or-mgmt-secret') {
            return jsonResponse({ data: { total_credits: 500, total_usage: 120 } });
          }
          return jsonResponse({ error: { code: 403, message: 'Only management keys can perform this operation' } }, 403);
        }
        return jsonResponse({}, 404);
      };

      const withoutMgmt = await fetchAllProviderQuotas(baseConfig(), { fetchImpl, retryPolicy: noRetry });
      const p1 = withoutMgmt.providers[0];
      assert.equal(p1.status, 'ok');
      assert.equal(p1.credits, undefined);
      assert.match(p1.creditsUnavailableReason ?? '', /managementApiKeyEnv|org admin/i);
      assert.equal(p1.effectiveRemainingUsd, 32.5);
      assert.equal(p1.effectiveLimitSource, 'API key limit (weekly)');
      assert.equal(p1.quotas.length, 1);
      assert.equal(p1.quotas[0].scope, 'key_limit');
      assert.equal(p1.quotas[0].used, 17.5);

      process.env.TEST_OR_MGMT_KEY = 'sk-or-mgmt-secret';
      const cfgWithMgmt = baseConfig({
        openrouter: {
          baseUrl: 'https://openrouter.example.test',
          apiKeyEnv: 'TEST_OR_QUOTA_KEY',
          managementApiKeyEnv: 'TEST_OR_MGMT_KEY'
        }
      });
      const withMgmt = await fetchAllProviderQuotas(cfgWithMgmt, { fetchImpl, retryPolicy: noRetry });
      const p2 = withMgmt.providers[0];
      assert.equal(p2.status, 'ok');
      assert.deepEqual(p2.credits, { total: 500, used: 120, remaining: 380, status: 'ok' });
      assert.equal(p2.creditsUnavailableReason, undefined);
      assert.equal(p2.effectiveRemainingUsd, 32.5);
      assert.equal(seenCreditsAuth.includes('Bearer sk-or-mgmt-secret'), true);
    } finally {
      if (prevKey === undefined) delete process.env.TEST_OR_QUOTA_KEY;
      else process.env.TEST_OR_QUOTA_KEY = prevKey;
      if (prevMgmt === undefined) delete process.env.TEST_OR_MGMT_KEY;
      else process.env.TEST_OR_MGMT_KEY = prevMgmt;
    }
  });

  it('surfaces every credit-blocking condition: negative balance, exhausted budget, expired key, management key, no regions, missing org workspace', async () => {
    const prevKey = process.env.TEST_OR_QUOTA_KEY;
    process.env.TEST_OR_QUOTA_KEY = 'sk-or-blocked-key';
    try {
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url === 'https://openrouter.example.test/api/v1/key') {
          return jsonResponse({
            data: {
              label: 'sk-or-v1-blk...999',
              is_management_key: true,
              expires_at: '2026-12-01T00:00:00.000Z',
              organization_id: 'org_abc',
              workspace_id: null,
              allowed_data_regions: [],
              usage: 100,
              budgets: [
                {
                  scope: 'member',
                  guardrail_id: 'g-1',
                  budget_id: null,
                  limit_usd: 50,
                  spend_usd: 50,
                  remaining_usd: 0,
                  reset_interval: 'daily',
                  resets_at: '2026-12-26T00:00:00.000Z',
                  include_byok: false
                }
              ],
              effective_budget: {
                scope: 'member',
                guardrail_id: 'g-1',
                budget_id: null,
                limit_usd: 50,
                spend_usd: 50,
                remaining_usd: 0,
                reset_interval: 'daily',
                resets_at: '2026-12-26T00:00:00.000Z',
                include_byok: false
              }
            }
          });
        }
        return jsonResponse({ data: { total_credits: 20, total_usage: 20.42 } });
      };

      const res = await fetchAllProviderQuotas(baseConfig(), {
        fetchImpl,
        retryPolicy: noRetry,
        now: () => Date.parse('2026-12-25T12:00:00.000Z')
      });
      const or = res.providers[0];
      assert.equal(or.status, 'blocked');
      assert.equal(or.credits?.remaining, -0.42);
      assert.equal(or.credits?.status, 'blocked');
      assert.equal(or.effectiveRemainingUsd, -0.42);

      const codes = new Set(or.blockers.map((b) => b.code));
      assert.equal(codes.has('management_key'), true);
      assert.equal(codes.has('key_expired'), true);
      assert.equal(codes.has('no_allowed_regions'), true);
      assert.equal(codes.has('no_active_workspace'), true);
      assert.equal(codes.has('member_exhausted'), true);
      assert.equal(codes.has('negative_balance'), true);
    } finally {
      if (prevKey === undefined) delete process.env.TEST_OR_QUOTA_KEY;
      else process.env.TEST_OR_QUOTA_KEY = prevKey;
    }
  });

  it('rejects malformed 200 /api/v1/key payloads as errors without calling management fallback, and handles grants, 401, and secret redaction', async () => {
    const prevKey = process.env.TEST_OR_QUOTA_KEY;
    const prevMgmt = process.env.TEST_OR_MGMT_KEY;
    process.env.TEST_OR_QUOTA_KEY = 'custom-raw-secret-token-xyz';
    process.env.TEST_OR_MGMT_KEY = 'custom-mgmt-secret-xyz';
    try {
      let mgmtFallbackCalled = false;
      const htmlKeyRes = await fetchAllProviderQuotas(
        baseConfig({
          openrouter: {
            baseUrl: 'https://openrouter.example.test',
            apiKeyEnv: 'TEST_OR_QUOTA_KEY',
            managementApiKeyEnv: 'TEST_OR_MGMT_KEY'
          }
        }),
        {
          retryPolicy: noRetry,
          fetchImpl: async (input, init) => {
            const url = String(input);
            const auth = new Headers(init?.headers).get('authorization') ?? '';
            if (auth.includes('custom-mgmt-secret-xyz')) mgmtFallbackCalled = true;
            if (url.endsWith('/api/v1/key')) {
              return new Response('<html>502 Bad Gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } });
            }
            return jsonResponse({ error: { message: 'Forbidden' } }, 403);
          }
        }
      );
      assert.equal(htmlKeyRes.providers[0].status, 'error');
      assert.match(htmlKeyRes.providers[0].error ?? '', /valid API key payload/i);
      assert.equal(mgmtFallbackCalled, false);

      // Grants-only balance + low purchased balance with grants
      const grantsOnlyRes = await fetchAllProviderQuotas(baseConfig(), {
        retryPolicy: noRetry,
        fetchImpl: async (input) => {
          if (String(input).endsWith('/api/v1/key')) {
            return jsonResponse({ data: { usage: 0, budgets: [], effective_budget: null } });
          }
          return jsonResponse({ data: { total_credits: 0, total_usage: 0, grant_credits: 50, grant_usage: 10 } });
        }
      });
      assert.equal(grantsOnlyRes.providers[0].status, 'warning');
      assert.equal(grantsOnlyRes.providers[0].credits?.status, 'warning');
      assert.equal(grantsOnlyRes.providers[0].effectiveRemainingUsd, 40);
      assert.equal(grantsOnlyRes.providers[0].effectiveLimitSource, 'Grant credits');
      assert.equal(grantsOnlyRes.providers[0].blockers.some((b) => b.code === 'grants_only'), true);

      const lowPurchasedWithGrantsRes = await fetchAllProviderQuotas(baseConfig(), {
        retryPolicy: noRetry,
        fetchImpl: async (input) => {
          if (String(input).endsWith('/api/v1/key')) {
            return jsonResponse({ data: { usage: 9.9, budgets: [], effective_budget: null } });
          }
          return jsonResponse({ data: { total_credits: 10, total_usage: 9.9, grant_credits: 50, grant_usage: 0 } });
        }
      });
      assert.equal(lowPurchasedWithGrantsRes.providers[0].status, 'warning');
      assert.equal(lowPurchasedWithGrantsRes.providers[0].blockers.some((b) => b.code === 'credits_low'), true);

      // Invalid 401 key & non-sk-or secret scrubbing
      const invalidKeyRes = await fetchAllProviderQuotas(baseConfig(), {
        retryPolicy: noRetry,
        fetchImpl: async () => jsonResponse({ error: { code: 401, message: 'Bad key custom-raw-secret-token-xyz' } }, 401)
      });
      assert.equal(invalidKeyRes.providers[0].status, 'blocked');
      assert.equal(invalidKeyRes.providers[0].blockers[0]?.code, 'invalid_api_key');
      assert.doesNotMatch(JSON.stringify(invalidKeyRes), /custom-raw-secret-token-xyz/);

      const serverErrRes = await fetchAllProviderQuotas(baseConfig(), {
        retryPolicy: noRetry,
        fetchImpl: async () => jsonResponse({ error: { message: 'Rejected custom-raw-secret-token-xyz' } }, 400)
      });
      assert.equal(serverErrRes.providers[0].status, 'error');
      assert.doesNotMatch(serverErrRes.providers[0].error ?? '', /custom-raw-secret-token-xyz/);

      delete process.env.TEST_OR_QUOTA_KEY;
      const missingEnvRes = await fetchAllProviderQuotas(baseConfig(), { retryPolicy: noRetry });
      assert.equal(missingEnvRes.providers[0].status, 'error');
      assert.match(missingEnvRes.providers[0].error ?? '', /TEST_OR_QUOTA_KEY/);
    } finally {
      if (prevKey === undefined) delete process.env.TEST_OR_QUOTA_KEY;
      else process.env.TEST_OR_QUOTA_KEY = prevKey;
      if (prevMgmt === undefined) delete process.env.TEST_OR_MGMT_KEY;
      else process.env.TEST_OR_MGMT_KEY = prevMgmt;
    }
  });

  it('isolates errors across multiple providers without losing healthy providers', async () => {
    const okFetcher: ProviderQuotaFetcher = {
      provider: 'openrouter',
      displayName: 'OpenRouter',
      isConfigured: () => true,
      async fetch() {
        return {
          provider: 'openrouter',
          displayName: 'OpenRouter',
          status: 'ok',
          effectiveRemainingUsd: 25,
          quotas: [],
          blockers: []
        };
      }
    };
    const throwingFetcher: ProviderQuotaFetcher = {
      provider: 'gemini',
      displayName: 'Gemini',
      isConfigured: () => true,
      async fetch() {
        throw new Error('Upstream timeout with Bearer top-secret');
      }
    };

    const all = await fetchAllProviderQuotas(baseConfig(), {
      fetchers: [okFetcher, throwingFetcher]
    });
    assert.equal(all.providers.length, 2);
    assert.equal(all.providers[0].status, 'ok');
    assert.equal(all.providers[1].status, 'error');
    assert.doesNotMatch(all.providers[1].error ?? '', /top-secret/);
  });
});

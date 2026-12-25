import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Activity, AlertCircle, AlertTriangle, ChevronDown, Info, RefreshCw } from 'lucide-react';
import type { ModelCatalog, ProviderQuotaCap, ProviderQuotaSummary, QuotaResetInterval } from '../types';
import type { ProviderQuotasState } from '../app/useProviderQuotas';
import { modelName } from '../lib/modelCatalog';
import {
  formatCostUsd,
  formatQuotaAmount,
  formatSignedUsd,
  formatTimeUntil,
  formatTokens,
  getUsageSnapshot,
  providerDisplayName,
  subscribeUsage,
  summarizeProviderQuotaPill
} from '../lib/usageMeter';

function intervalLabel(interval: QuotaResetInterval | undefined): string | null {
  switch (interval) {
    case 'daily': return 'Daily';
    case 'weekly': return 'Weekly';
    case 'monthly': return 'Monthly';
    case 'lifetime': return 'Lifetime';
    default: return null;
  }
}

function statusLabel(status: ProviderQuotaSummary['status']): string {
  switch (status) {
    case 'ok': return 'OK';
    case 'warning': return 'Warning';
    case 'blocked': return 'Blocked';
    case 'error': return 'Error';
  }
}

function formatAbsoluteTime(iso: string): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(parsed));
  } catch {
    return iso;
  }
}

function formatUpdatedTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(parsed));
  } catch {
    return null;
  }
}

function QuotaCapRow({ cap }: { cap: ProviderQuotaCap }) {
  const interval = intervalLabel(cap.resetInterval);
  const progressMax = cap.limit > 0 ? cap.limit : 1;
  const progressValue = cap.limit > 0 ? Math.min(Math.max(cap.used, 0), cap.limit) : progressMax;
  const resetCountdown = cap.resetsAt ? formatTimeUntil(cap.resetsAt) : null;
  const remainingText = cap.remaining <= 0
    ? (cap.remaining < 0 ? `${formatQuotaAmount(Math.abs(cap.remaining), cap.unit)} over` : 'Limit reached')
    : `${formatQuotaAmount(cap.remaining, cap.unit)} left`;

  return (
    <div className={`quota-cap ${cap.status}`}>
      <div className="quota-cap-head">
        <div className="quota-cap-title">
          <span>{cap.label}</span>
          {interval && <span className="quota-tag">{interval}</span>}
          {cap.isEffective && <span className="quota-tag effective">Active cap</span>}
          {cap.includeByok && <span className="quota-tag" title="External BYOK spend counts toward this limit">Incl. BYOK</span>}
        </div>
        <strong className={`quota-cap-remaining ${cap.status}`}>{remainingText}</strong>
      </div>
      <progress
        className="quota-progress"
        data-severity={cap.status}
        value={progressValue}
        max={progressMax}
        aria-label={`${cap.label}${interval ? ` (${interval})` : ''}: ${formatQuotaAmount(cap.used, cap.unit)} of ${formatQuotaAmount(cap.limit, cap.unit)} used`}
      />
      <div className="quota-cap-meta">
        <span>{formatQuotaAmount(cap.used, cap.unit)} / {formatQuotaAmount(cap.limit, cap.unit)}</span>
        {cap.resetsAt && resetCountdown && (
          <time dateTime={cap.resetsAt} title={`Resets ${formatAbsoluteTime(cap.resetsAt)}`}>
            {resetCountdown === 'now' ? 'Resets soon' : `Resets in ${resetCountdown}`}
          </time>
        )}
      </div>
    </div>
  );
}

function ProviderBalanceBox({ provider }: { provider: ProviderQuotaSummary }) {
  const credits = provider.credits;
  if (!credits && provider.effectiveRemainingUsd === undefined) return null;

  const isGrantsOnly = Boolean(credits && credits.remaining === 0 && (credits.grantRemaining ?? 0) > 0);
  const accountSpendable = credits ? (isGrantsOnly ? credits.grantRemaining! : credits.remaining) : undefined;
  const effectiveTighter = Boolean(
    accountSpendable !== undefined
    && provider.effectiveRemainingUsd !== undefined
    && provider.effectiveRemainingUsd < accountSpendable - 1e-6
  );
  const isBlocked = provider.status === 'blocked';

  let primaryLabel: string;
  let primaryFigure: string;
  let primarySeverity: 'ok' | 'warning' | 'blocked';
  let secondaryLabel: string | null = null;
  let secondaryValue: string | null = null;
  let secondaryIsNumeric = true;
  let progress: { value: number; max: number; severity: 'ok' | 'warning' | 'blocked'; label: string } | null = null;
  let subLeft: string | null = null;
  let subRight: { text: string; title?: string } | null = null;

  if (effectiveTighter || !credits) {
    const remaining = provider.effectiveRemainingUsd!;
    primaryLabel = isBlocked
      ? (remaining <= 0 ? 'Limit reached' : 'Cap remaining')
      : 'Usable now';
    primaryFigure = formatSignedUsd(remaining);
    primarySeverity = provider.status === 'error' ? 'blocked' : provider.status;
    if (credits && accountSpendable !== undefined) {
      secondaryLabel = isGrantsOnly ? 'Grant balance' : 'Account balance';
      secondaryValue = formatSignedUsd(accountSpendable);
      subLeft = provider.effectiveLimitSource ? `Capped by ${provider.effectiveLimitSource}` : 'Capped by enforced budget';
      if (!isGrantsOnly) {
        const extraGrants = (credits.grantRemaining ?? 0) > 0 ? ` · +${formatSignedUsd(credits.grantRemaining!)} grants` : '';
        subRight = { text: `Used ${formatCostUsd(credits.used)} / ${formatCostUsd(credits.total)}${extraGrants}` };
      }
    } else if (provider.effectiveLimitSource) {
      secondaryLabel = 'Enforced cap';
      secondaryValue = provider.effectiveLimitSource;
      secondaryIsNumeric = false;
    }
  } else {
    primaryLabel = isGrantsOnly ? 'Grant balance' : 'Available credits';
    primaryFigure = formatSignedUsd(accountSpendable!);
    primarySeverity = credits.status;
    secondaryLabel = isGrantsOnly ? 'Grant total' : 'Purchased';
    secondaryValue = formatCostUsd(isGrantsOnly ? (credits.grantTotal ?? 0) : credits.total);

    if (isGrantsOnly && credits.grantTotal && credits.grantTotal > 0) {
      const grantUsed = Math.max(0, credits.grantTotal - (credits.grantRemaining ?? 0));
      progress = {
        value: Math.min(grantUsed, credits.grantTotal),
        max: credits.grantTotal,
        severity: credits.status,
        label: `${provider.displayName} grant credit usage: ${formatCostUsd(grantUsed)} of ${formatCostUsd(credits.grantTotal)} used`
      };
      subLeft = 'Purchased balance $0.00 · grants may have model limits';
    } else {
      if (credits.total > 0) {
        progress = {
          value: Math.min(Math.max(credits.used, 0), credits.total),
          max: credits.total,
          severity: credits.status,
          label: `${provider.displayName} account credit usage: ${formatCostUsd(credits.used)} of ${formatCostUsd(credits.total)} used`
        };
      }
      subLeft = `Used ${formatCostUsd(credits.used)} of ${formatCostUsd(credits.total)}`;
      if ((credits.grantRemaining ?? 0) > 0) {
        subRight = {
          text: `+${formatSignedUsd(credits.grantRemaining!)} grants`,
          title: 'Active credit pool grants may expire or have model/provider restrictions'
        };
      }
    }
  }

  return (
    <div className="provider-balance-box">
      <div className="provider-balance-row">
        <div>
          <span className="provider-balance-label">{primaryLabel}</span>
          <strong className={`provider-balance-figure ${primarySeverity}`}>{primaryFigure}</strong>
        </div>
        {secondaryLabel && secondaryValue && (
          <div className="provider-balance-secondary">
            <span className="provider-balance-label">{secondaryLabel}</span>
            {secondaryIsNumeric ? <strong>{secondaryValue}</strong> : <span>{secondaryValue}</span>}
          </div>
        )}
      </div>
      {progress && (
        <progress
          className="quota-progress"
          data-severity={progress.severity}
          value={progress.value}
          max={progress.max}
          aria-label={progress.label}
        />
      )}
      {(subLeft || subRight) && (
        <div className="provider-balance-sub">
          {subLeft && <span>{subLeft}</span>}
          {subRight && <span title={subRight.title}>{subRight.text}</span>}
        </div>
      )}
    </div>
  );
}

function ProviderQuotaCard({ provider }: { provider: ProviderQuotaSummary }) {
  const enforcedQuotas = provider.quotas.filter((cap) => !cap.isAdvisory);
  const advisoryQuotas = provider.quotas.filter((cap) => cap.isAdvisory && (provider.isFreeTier || cap.used > 0 || cap.status !== 'ok'));
  const expiryCountdown = provider.expiresAt ? formatTimeUntil(provider.expiresAt) : null;

  return (
    <section className={`provider-quota-card ${provider.status}`} aria-label={`${provider.displayName} credits and quotas`}>
      <div className="provider-quota-head">
        <div className="provider-quota-identity">
          <strong>{provider.displayName}</strong>
          {provider.keyLabel && <span className="provider-key-label" title={`API key ${provider.keyLabel}`}>{provider.keyLabel}</span>}
          {provider.isFreeTier && <span className="quota-tag">Free tier</span>}
        </div>
        <span className={`provider-status-pill ${provider.status}`}>{statusLabel(provider.status)}</span>
      </div>

      {provider.error && (
        <div className="provider-quota-alert blocked">
          <AlertCircle size={13} strokeWidth={2.2} />
          <span>{provider.error}</span>
        </div>
      )}

      {provider.blockers.length > 0 && (
        <ul className="provider-quota-alerts">
          {provider.blockers.map((blocker, index) => {
            const countdown = blocker.resetsAt ? formatTimeUntil(blocker.resetsAt) : null;
            return (
              <li key={`${blocker.code}-${index}`} className={`provider-quota-alert ${blocker.severity}`}>
                {blocker.severity === 'blocked'
                  ? <AlertCircle size={13} strokeWidth={2.2} />
                  : <AlertTriangle size={13} strokeWidth={2.2} />}
                <span>
                  {blocker.message}
                  {blocker.resetsAt && countdown && countdown !== 'now' && (
                    <>
                      {' '}
                      <time dateTime={blocker.resetsAt} title={formatAbsoluteTime(blocker.resetsAt)}>
                        ({blocker.code.startsWith('key_expir') ? `in ${countdown}` : `resets in ${countdown}`})
                      </time>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}

      {!provider.error && <ProviderBalanceBox provider={provider} />}

      {provider.creditsUnavailableReason && (
        <div className="provider-quota-info">
          <Info size={12} strokeWidth={2.2} />
          <span>{provider.creditsUnavailableReason}</span>
        </div>
      )}

      {provider.keySpend && (
        <dl className="provider-spend-grid" aria-label={`${provider.displayName} API key spend`}>
          {provider.keySpend.daily !== undefined && (
            <div><dt>Today</dt><dd>{formatCostUsd(provider.keySpend.daily)}</dd></div>
          )}
          {provider.keySpend.weekly !== undefined && (
            <div><dt>Week</dt><dd>{formatCostUsd(provider.keySpend.weekly)}</dd></div>
          )}
          {provider.keySpend.monthly !== undefined && (
            <div><dt>Month</dt><dd>{formatCostUsd(provider.keySpend.monthly)}</dd></div>
          )}
          <div><dt>Key total</dt><dd>{formatCostUsd(provider.keySpend.total)}</dd></div>
        </dl>
      )}

      {provider.keySpend?.byokTotal !== undefined && provider.keySpend.byokTotal > 0 && (
        <div className="provider-byok-line">
          External BYOK spend on this key: <strong>{formatCostUsd(provider.keySpend.byokTotal)}</strong>
        </div>
      )}

      {provider.expiresAt && expiryCountdown && expiryCountdown !== 'now' && !provider.blockers.some((b) => b.code === 'key_expiring_soon') && (
        <div className="provider-expiry-line">
          <span>API key expires</span>
          <time dateTime={provider.expiresAt} title={formatAbsoluteTime(provider.expiresAt)}>
            in {expiryCountdown}
          </time>
        </div>
      )}

      {!provider.error && provider.status !== 'error' && !provider.blockers.some((b) => b.code === 'invalid_api_key') && (
        enforcedQuotas.length > 0 ? (
          <div className="provider-quota-caps">
            {enforcedQuotas.map((cap) => <QuotaCapRow key={cap.id} cap={cap} />)}
          </div>
        ) : (
          <div className="provider-no-caps">No key, workspace, or guardrail spend caps enforced.</div>
        )
      )}

      {advisoryQuotas.length > 0 && (
        <div className="provider-advisory-list">
          {advisoryQuotas.map((cap) => (
            <div key={cap.id} className="provider-advisory-row">
              <span>{cap.label}{cap.resetInterval ? ` (${cap.resetInterval})` : ''}</span>
              <span>
                {formatQuotaAmount(cap.used, cap.unit)} / {formatQuotaAmount(cap.limit, cap.unit)} ({formatQuotaAmount(cap.remaining, cap.unit)} left)
              </span>
            </div>
          ))}
        </div>
      )}

      {provider.notes && provider.notes.length > 0 && (
        <details className="provider-quota-notes">
          <summary>Limit notes</summary>
          <ul>
            {provider.notes.map((note, index) => <li key={index}>{note}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}

export function UsageMeter({
  catalog,
  isAuthorized,
  providerQuotas
}: {
  catalog: ModelCatalog | null;
  isAuthorized: boolean;
  providerQuotas: ProviderQuotasState;
}) {
  const usage = useSyncExternalStore(subscribeUsage, getUsageSnapshot, getUsageSnapshot);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    function handlePointer(event: MouseEvent) {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
    window.addEventListener('mousedown', handlePointer);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointer);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const billedProviders = usage.providers.filter((item) => item.costCount > 0);
  const quotaPill = isAuthorized
    ? summarizeProviderQuotaPill(providerQuotas.providers)
      ?? (providerQuotas.error
        ? { status: 'error' as const, primary: 'Unavailable', secondary: 'quotas', title: providerQuotas.error }
        : null)
    : null;
  const showProviderSection = isAuthorized && (providerQuotas.providers.length > 0 || providerQuotas.loading || Boolean(providerQuotas.error));
  const updatedLabel = formatUpdatedTime(providerQuotas.fetchedAt);

  function toggleOpen() {
    const next = !open;
    setOpen(next);
    if (next && isAuthorized) {
      void providerQuotas.refresh({ force: false });
    }
  }

  return (
    <div className="usage-meter" ref={ref}>
      <button
        ref={triggerRef}
        type="button"
        className={`usage-meter-button ${quotaPill ? `quota-${quotaPill.status}` : ''}`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={toggleOpen}
      >
        <Activity size={14} strokeWidth={2.2} aria-hidden="true" />
        <span className="usage-meter-figure"><strong>{formatTokens(usage.inputTokens)}</strong> Tok in</span>
        <span className="usage-meter-sep" aria-hidden="true">|</span>
        <span className="usage-meter-figure"><strong>{formatTokens(usage.outputTokens)}</strong> Tok out</span>
        {quotaPill ? (
          <>
            <span className="usage-meter-sep" aria-hidden="true">|</span>
            <span className={`usage-meter-figure usage-meter-quota ${quotaPill.status}`} title={quotaPill.title}>
              <i className={`usage-status-dot ${quotaPill.status}`} aria-hidden="true" />
              <strong>{quotaPill.primary}</strong>
              {quotaPill.secondary && <> {quotaPill.secondary}</>}
            </span>
          </>
        ) : billedProviders.length > 0 ? (
          <>
            <span className="usage-meter-sep" aria-hidden="true">|</span>
            <span
              className="usage-meter-figure"
              title={billedProviders.map((item) => `${providerDisplayName(item.provider)}: ${formatCostUsd(item.costUsd)} (${item.costCount})`).join(' · ')}
            >
              <strong>{formatCostUsd(usage.totalCostUsd)}</strong>{' '}
              {billedProviders.length === 1 ? providerDisplayName(billedProviders[0].provider) : 'Billed'}
            </span>
          </>
        ) : null}
        <ChevronDown size={14} strokeWidth={2.2} aria-hidden="true" />
      </button>

      {open && (
        <div id={panelId} className="usage-meter-menu">
          {showProviderSection && (
            <div className="provider-quotas-section">
              <div className="usage-meter-head">
                <span>Provider credits &amp; quotas</span>
                <div className="provider-quotas-actions">
                  {updatedLabel && <span className="usage-meter-count">{updatedLabel}</span>}
                  <button
                    type="button"
                    className="provider-refresh-button"
                    disabled={providerQuotas.refreshing}
                    aria-label="Refresh provider credits and quotas"
                    title="Refresh provider credits and quotas"
                    onClick={() => { void providerQuotas.refresh({ force: true }); }}
                  >
                    <RefreshCw size={12} strokeWidth={2.2} className={providerQuotas.refreshing ? 'spin' : undefined} />
                  </button>
                </div>
              </div>

              {providerQuotas.error && (
                <div className="provider-quota-alert blocked provider-refresh-error" role="alert">
                  <AlertCircle size={13} strokeWidth={2.2} />
                  <span>
                    {providerQuotas.providers.length > 0
                      ? `Refresh failed (${providerQuotas.error}). Showing last known values.`
                      : providerQuotas.error}
                  </span>
                </div>
              )}

              {providerQuotas.loading && providerQuotas.providers.length === 0 ? (
                <div className="usage-meter-empty">Checking provider credits &amp; quotas…</div>
              ) : providerQuotas.providers.length > 0 ? (
                <div className="provider-quota-list">
                  {providerQuotas.providers.map((provider) => (
                    <ProviderQuotaCard key={provider.provider} provider={provider} />
                  ))}
                </div>
              ) : null}
            </div>
          )}

          <div className={showProviderSection ? 'usage-device-section with-divider' : 'usage-device-section'}>
            <div className="usage-meter-head">
              <span>Usage on this device</span>
              <span className="usage-meter-count">{usage.count} {usage.count === 1 ? 'generation' : 'generations'}</span>
            </div>
            <div className="usage-meter-totals">
              <div><label>Tokens in</label><strong>{formatTokens(usage.inputTokens)}</strong></div>
              <div><label>Tokens out</label><strong>{formatTokens(usage.outputTokens)}</strong></div>
              {billedProviders.map((item) => (
                <div key={item.provider} className="usage-meter-total-wide">
                  <div className="usage-meter-total-head">
                    <label>{providerDisplayName(item.provider)} spent</label>
                    <span>{item.costCount} {item.costCount === 1 ? 'generation' : 'generations'}</span>
                  </div>
                  <strong>{formatCostUsd(item.costUsd)}</strong>
                </div>
              ))}
            </div>
            {usage.models.length === 0 ? (
              <div className="usage-meter-empty">No generations metered yet.</div>
            ) : (
              <ul className="usage-meter-list">
                {usage.models.map((model) => (
                  <li key={model.modelId}>
                    <div className="usage-meter-model">
                      <span className="usage-meter-name" title={modelName(catalog, model.modelId)}>{modelName(catalog, model.modelId)}</span>
                      <span className={`usage-meter-mode ${model.mode}`}>{model.mode}</span>
                    </div>
                    <div className="usage-meter-tokens">
                      {model.costCount > 0 && (
                        <span className="usage-meter-cost" title={`${model.costCount} billed ${model.costCount === 1 ? 'generation' : 'generations'}`}>
                          {formatCostUsd(model.costUsd)}
                        </span>
                      )}
                      {(model.costCount === 0 || model.totalTokens > 0) && (
                        <>
                          <span>{formatTokens(model.inputTokens)} in</span>
                          <span>{formatTokens(model.outputTokens)} out</span>
                        </>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

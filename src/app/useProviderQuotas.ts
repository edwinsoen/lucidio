import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProviderQuotaSummary } from '../types';
import { api } from '../lib/api';
import { ensureUsageLoaded, getUsageSnapshot, subscribeUsage } from '../lib/usageMeter';

const AUTO_REFRESH_STALE_MS = 30_000;
const POST_GENERATION_REFRESH_DELAY_MS = 1_500;

export interface ProviderQuotasState {
  providers: ProviderQuotaSummary[];
  fetchedAt: string | null;
  loading: boolean;
  refreshing: boolean;
  error: string;
  refresh: (options?: { force?: boolean }) => Promise<void>;
  scheduleRefresh: () => void;
}

export function useProviderQuotas({
  isAuthorized,
  onAuthFailure
}: {
  isAuthorized: boolean;
  onAuthFailure: (error: unknown) => boolean;
}): ProviderQuotasState {
  const [providers, setProviders] = useState<ProviderQuotaSummary[]>([]);
  const [fetchedAt, setFetchedAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState('');

  const isAuthorizedRef = useRef(isAuthorized);
  isAuthorizedRef.current = isAuthorized;
  const mountedRef = useRef(true);
  const lastFetchedMsRef = useRef(0);
  const hasLoadedRef = useRef(false);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const usageDelayTimerRef = useRef<number | null>(null);

  const refresh = useCallback(async ({ force = false }: { force?: boolean } = {}) => {
    if (!isAuthorizedRef.current || !mountedRef.current) return;
    if (!force && lastFetchedMsRef.current > 0 && Date.now() - lastFetchedMsRef.current < AUTO_REFRESH_STALE_MS) {
      return;
    }
    if (inFlightRef.current) {
      if (!force) return inFlightRef.current;
      abortRef.current?.abort();
    }

    const seq = ++seqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    if (!hasLoadedRef.current) setLoading(true);
    setRefreshing(true);

    const request = (async () => {
      try {
        const response = await api.providerQuotas(controller.signal);
        if (seq !== seqRef.current || !mountedRef.current || !isAuthorizedRef.current) return;
        hasLoadedRef.current = true;
        lastFetchedMsRef.current = Date.now();
        setProviders(response.providers);
        setFetchedAt(response.fetchedAt);
        setError('');
      } catch (err) {
        if (seq !== seqRef.current || !mountedRef.current || !isAuthorizedRef.current || controller.signal.aborted) return;
        if (onAuthFailure(err)) return;
        setError(err instanceof Error ? err.message : 'Unable to check provider credits and quotas.');
      } finally {
        if (seq === seqRef.current) {
          inFlightRef.current = null;
          if (abortRef.current === controller) abortRef.current = null;
          if (mountedRef.current) {
            setLoading(false);
            setRefreshing(false);
          }
        }
      }
    })();

    inFlightRef.current = request;
    return request;
  }, [onAuthFailure]);

  const scheduleRefresh = useCallback(() => {
    if (!isAuthorizedRef.current || !mountedRef.current || !hasLoadedRef.current) return;
    if (usageDelayTimerRef.current !== null) window.clearTimeout(usageDelayTimerRef.current);
    usageDelayTimerRef.current = window.setTimeout(() => {
      usageDelayTimerRef.current = null;
      void refresh({ force: true });
    }, POST_GENERATION_REFRESH_DELAY_MS);
  }, [refresh]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = null;
      if (usageDelayTimerRef.current !== null) {
        window.clearTimeout(usageDelayTimerRef.current);
        usageDelayTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isAuthorized) {
      seqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      inFlightRef.current = null;
      hasLoadedRef.current = false;
      lastFetchedMsRef.current = 0;
      if (usageDelayTimerRef.current !== null) {
        window.clearTimeout(usageDelayTimerRef.current);
        usageDelayTimerRef.current = null;
      }
      setProviders([]);
      setFetchedAt(null);
      setLoading(false);
      setRefreshing(false);
      setError('');
      return;
    }

    let cancelled = false;
    let usageReady = false;
    let lastUsageKey = '';
    void refresh({ force: true });

    const onFocus = () => {
      void refresh({ force: false });
    };
    window.addEventListener('focus', onFocus);

    const usageKey = () => {
      const snap = getUsageSnapshot();
      return `${snap.count}:${snap.billedCount}:${snap.totalCostUsd}`;
    };

    void ensureUsageLoaded().then(() => {
      if (cancelled) return;
      lastUsageKey = usageKey();
      usageReady = true;
    });

    const unsubscribe = subscribeUsage(() => {
      if (!usageReady) return;
      const key = usageKey();
      if (key === lastUsageKey) return;
      lastUsageKey = key;
      scheduleRefresh();
    });

    return () => {
      cancelled = true;
      window.removeEventListener('focus', onFocus);
      unsubscribe();
      if (usageDelayTimerRef.current !== null) {
        window.clearTimeout(usageDelayTimerRef.current);
        usageDelayTimerRef.current = null;
      }
    };
  }, [isAuthorized, refresh, scheduleRefresh]);

  return { providers, fetchedAt, loading, refreshing, error, refresh, scheduleRefresh };
}

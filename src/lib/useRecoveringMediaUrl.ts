import { useCallback, useEffect, useRef, useState } from 'react';
import type { Generation, PresignAssetRole } from '../types';
import type { MediaPurpose, ResolveMediaUrl } from '../app/useMediaUrls';

const RETRY_COOLDOWN_MS = 30_000;

export function shouldRetryMedia(assetKey: string, lastRetry: { key: string; at: number } | null, now: number): boolean {
  return lastRetry?.key !== assetKey || now - lastRetry.at >= RETRY_COOLDOWN_MS;
}

/** Hide a failed media element, request one automatic refresh, and allow explicit manual retries. */
export function useRecoveringMediaUrl(
  generation: Generation,
  url: string | undefined,
  purpose: Exclude<MediaPurpose, 'download'>,
  role: PresignAssetRole,
  resolve: ResolveMediaUrl
) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const [resolveFailed, setResolveFailed] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const lastRetry = useRef<{ key: string; at: number } | null>(null);
  const assetKey = role === 'thumbnail' ? generation.media?.thumbnail?.key ?? generation.media?.key : generation.media?.key;

  useEffect(() => {
    setFailedUrl(null);
    setResolveFailed(false);
    setRetrying(false);
  }, [generation.id, assetKey]);

  const onError = useCallback(() => {
    if (!url || !assetKey) return;
    setFailedUrl(url);
    const now = Date.now();
    if (!shouldRetryMedia(assetKey, lastRetry.current, now)) {
      setResolveFailed(true);
      return;
    }
    lastRetry.current = { key: assetKey, at: now };
    setRetrying(true);
    void resolve(generation, purpose, role, true)
      .then((nextUrl) => {
        if (!nextUrl || nextUrl === url) setResolveFailed(true);
      })
      .catch(() => {
        setResolveFailed(true);
      })
      .finally(() => {
        setRetrying(false);
      });
  }, [assetKey, generation, purpose, resolve, role, url]);

  const retry = useCallback(() => {
    if (!assetKey || retrying) return;
    setFailedUrl(null);
    setResolveFailed(false);
    setRetrying(true);
    lastRetry.current = { key: assetKey, at: Date.now() };
    void resolve(generation, purpose, role, true)
      .then((nextUrl) => {
        if (!nextUrl) setResolveFailed(true);
      })
      .catch(() => {
        setResolveFailed(true);
      })
      .finally(() => {
        setRetrying(false);
      });
  }, [assetKey, generation, purpose, resolve, retrying, role]);

  const markResolveFailed = useCallback(() => {
    setResolveFailed(true);
  }, []);

  const visibleUrl = url === failedUrl ? undefined : url;
  const failed = Boolean(!visibleUrl && (resolveFailed || (url && url === failedUrl)));

  return { visibleUrl, onError, failed, retrying, retry, markResolveFailed };
}

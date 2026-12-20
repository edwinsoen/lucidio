import { useCallback, useEffect, useRef, useState } from 'react';
import type { Generation, PresignAssetRole } from '../types';
import { api } from '../lib/api';
import { generationFilename, mediaAssetForRole, mediaUrlCacheKey } from '../lib/generationMedia';
import { withClientRetry } from '../lib/retry';
import { readCachedThumbnail, writeCachedThumbnail } from '../lib/thumbnailCache';
import type { UiAction } from '../state/uiReducer';

export type MediaPurpose = 'thumbnail' | 'preview' | 'download';
export type ResolveMediaUrl = (generation: Generation, purpose?: MediaPurpose, role?: PresignAssetRole, force?: boolean) => Promise<string | null>;
export type MediaUrlCache = Record<string, { url: string; expiresAt?: string; key: string; role: PresignAssetRole; purpose: Exclude<MediaPurpose, 'download'> }>;

const URL_REFRESH_MARGIN_MS = 10_000;

function isUsable(entry: MediaUrlCache[string] | undefined, now = Date.now()): boolean {
  return Boolean(entry && (!entry.expiresAt || Date.parse(entry.expiresAt) - now > URL_REFRESH_MARGIN_MS));
}

export function mediaUrlFromCache(cache: MediaUrlCache, key: string, now = Date.now()): string | undefined {
  const entry = cache[key];
  return isUsable(entry, now) ? entry.url : undefined;
}

export function useMediaUrls(
  dispatchUi: React.Dispatch<UiAction>,
  isAuthorized = true,
  onAuthFailure: (error: unknown) => boolean = () => false
) {
  const [mediaUrls, setMediaUrls] = useState<MediaUrlCache>({});
  const mediaUrlsRef = useRef<MediaUrlCache>({});
  const isAuthorizedRef = useRef(isAuthorized);
  isAuthorizedRef.current = isAuthorized;
  const objectUrlsRef = useRef(new Map<string, string>());
  const inflightRequestsRef = useRef(new Map<string, Promise<string | null>>());
  const expiryTimersRef = useRef(new Map<string, number>());

  useEffect(() => () => {
    for (const url of objectUrlsRef.current.values()) URL.revokeObjectURL(url);
    objectUrlsRef.current.clear();
    for (const timer of expiryTimersRef.current.values()) window.clearTimeout(timer);
    expiryTimersRef.current.clear();
  }, []);

  useEffect(() => {
    if (isAuthorized) return;
    for (const timer of expiryTimersRef.current.values()) window.clearTimeout(timer);
    expiryTimersRef.current.clear();
    setMediaUrls((current) => {
      const next: MediaUrlCache = {};
      for (const [key, entry] of Object.entries(current)) {
        if (!entry.expiresAt) next[key] = entry;
      }
      mediaUrlsRef.current = next;
      return next;
    });
  }, [isAuthorized]);

  const setCacheEntry = useCallback((cacheKey: string, entry: MediaUrlCache[string]) => {
    const previousTimer = expiryTimersRef.current.get(cacheKey);
    if (previousTimer !== undefined) window.clearTimeout(previousTimer);
    expiryTimersRef.current.delete(cacheKey);
    if (entry.expiresAt) {
      const delay = Math.max(0, Date.parse(entry.expiresAt) - Date.now() - URL_REFRESH_MARGIN_MS);
      const timer = window.setTimeout(() => {
        expiryTimersRef.current.delete(cacheKey);
        setMediaUrls((current) => {
          if (current[cacheKey]?.url !== entry.url) return current;
          const next = { ...current };
          delete next[cacheKey];
          mediaUrlsRef.current = next;
          return next;
        });
      }, delay);
      expiryTimersRef.current.set(cacheKey, timer);
    }
    setMediaUrls((current) => {
      const next = { ...current, [cacheKey]: entry };
      mediaUrlsRef.current = next;
      return next;
    });
  }, []);

  const rememberObjectUrl = useCallback((cacheKey: string, blob: Blob) => {
    const previous = objectUrlsRef.current.get(cacheKey);
    if (previous) URL.revokeObjectURL(previous);
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.set(cacheKey, url);
    return url;
  }, []);

  const ensureMediaUrl: ResolveMediaUrl = useCallback(async (generation: Generation, purpose: MediaPurpose = 'preview', role: PresignAssetRole = 'primary', force = false) => {
    const asset = mediaAssetForRole(generation, role);
    if (!asset) return null;
    const cacheKey = mediaUrlCacheKey(generation, role, purpose);
    const cached = mediaUrlsRef.current[cacheKey];
    if (purpose === 'thumbnail') {
      if (!force && cached?.key === asset.key && cached.purpose === 'thumbnail' && isUsable(cached)) return cached.url;
      const existing = inflightRequestsRef.current.get(cacheKey);
      if (existing) return existing;
      const request = (async () => {
        try {
          const local = force ? null : await readCachedThumbnail(asset);
          if (local) {
            const url = rememberObjectUrl(cacheKey, local);
            setCacheEntry(cacheKey, { url, key: asset.key, role, purpose: 'thumbnail' });
            return url;
          }
          if (!isAuthorized) return null;
          const blob = await withClientRetry(() => api.thumbnail({ key: asset.key, contentType: asset.contentType, assetRole: role }));
          if (!isAuthorizedRef.current) return null;
          void writeCachedThumbnail(asset, blob).catch(() => undefined);
          const url = rememberObjectUrl(cacheKey, blob);
          setCacheEntry(cacheKey, { url, key: asset.key, role, purpose: 'thumbnail' });
          return url;
        } catch (error) {
          if (onAuthFailure(error) || !isAuthorizedRef.current) return null;
          try {
            const signed = await withClientRetry(() => api.presign({ key: asset.key, purpose: 'preview', filename: generationFilename(generation), contentType: asset.contentType, assetRole: role }));
            if (!isAuthorizedRef.current) return null;
            setCacheEntry(cacheKey, { url: signed.url, expiresAt: signed.expiresAt, key: asset.key, role, purpose: 'thumbnail' });
            return signed.url;
          } catch (presignError) {
            if (onAuthFailure(presignError)) return null;
            throw presignError;
          }
        } finally {
          inflightRequestsRef.current.delete(cacheKey);
        }
      })();
      inflightRequestsRef.current.set(cacheKey, request);
      return request;
    }
    if (!isAuthorized) return null;
    if (!force && purpose === 'preview' && cached?.key === asset.key && isUsable(cached)) return cached.url;
    if (purpose === 'preview') {
      const existing = inflightRequestsRef.current.get(cacheKey);
      if (existing) return existing;
    }
    const request = (async () => {
      try {
        const signed = await withClientRetry(() => api.presign({ key: asset.key, purpose, filename: generationFilename(generation), contentType: asset.contentType, assetRole: role }));
        if (!isAuthorizedRef.current) return null;
        if (purpose === 'preview') setCacheEntry(cacheKey, { url: signed.url, expiresAt: signed.expiresAt, key: asset.key, role, purpose: 'preview' });
        return signed.url;
      } catch (error) {
        if (onAuthFailure(error)) return null;
        throw error;
      } finally {
        if (purpose === 'preview') inflightRequestsRef.current.delete(cacheKey);
      }
    })();
    if (purpose === 'preview') inflightRequestsRef.current.set(cacheKey, request);
    return request;
  }, [isAuthorized, onAuthFailure, rememberObjectUrl, setCacheEntry]);

  const download = useCallback(async (generation: Generation) => {
    dispatchUi({ type: 'api-status', apiStatus: '' });
    if (!isAuthorized) {
      dispatchUi({ type: 'api-status', apiStatus: 'Sign in with Google to download media.' });
      return;
    }
    if (generation.media) {
      try {
        const url = await ensureMediaUrl(generation, 'download');
        if (!url) return;
        const link = document.createElement('a');
        link.href = url;
        link.download = generationFilename(generation);
        link.rel = 'noopener';
        document.body.appendChild(link);
        link.click();
        link.remove();
        return;
      } catch (error) {
        if (onAuthFailure(error)) return;
        dispatchUi({ type: 'api-status', apiStatus: `Download failed (${error instanceof Error ? error.message : 'unknown error'})` });
        return;
      }
    }
    dispatchUi({ type: 'api-status', apiStatus: 'No object-storage media is available for this generation.' });
  }, [dispatchUi, ensureMediaUrl, isAuthorized, onAuthFailure]);

  return { mediaUrls, ensureMediaUrl, download };
}

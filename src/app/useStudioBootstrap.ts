import { useEffect, useRef, useState } from 'react';
import type { AppState, ModelCatalog } from '../types';
import { api } from '../lib/api';
import { buildDefaultState, MODEL_CATALOG_TTL_MS, normalizeStoredState } from '../lib/data';
import { loadModelCatalogCache, loadState, saveModelCatalogCache, saveState } from '../lib/idb';
import type { StudioAction } from '../state/studioReducer';
import type { UiAction } from '../state/uiReducer';

export function useStudioBootstrap({
  state,
  hydrated,
  isAuthorized,
  onAuthFailure,
  dispatchStudio,
  dispatchUi
}: {
  state: AppState;
  hydrated: boolean;
  isAuthorized: boolean;
  onAuthFailure: (error: unknown) => boolean;
  dispatchStudio: React.Dispatch<StudioAction>;
  dispatchUi: React.Dispatch<UiAction>;
}) {
  const [modelCatalog, setModelCatalog] = useState<ModelCatalog | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadState().then((stored) => {
      if (cancelled) return;
      const restored = stored?.version === 1 ? normalizeStoredState(stored) : buildDefaultState();
      dispatchStudio({ type: 'hydrate', state: restored });
      dispatchUi({ type: 'hydrate' });
    }).catch(() => {
      if (cancelled) return;
      dispatchUi({ type: 'hydrate' });
    });
    return () => { cancelled = true; };
  }, [dispatchStudio, dispatchUi]);

  useEffect(() => {
    if (!isAuthorized) {
      setModelCatalog(null);
      return;
    }

    let cancelled = false;
    let hasUsableCatalog = false;
    let catalogFailed = false;

    async function refreshCatalog(hasCache: boolean) {
      try {
        const response = await api.models();
        if (cancelled) return;
        const catalog = { provider: response.provider, updated: response.updated, sourceDocs: response.sourceDocs, notes: response.notes, models: response.models } satisfies ModelCatalog;
        const cache = { catalog, cachedAt: new Date().toISOString() };
        hasUsableCatalog = catalog.models.length > 0;
        setModelCatalog(catalog);
        dispatchStudio({ type: 'normalize-for-catalog', catalog });
        if (catalogFailed) {
          catalogFailed = false;
          dispatchUi({ type: 'api-status', apiStatus: '' });
        }
        void saveModelCatalogCache(cache).catch(() => undefined);
      } catch (error) {
        if (cancelled) return;
        if (onAuthFailure(error)) {
          setModelCatalog(null);
          return;
        }
        catalogFailed = true;
        const message = error instanceof Error ? error.message : 'unknown error';
        dispatchUi({ type: 'api-status', apiStatus: hasCache ? `Using cached model catalog; refresh failed (${message})` : `Model catalog unavailable; generation disabled (${message})` });
      }
    }

    loadModelCatalogCache().then((cached) => {
      if (cancelled) return;
      const cacheUsable = Boolean(cached?.catalog?.models?.length);
      if (cacheUsable && cached) {
        hasUsableCatalog = true;
        setModelCatalog(cached.catalog);
        dispatchStudio({ type: 'normalize-for-catalog', catalog: cached.catalog });
        void refreshCatalog(true);
      } else {
        void refreshCatalog(false);
      }
    }).catch(() => {
      if (cancelled) return;
      void refreshCatalog(false);
    });

    const refreshOnFocus = () => { void refreshCatalog(hasUsableCatalog); };
    window.addEventListener('focus', refreshOnFocus);
    const refreshInterval = window.setInterval(refreshOnFocus, MODEL_CATALOG_TTL_MS);

    return () => {
      cancelled = true;
      window.removeEventListener('focus', refreshOnFocus);
      window.clearInterval(refreshInterval);
    };
  }, [isAuthorized, onAuthFailure, dispatchStudio, dispatchUi]);

  const stateRef = useRef(state);
  stateRef.current = state;
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hydrated) return;
    const id = window.setTimeout(() => {
      saveTimerRef.current = null;
      void saveState(state);
    }, 180);
    saveTimerRef.current = id;
    return () => {
      window.clearTimeout(id);
      if (saveTimerRef.current === id) saveTimerRef.current = null;
    };
  }, [state, hydrated]);

  useEffect(() => {
    if (!hydrated) return;
    const flushState = () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      void saveState(stateRef.current);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushState();
    };
    window.addEventListener('pagehide', flushState);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushState);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [hydrated]);

  return modelCatalog;
}

import { useEffect } from 'react';

export interface VisualViewportMetrics {
  height: number;
  offsetTop: number;
  scale: number;
}

export interface VisualViewportCssVars {
  appHeight: string | null;
  appOffsetTop: string;
}

const ZOOM_EPSILON = 0.02;

export function computeVisualViewportVars(metrics: VisualViewportMetrics): VisualViewportCssVars {
  const scale = Number.isFinite(metrics.scale) && metrics.scale > 0 ? metrics.scale : 1;
  const isZoomed = Math.abs(scale - 1) > ZOOM_EPSILON;
  const validHeight = Number.isFinite(metrics.height) && metrics.height > 0;

  // When pinch-zoomed in, multiply by scale to preserve the full unobstructed
  // viewport height (clear of browser bars) without collapsing layout into the
  // zoomed visual box, and leave offsetTop at 0px so users can pan freely.
  if (isZoomed) {
    const layoutHeight = validHeight ? Math.round(metrics.height * (scale > 1 ? scale : 1)) : null;
    return {
      appHeight: layoutHeight !== null ? `${layoutHeight}px` : null,
      appOffsetTop: '0px'
    };
  }

  const height = validHeight ? Math.round(metrics.height) : null;
  const offsetTop = Number.isFinite(metrics.offsetTop) ? Math.max(0, Math.round(metrics.offsetTop)) : 0;

  return {
    appHeight: height !== null ? `${height}px` : null,
    appOffsetTop: `${offsetTop}px`
  };
}

function isEditableElement(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) {
    return true;
  }
  return element instanceof HTMLElement && element.isContentEditable;
}

const MOBILE_OR_COARSE_QUERY = '(max-width: 768px), (pointer: coarse)';

export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const root = document.documentElement;
    const vv = window.visualViewport;
    const mediaQuery = typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_OR_COARSE_QUERY) : null;
    const timers = new Set<number>();
    let lastHeight: string | null = null;
    let lastOffsetTop: string | null = null;

    function clearVars() {
      if (lastHeight !== null) {
        root.style.removeProperty('--app-height');
        lastHeight = null;
      }
      if (lastOffsetTop !== null) {
        root.style.removeProperty('--app-offset-top');
        lastOffsetTop = null;
      }
    }

    function shouldTrack(): boolean {
      return mediaQuery ? mediaQuery.matches : window.innerWidth <= 768;
    }

    function sync() {
      if (!shouldTrack() || !vv) {
        clearVars();
        return;
      }
      const next = computeVisualViewportVars({
        height: vv.height,
        offsetTop: vv.offsetTop,
        scale: vv.scale
      });
      if (next.appHeight !== lastHeight) {
        if (next.appHeight) root.style.setProperty('--app-height', next.appHeight);
        else root.style.removeProperty('--app-height');
        lastHeight = next.appHeight;
      }
      if (next.appOffsetTop !== lastOffsetTop) {
        root.style.setProperty('--app-offset-top', next.appOffsetTop);
        lastOffsetTop = next.appOffsetTop;
      }
    }

    function resetOuterScrollIfIdle() {
      if (!shouldTrack() || !vv) return;
      if (isEditableElement(document.activeElement)) return;
      if (Math.abs(vv.scale - 1) > ZOOM_EPSILON) return;
      if (window.scrollY !== 0 || window.scrollX !== 0 || vv.offsetTop !== 0 || vv.offsetLeft !== 0) {
        window.scrollTo(0, 0);
      }
      sync();
    }

    function scheduleReset() {
      for (const delay of [80, 280, 450]) {
        const id = window.setTimeout(() => {
          timers.delete(id);
          resetOuterScrollIfIdle();
        }, delay);
        timers.add(id);
      }
    }

    sync();

    vv?.addEventListener('resize', sync);
    vv?.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, { passive: true });
    window.addEventListener('orientationchange', scheduleReset);
    window.addEventListener('focusout', scheduleReset);
    mediaQuery?.addEventListener?.('change', sync);

    return () => {
      for (const id of timers) window.clearTimeout(id);
      timers.clear();
      vv?.removeEventListener('resize', sync);
      vv?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync);
      window.removeEventListener('orientationchange', scheduleReset);
      window.removeEventListener('focusout', scheduleReset);
      mediaQuery?.removeEventListener?.('change', sync);
      clearVars();
    };
  }, []);
}

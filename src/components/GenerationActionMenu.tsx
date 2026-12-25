import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { Download, MoreHorizontal, Star, Trash2 } from 'lucide-react';
import type { Generation } from '../types';
import { computeActionPopoverPosition } from '../lib/popoverPosition';

function supportsNativePopover(): boolean {
  return typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
}

export interface GenerationActionMenuProps {
  generation: Generation;
  sceneId: string;
  isRef: boolean;
  onTogglePreferred: (sceneId: string, generationId: string) => void;
  onToggleReference: (generationId: string) => void;
  onDownload: (generation: Generation) => void;
  onAskDelete: (generationId: string) => void;
}

export function GenerationActionMenu({
  generation,
  sceneId,
  isRef,
  onTogglePreferred,
  onToggleReference,
  onDownload,
  onAskDelete
}: GenerationActionMenuProps) {
  const rawId = useId();
  const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
  const panelId = `gen-actions-${safeId}`;
  const nativePopover = supportsNativePopover();

  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const positionPopover = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = popoverRef.current;
    if (!trigger || !panel) return;

    const triggerRect = trigger.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewport = vv
      ? { offsetTop: vv.offsetTop, offsetLeft: vv.offsetLeft, width: vv.width, height: vv.height }
      : { offsetTop: 0, offsetLeft: 0, width: window.innerWidth, height: window.innerHeight };

    const coords = computeActionPopoverPosition(
      {
        top: triggerRect.top,
        bottom: triggerRect.bottom,
        left: triggerRect.left,
        right: triggerRect.right
      },
      {
        width: panel.offsetWidth || 184,
        height: panel.offsetHeight || 196
      },
      viewport
    );
    panel.style.setProperty('--popover-top', `${coords.top}px`);
    panel.style.setProperty('--popover-left', `${coords.left}px`);
  }, []);

  const closeMenu = useCallback(() => {
    const panel = popoverRef.current;
    if (nativePopover && panel && typeof panel.hidePopover === 'function') {
      try {
        if (panel.matches(':popover-open')) panel.hidePopover();
      } catch {
        // Ignore if already hidden.
      }
    }
    setOpen(false);
  }, [nativePopover]);

  useEffect(() => {
    const panel = popoverRef.current;
    if (!nativePopover || !panel) return;

    function handleBeforeToggle(event: Event) {
      if ((event as ToggleEvent).newState === 'open') {
        positionPopover();
      }
    }

    function handleToggle(event: Event) {
      const nextOpen = (event as ToggleEvent).newState === 'open';
      setOpen(nextOpen);
      if (nextOpen) {
        positionPopover();
      }
    }

    panel.addEventListener('beforetoggle', handleBeforeToggle);
    panel.addEventListener('toggle', handleToggle);
    return () => {
      panel.removeEventListener('beforetoggle', handleBeforeToggle);
      panel.removeEventListener('toggle', handleToggle);
    };
  }, [nativePopover, positionPopover]);

  useLayoutEffect(() => {
    if (!open || nativePopover) return;
    positionPopover();
  }, [open, nativePopover, positionPopover]);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent) {
      const target = event.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      closeMenu();
    }

    function handleScroll(event: Event) {
      const target = event.target as Node | null;
      if (target && popoverRef.current?.contains(target)) return;
      closeMenu();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        closeMenu();
        triggerRef.current?.focus();
      }
    }

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', closeMenu);
    if (!nativePopover) window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', closeMenu);
      if (!nativePopover) window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, nativePopover, closeMenu]);

  const stopPropagation = (event: ReactMouseEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  const handleTriggerClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (!nativePopover) {
      setOpen((value) => !value);
      return;
    }
    const panel = popoverRef.current;
    if (!panel || typeof panel.showPopover !== 'function') return;
    if (panel.matches(':popover-open')) {
      // Let native popoverTarget close it without double-toggling.
      return;
    }
    // Open and position synchronously before first paint to prevent initial
    // placement flashes or stale pre-scroll jumps.
    event.preventDefault();
    panel.showPopover();
    positionPopover();
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`gen-more-button ${open ? 'open' : ''}`}
        aria-label="More actions"
        aria-expanded={open}
        aria-controls={panelId}
        popoverTarget={nativePopover ? panelId : undefined}
        onClick={handleTriggerClick}
      >
        <MoreHorizontal size={18} strokeWidth={2.2} aria-hidden="true" />
      </button>

      <div
        ref={popoverRef}
        id={panelId}
        popover={nativePopover ? 'auto' : undefined}
        data-fallback-open={!nativePopover && open ? 'true' : undefined}
        className="gen-action-popover"
        onClick={stopPropagation}
      >
        <button
          type="button"
          className={`gen-action-item ${generation.preferred ? 'active' : ''}`}
          onClick={() => {
            closeMenu();
            onTogglePreferred(sceneId, generation.id);
          }}
        >
          <span className="gen-action-icon" aria-hidden="true">
            <Star size={16} fill={generation.preferred ? 'currentColor' : 'none'} />
          </span>
          <span>{generation.preferred ? 'Unfavorite' : 'Favorite'}</span>
        </button>

        <button
          type="button"
          className={`gen-action-item ${isRef ? 'active' : ''}`}
          disabled={!generation.media}
          onClick={() => {
            closeMenu();
            onToggleReference(generation.id);
          }}
        >
          <span className="gen-action-icon gen-action-ref-icon" aria-hidden="true">REF</span>
          <span>{isRef ? 'Remove reference' : 'Use as reference'}</span>
        </button>

        <button
          type="button"
          className="gen-action-item"
          disabled={!generation.media}
          onClick={() => {
            closeMenu();
            onDownload(generation);
          }}
        >
          <span className="gen-action-icon" aria-hidden="true">
            <Download size={16} />
          </span>
          <span>Download</span>
        </button>

        <hr className="gen-action-divider" aria-hidden="true" />

        <button
          type="button"
          className="gen-action-item danger"
          disabled={generation.preferred}
          onClick={() => {
            closeMenu();
            onAskDelete(generation.id);
          }}
        >
          <span className="gen-action-icon" aria-hidden="true">
            <Trash2 size={16} />
          </span>
          <span>{generation.preferred ? 'Unfavorite to delete' : 'Delete'}</span>
        </button>
      </div>
    </>
  );
}

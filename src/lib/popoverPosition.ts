export interface RectLike {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export interface ViewportBox {
  offsetTop: number;
  offsetLeft: number;
  width: number;
  height: number;
}

export interface PopoverCoordinates {
  top: number;
  left: number;
  placement: 'below' | 'above';
}

export function computeActionPopoverPosition(
  trigger: RectLike,
  panel: SizeLike,
  viewport: ViewportBox,
  options?: { gap?: number; margin?: number }
): PopoverCoordinates {
  const gap = options?.gap ?? 6;
  const margin = options?.margin ?? 8;

  const minLeft = viewport.offsetLeft + margin;
  const maxLeft = Math.max(minLeft, viewport.offsetLeft + viewport.width - panel.width - margin);
  const preferredLeft = trigger.right - panel.width;
  const left = Math.min(Math.max(preferredLeft, minLeft), maxLeft);

  const minTop = viewport.offsetTop + margin;
  const maxTop = Math.max(minTop, viewport.offsetTop + viewport.height - panel.height - margin);
  const spaceBelow = (viewport.offsetTop + viewport.height - margin) - (trigger.bottom + gap);
  const spaceAbove = (trigger.top - gap) - minTop;

  if (spaceBelow >= panel.height || spaceBelow >= spaceAbove) {
    const top = Math.min(Math.max(trigger.bottom + gap, minTop), maxTop);
    return { top: Math.round(top), left: Math.round(left), placement: 'below' };
  }

  const top = Math.min(Math.max(trigger.top - gap - panel.height, minTop), maxTop);
  return { top: Math.round(top), left: Math.round(left), placement: 'above' };
}

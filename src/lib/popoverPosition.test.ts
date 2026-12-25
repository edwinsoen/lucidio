import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeActionPopoverPosition } from './popoverPosition';

describe('computeActionPopoverPosition', () => {
  const viewport = { offsetTop: 0, offsetLeft: 0, width: 390, height: 664 };
  const panel = { width: 204, height: 196 };

  it('aligns below and right-aligned to the trigger when space permits', () => {
    const pos = computeActionPopoverPosition(
      { top: 140, bottom: 184, left: 326, right: 370 },
      panel,
      viewport
    );

    assert.deepEqual(pos, {
      top: 190,
      left: 166,
      placement: 'below'
    });
  });

  it('flips above the trigger when near the bottom of the viewport', () => {
    const pos = computeActionPopoverPosition(
      { top: 580, bottom: 624, left: 326, right: 370 },
      panel,
      viewport
    );

    assert.deepEqual(pos, {
      top: 378,
      left: 166,
      placement: 'above'
    });
  });

  it('clamps horizontally inside narrow viewports so the panel is not clipped off the left edge', () => {
    const pos = computeActionPopoverPosition(
      { top: 140, bottom: 184, left: 100, right: 144 },
      panel,
      viewport
    );

    assert.deepEqual(pos, {
      top: 190,
      left: 8,
      placement: 'below'
    });
  });

  it('accounts for non-zero visual viewport offsetTop', () => {
    const pos = computeActionPopoverPosition(
      { top: 600, bottom: 644, left: 326, right: 370 },
      panel,
      { offsetTop: 24, offsetLeft: 0, width: 390, height: 640 }
    );

    assert.deepEqual(pos, {
      top: 398,
      left: 166,
      placement: 'above'
    });
  });
});

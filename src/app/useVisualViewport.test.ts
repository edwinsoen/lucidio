import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeVisualViewportVars } from './useVisualViewport';

describe('computeVisualViewportVars', () => {
  it('tracks visible height and offsetTop at scale 1', () => {
    const vars = computeVisualViewportVars({
      height: 664.4,
      offsetTop: 23.6,
      scale: 1
    });

    assert.deepEqual(vars, {
      appHeight: '664px',
      appOffsetTop: '24px'
    });
  });

  it('clamps negative rubber-band offsetTop values to 0px', () => {
    const vars = computeVisualViewportVars({
      height: 664,
      offsetTop: -18,
      scale: 1
    });

    assert.deepEqual(vars, {
      appHeight: '664px',
      appOffsetTop: '0px'
    });
  });

  it('preserves unobstructed layout height while pinch-zoomed without collapsing to visual height', () => {
    const vars = computeVisualViewportVars({
      height: 443,
      offsetTop: 85,
      scale: 1.5
    });

    assert.deepEqual(vars, {
      appHeight: '665px',
      appOffsetTop: '0px'
    });
  });
});

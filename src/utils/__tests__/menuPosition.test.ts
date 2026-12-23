import { describe, expect, it } from 'vitest';
import {
  MENU_VIEWPORT_MARGIN_PX,
  positionCursorMenu,
  positionSubmenuFlyout,
} from '../menuPosition';

const M = MENU_VIEWPORT_MARGIN_PX;

describe('positionCursorMenu', () => {
  it('places the menu at the cursor when it fits to the right and below', () => {
    const pos = positionCursorMenu(
      { x: 200, y: 120 },
      { width: 220, height: 300 },
      { width: 1280, height: 800 },
      { maxWidth: 288 },
    );
    expect(pos.left).toBe(200);
    expect(pos.top).toBe(120);
    expect(pos.maxWidth).toBe(288);
    expect(pos.maxHeight).toBe(800 - 2 * M);
  });

  it('flips left and upward when right-clicking near the bottom-right corner', () => {
    const pos = positionCursorMenu(
      { x: 1250, y: 760 },
      { width: 220, height: 180 },
      { width: 1280, height: 800 },
    );
    expect(pos.left).toBe(1250 - 220);
    expect(pos.top).toBe(760 - 180);
    expect(pos.left + 220).toBeLessThanOrEqual(1280 - M);
    expect(pos.top + 180).toBeLessThanOrEqual(800 - M);
  });

  it('keeps the U7 160%-zoom station menu (447px in 500px viewport) fully on screen', () => {
    const pos = positionCursorMenu(
      { x: 400, y: 350 },
      { width: 288, height: 447 },
      { width: 800, height: 500 },
      { maxWidth: 288 },
    );
    expect(pos.top).toBe(500 - M - 447);
    expect(pos.top).toBeGreaterThanOrEqual(M);
    expect(pos.top + 447).toBeLessThanOrEqual(500 - M);
    expect(pos.left).toBe(400);
    expect(pos.left + 288).toBeLessThanOrEqual(800 - M);
  });

  it('clamps top to margin and caps maxHeight so menus taller than the viewport scroll', () => {
    const pos = positionCursorMenu(
      { x: 300, y: 240 },
      { width: 260, height: 480 },
      { width: 800, height: 360 },
      { maxWidth: 288 },
    );
    expect(pos.top).toBe(M);
    expect(pos.maxHeight).toBe(360 - 2 * M);
    expect(pos.top + pos.maxHeight).toBe(360 - M);
  });

  it('caps maxWidth and clamps left in a narrow viewport', () => {
    const pos = positionCursorMenu(
      { x: 210, y: 100 },
      { width: 288, height: 200 },
      { width: 240, height: 500 },
      { maxWidth: 288 },
    );
    expect(pos.maxWidth).toBe(240 - 2 * M);
    expect(pos.left).toBe(M);
    expect(pos.left + pos.maxWidth).toBe(240 - M);
  });

  it('clamps out-of-range negative and huge anchors strictly inside the viewport', () => {
    const neg = positionCursorMenu(
      { x: -100, y: -50 },
      { width: 200, height: 150 },
      { width: 800, height: 600 },
    );
    expect(neg.left).toBe(M);
    expect(neg.top).toBe(M);

    const huge = positionCursorMenu(
      { x: 5000, y: 5000 },
      { width: 200, height: 150 },
      { width: 800, height: 600 },
    );
    expect(huge.left).toBe(800 - M - 200);
    expect(huge.top).toBe(600 - M - 150);
  });

  it('handles degenerate tiny viewports without negative coordinates or sizes', () => {
    const pos = positionCursorMenu(
      { x: 5, y: 5 },
      { width: 200, height: 200 },
      { width: 10, height: 10 },
    );
    expect(pos.left).toBeGreaterThanOrEqual(0);
    expect(pos.top).toBeGreaterThanOrEqual(0);
    expect(pos.maxWidth).toBeGreaterThanOrEqual(0);
    expect(pos.maxHeight).toBeGreaterThanOrEqual(0);
  });
});

describe('positionSubmenuFlyout', () => {
  it('opens to the right of its parent row when room allows', () => {
    const pos = positionSubmenuFlyout(
      { left: 100, right: 340, top: 200 },
      { width: 220, height: 160 },
      { width: 1280, height: 800 },
      { maxWidth: 288 },
    );
    expect(pos.left).toBe(338);
    expect(pos.top).toBe(196);
  });

  it('flips left when the parent row sits near the right edge and cascades nested flyouts left', () => {
    const sub1 = positionSubmenuFlyout(
      { left: 548, right: 760, top: 380 },
      { width: 180, height: 190 },
      { width: 800, height: 600 },
      { maxWidth: 288 },
    );
    expect(sub1.side).toBe('left');
    expect(sub1.left).toBe(548 - 180 + 2);

    // Level 2 inherits preferSide='left' so it cascades cleanly left of level 1
    // instead of folding back over the main menu on the right.
    const sub2 = positionSubmenuFlyout(
      { left: sub1.left, right: sub1.left + 180, top: sub1.top },
      { width: 180, height: 190 },
      { width: 800, height: 600 },
      { maxWidth: 288, preferSide: sub1.side },
    );
    expect(sub2.side).toBe('left');
    expect(sub2.left).toBe(sub1.left - 180 + 2);
    expect(sub2.left + 180).toBeLessThanOrEqual(sub1.left + 2);
  });

  it('clamps both axes and caps maxHeight/maxWidth in a tight window', () => {
    const pos = positionSubmenuFlyout(
      { left: 100, right: 260, top: 280 },
      { width: 260, height: 420 },
      { width: 320, height: 300 },
      { maxWidth: 288 },
    );
    expect(pos.left).toBeGreaterThanOrEqual(M);
    expect(pos.left + Math.min(260, pos.maxWidth)).toBeLessThanOrEqual(320 - M);
    expect(pos.top).toBe(M);
    expect(pos.maxHeight).toBe(300 - 2 * M);
  });
});

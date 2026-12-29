import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import {
  clampedMarqueeOverlay,
  GridRangeOverlays,
  MARQUEE_MARGIN,
  MARQUEE_PHASE,
  type MarqueeViewport,
} from '../GridOverlays';
import { HEADER_HEIGHT, ROW_HEIGHT } from '../types';

const GUTTER = 48;
const OFFSETS = [0, 120, 240, 360, 480];

function baseProps() {
  return {
    rect: { r0: 0, c0: 0, r1: 0, c1: 0 },
    hasCells: true,
    copiedRect: null,
    cutRect: null,
    fillPreview: null,
    cellMoveDrop: null,
    invalidRects: [],
    pasteFrames: [],
    interacting: false,
    showMoveEdges: false,
    showFillHandle: false,
    gutterWidth: GUTTER,
    offsets: OFFSETS,
    testIdPrefix: 'grid',
    onMoveBorderDown: vi.fn(),
    onFillHandleDown: vi.fn(),
    onFillHandleDoubleClick: vi.fn(),
  };
}

describe('marquee viewport clamping', () => {
  const tenThousandRows = { r0: 1, c0: 0, r1: 10_000, c1: 2 };
  const rawTop = tenThousandRows.r0 * ROW_HEIGHT; // 33 (not a multiple of 8)
  const rawBottom = (tenThousandRows.r1 + 1) * ROW_HEIGHT; // 330_033

  it('clamps a 10,000-row copy marquee at the top of the viewport and suppresses only the clipped bottom edge', () => {
    const viewport: MarqueeViewport = { scrollTop: 0, scrollLeft: 0, height: 600, width: 600 };
    render(<GridRangeOverlays {...baseProps()} copiedRect={tenThousandRows} marqueeViewport={viewport} />);

    const el = screen.getByTestId('grid-copy-marquee');
    const top = parseFloat(el.style.top);
    const height = parseFloat(el.style.height);

    expect(top).toBe(rawTop);
    expect(height).toBeLessThanOrEqual(viewport.height + MARQUEE_MARGIN * 2 + MARQUEE_PHASE);
    expect(height).toBeLessThan(2000);
    expect(el.className).toContain('sg-marching-ants');
    expect(el.className).not.toContain('sg-marquee-clip-top');
    expect(el.className).toContain('sg-marquee-clip-bottom');
    expect(el.className).not.toContain('sg-marquee-clip-left');
    expect(el.className).not.toContain('sg-marquee-clip-right');
  });

  it('snaps clipped top to an exact 8px multiple from the logical top so dash phase never jitters on scroll', () => {
    for (const scrollTop of [500, 10_003, 150_117, 250_005]) {
      const viewport: MarqueeViewport = { scrollTop, scrollLeft: 0, height: 600, width: 600 };
      const box = clampedMarqueeOverlay(tenThousandRows, GUTTER, OFFSETS, viewport);
      expect(box).not.toBeNull();
      const top = Number(box!.style.top);
      const height = Number(box!.style.height);

      expect((top - rawTop) % MARQUEE_PHASE).toBe(0);
      expect(top).toBeLessThanOrEqual(scrollTop - MARQUEE_MARGIN);
      expect(top + height).toBeGreaterThanOrEqual(scrollTop + viewport.height + MARQUEE_MARGIN);
      expect(height).toBeLessThan(2000);
      expect(box!.clipTop).toBe(true);
      expect(box!.clipBottom).toBe(true);
    }
  });

  it('shows the real bottom edge and suppresses only the clipped top edge when scrolled to the bottom', () => {
    const viewport: MarqueeViewport = {
      scrollTop: rawBottom - 400,
      scrollLeft: 0,
      height: 600,
      width: 600,
    };
    render(<GridRangeOverlays {...baseProps()} cutRect={tenThousandRows} marqueeViewport={viewport} />);

    const el = screen.getByTestId('grid-cut-marquee');
    const top = parseFloat(el.style.top);
    const height = parseFloat(el.style.height);

    expect(top + height).toBe(rawBottom);
    expect((top - rawTop) % MARQUEE_PHASE).toBe(0);
    expect(height).toBeLessThan(2000);
    expect(el.className).toContain('sg-cut-marquee');
    expect(el.className).toContain('sg-marquee-clip-top');
    expect(el.className).not.toContain('sg-marquee-clip-bottom');
  });

  it('clamps horizontally and suppresses clipped left and right edges with 8px phase alignment', () => {
    const wideOffsets = [0, 500, 1000, 1500, 2000, 2500];
    const wideRect = { r0: 0, c0: 0, r1: 5, c1: 4 };
    const viewport: MarqueeViewport = { scrollTop: 0, scrollLeft: 603, height: 600, width: 500 };

    const box = clampedMarqueeOverlay(wideRect, GUTTER, wideOffsets, viewport);
    expect(box).not.toBeNull();
    const rawLeft = GUTTER + wideOffsets[0]!;
    const left = Number(box!.style.left);
    const width = Number(box!.style.width);

    expect((left - rawLeft) % MARQUEE_PHASE).toBe(0);
    expect(width).toBeLessThan(1000);
    expect(box!.clipLeft).toBe(true);
    expect(box!.clipRight).toBe(true);
    expect(box!.clipTop).toBe(false);
    expect(box!.clipBottom).toBe(false);
  });

  it('omits the marquee element when the copied range is scrolled completely out of view', () => {
    const viewport: MarqueeViewport = { scrollTop: 5000, scrollLeft: 0, height: 600, width: 600 };
    render(<GridRangeOverlays {...baseProps()} copiedRect={{ r0: 0, c0: 0, r1: 5, c1: 2 }} marqueeViewport={viewport} />);
    expect(screen.queryByTestId('grid-copy-marquee')).toBeNull();
  });

  it('tracks live scrollRef scroll events and updates clipped edges without phase jitter', () => {
    const scroller = document.createElement('div');
    Object.defineProperty(scroller, 'clientHeight', { value: 600 + HEADER_HEIGHT, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: 600, configurable: true });
    scroller.scrollTop = 0;
    scroller.scrollLeft = 0;
    const scrollRef = { current: scroller };

    render(<GridRangeOverlays {...baseProps()} copiedRect={tenThousandRows} scrollRef={scrollRef} />);
    let el = screen.getByTestId('grid-copy-marquee');
    expect(parseFloat(el.style.top)).toBe(rawTop);
    expect(el.className).not.toContain('sg-marquee-clip-top');
    expect(el.className).toContain('sg-marquee-clip-bottom');

    act(() => {
      scroller.scrollTop = 50_000;
      fireEvent.scroll(scroller);
    });
    el = screen.getByTestId('grid-copy-marquee');
    expect((parseFloat(el.style.top) - rawTop) % MARQUEE_PHASE).toBe(0);
    expect(parseFloat(el.style.height)).toBeLessThan(2000);
    expect(el.className).toContain('sg-marquee-clip-top');
    expect(el.className).toContain('sg-marquee-clip-bottom');
  });
});

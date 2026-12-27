import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { useUiScale } from '../useUiScale';

vi.mock('../../utils/uiScale', () => ({
  getUiScale: vi.fn(() => 1),
  refreshUiScale: vi.fn(),
  setUiScale: vi.fn(),
  UI_SCALE_STEP: 0.1,
  UI_SCALE_DEFAULT: 1,
}));

function Harness() {
  useUiScale();
  return <div data-testid="ui-surface" />;
}

describe('useUiScale', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('prevents default on ctrl+wheel events so WebView2 does not page-zoom non-map chrome (#833)', () => {
    const { getByTestId } = render(<Harness />);
    const surface = getByTestId('ui-surface');

    const pinchEvent = new WheelEvent('wheel', {
      deltaY: -8,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    surface.dispatchEvent(pinchEvent);

    expect(pinchEvent.defaultPrevented).toBe(true);
  });

  it('leaves plain wheel events unprevented so panels and tables still scroll', () => {
    const { getByTestId } = render(<Harness />);
    const surface = getByTestId('ui-surface');

    const scrollEvent = new WheelEvent('wheel', {
      deltaY: 40,
      ctrlKey: false,
      bubbles: true,
      cancelable: true,
    });
    surface.dispatchEvent(scrollEvent);

    expect(scrollEvent.defaultPrevented).toBe(false);
  });

  it('runs in bubble phase so a map child listener sees the pinch before window prevents it', () => {
    const order: string[] = [];
    const { getByTestId } = render(<Harness />);
    const surface = getByTestId('ui-surface');

    const onChildWheel = (e: WheelEvent) => {
      order.push(`child:${e.defaultPrevented}`);
    };
    surface.addEventListener('wheel', onChildWheel, { passive: false });

    const pinchEvent = new WheelEvent('wheel', {
      deltaY: -6,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    surface.dispatchEvent(pinchEvent);
    surface.removeEventListener('wheel', onChildWheel);

    expect(order).toEqual(['child:false']);
    expect(pinchEvent.defaultPrevented).toBe(true);
  });
});

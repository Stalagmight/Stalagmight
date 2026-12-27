import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useUIStore } from '../../../store/uiStore';
import { metersToMapCoords } from '../../../utils/coordinates';
import { useReportMapCenter } from '../useReportMapCenter';

/** Just enough of a MapLibre map: a center, and its `moveend` listeners. */
function fakeMap(x: number, y: number) {
  const listeners = new Set<() => void>();
  let at = metersToMapCoords(x, y, null);
  return {
    getCenter: () => ({ lng: at[0], lat: at[1] }),
    on: (_: string, f: () => void) => listeners.add(f),
    off: (_: string, f: () => void) => listeners.delete(f),
    moveTo: (nx: number, ny: number) => {
      at = metersToMapCoords(nx, ny, null);
      listeners.forEach((f) => f());
    },
    listeners,
  };
}

const center = () => useUIStore.getState().getMapViewportCenter();
afterEach(() => useUIStore.setState({ mapViewportCenterProject: null }));

describe('useReportMapCenter', () => {
  it('answers the origin until there is a map, then follows its center', () => {
    const map = fakeMap(30, -12);
    const { rerender, unmount } = renderHook(({ loaded }) => useReportMapCenter({ current: map as never }, loaded, null), {
      initialProps: { loaded: false },
    });
    expect(center()).toEqual({ x: 0, y: 0 });
    rerender({ loaded: true });
    expect(center().x).toBeCloseTo(30, 6);
    expect(center().y).toBeCloseTo(-12, 6);
    map.moveTo(100, 50);
    expect(center().x).toBeCloseTo(100, 6);
    unmount();
    expect(map.listeners.size).toBe(0);
    expect(center()).toEqual({ x: 0, y: 0 });
  });
});

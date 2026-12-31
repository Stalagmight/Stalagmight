/**
 * Where the search circle lands in the layer stack, and that it survives a
 * style rebuild. The fake map keeps the layers in draw order, as MapLibre does.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render } from '@testing-library/react';
import type * as maplibregl from 'maplibre-gl';

vi.mock('maplibre-gl', () => ({ default: {} }));

import SurfaceEstimateCircle from '../SurfaceEstimateCircle';
import { SATELLITE_BOTTOM_CANDIDATES } from '../mapUtils';
import { useSurfaceEstimateStore } from '../../../store/surfaceEstimateStore';

const CIRCLE = ['surface-estimate-fill', 'surface-estimate-outline'];
const SURVEY = 'survey-ghost-shots-hitbox';

function makeMap(initial: string[]) {
  const layers = [...initial];
  const sources = new Set<string>();
  const handlers = new Map<string, Set<() => void>>();
  let loaded = true;
  const on = (type: string, fn: () => void) => {
    handlers.set(type, (handlers.get(type) ?? new Set()).add(fn));
  };
  const needStyle = () => {
    if (!loaded) throw new Error('Style is not done loading');
  };
  const map = {
    style: {},
    on,
    once: on,
    getLayer: (id: string) => (layers.includes(id) ? { id } : undefined),
    addLayer: (layer: { id: string }, before?: string) => {
      needStyle();
      layers.splice(before ? layers.indexOf(before) : layers.length, 0, layer.id);
    },
    removeLayer: (id: string) => {
      needStyle();
      layers.splice(layers.indexOf(id), 1);
    },
    getSource: (id: string) => (sources.has(id) ? {} : undefined),
    addSource: (id: string) => {
      needStyle();
      if (sources.has(id)) throw new Error(`Source "${id}" already exists.`);
      sources.add(id);
    },
    removeSource: (id: string) => {
      needStyle();
      sources.delete(id);
    },
  };
  const fire = (type: string) => {
    if (type === 'webglcontextlost') loaded = false;
    if (type === 'style.load') loaded = true;
    for (const fn of handlers.get(type) ?? []) fn();
  };
  return { map: map as unknown as maplibregl.Map, layers, fire };
}

const estimate = {
  kind: 'estimated' as const,
  latitude: 20.5,
  longitude: -87.4,
  radius_m: 25,
  nearest_gps_m: 500,
  survey_disagrees: false,
};
const show = (value: typeof estimate | null) => act(() => useSurfaceEstimateStore.setState({ estimate: value }));

beforeEach(() => useSurfaceEstimateStore.setState({ estimate }));
afterEach(() => useSurfaceEstimateStore.setState({ estimate: null }));

describe('SurfaceEstimateCircle', () => {
  it('stays above satellite imagery turned on after it, with the grid off or on', () => {
    for (const stack of [[SURVEY], ['grid-lines', SURVEY]]) {
      const { map, layers } = makeMap(stack);
      const { unmount } = render(<SurfaceEstimateCircle map={map} gpsOrigin={null} />);
      const anchor = SATELLITE_BOTTOM_CANDIDATES.find((id) => map.getLayer(id));
      map.addLayer({ id: 'satellite', type: 'raster', source: 's' }, anchor);
      expect(layers).toEqual(['satellite', ...CIRCLE, ...stack]);
      unmount();
    }
  });

  it('waits out a style rebuild, then draws the current estimate once', () => {
    const { map, layers, fire } = makeMap([SURVEY]);
    render(<SurfaceEstimateCircle map={map} gpsOrigin={null} />);
    fire('webglcontextlost');
    show({ ...estimate, radius_m: 40 });
    fire('webglcontextrestored');
    fire('style.load');
    expect(layers).toEqual([...CIRCLE, SURVEY]);
  });

  it('removes a circle the rebuilt style brings back after the estimate is gone', () => {
    const { map, layers, fire } = makeMap([SURVEY]);
    render(<SurfaceEstimateCircle map={map} gpsOrigin={null} />);
    fire('webglcontextlost');
    show(null);
    fire('webglcontextrestored');
    fire('style.load');
    expect(layers).toEqual([SURVEY]);
  });
});

import { describe, expect, it } from 'vitest';
import type * as maplibregl from 'maplibre-gl';
import { SATELLITE_SOURCE_ID, syncSatelliteLayer } from './satelliteLayer';
import type { TileConfig } from '../../utils/tileConfig';

/** The slice of a MapLibre map `syncSatelliteLayer` touches. */
function fakeMap() {
  const sources = new Map<string, unknown>();
  const layers = new Map<string, unknown>();
  let added = 0;
  const map = {
    getSource: (id: string) => sources.get(id),
    getLayer: (id: string) => layers.get(id),
    addSource: (id: string, spec: unknown) => {
      sources.set(id, spec);
      added += 1;
    },
    removeSource: (id: string) => sources.delete(id),
    addLayer: (spec: { id: string }) => layers.set(spec.id, spec),
    removeLayer: (id: string) => layers.delete(id),
    getStyle: () => ({ layers: [...layers.values()] }),
  };
  return { map: map as unknown as maplibregl.Map, sourcesAdded: () => added, sources };
}

const config = (patch: Partial<TileConfig> = {}): TileConfig => ({
  tiles: ['stalagmight-tiles://custom-0a1b2c3d/{z}/{y}/{x}?r=0badf00d'],
  attribution: '(c) Somebody',
  tileSize: 256,
  minZoom: 0,
  maxZoom: 19,
  credentialKey: '00000001',
  ...patch,
});

describe('syncSatelliteLayer', () => {
  it('keeps the source for an unchanged config and rebuilds it for a new key', () => {
    const { map, sourcesAdded, sources } = fakeMap();
    expect(syncSatelliteLayer(map, config(), { opacity: 1 })).toBe(true);
    expect(syncSatelliteLayer(map, config(), { opacity: 1 })).toBe(false);
    expect(sourcesAdded()).toBe(1);

    // Same URL (the key is never in it), different key: tiles refused with the
    // old key must be asked for again.
    expect(syncSatelliteLayer(map, config({ credentialKey: '00000002' }), { opacity: 1 })).toBe(true);
    expect(sourcesAdded()).toBe(2);

    expect(syncSatelliteLayer(map, null, { opacity: 1 })).toBe(false);
    expect(sources.has(SATELLITE_SOURCE_ID)).toBe(false);
  });
});

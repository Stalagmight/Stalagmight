import type * as maplibregl from 'maplibre-gl';
import type { TileConfig } from '../../utils/tileConfig';

/** Source and layer id every map surface draws imagery under. */
export const SATELLITE_SOURCE_ID = 'satellite-tiles';

/** What the current satellite source was built from, to tell an unchanged
 *  config (keep the tiles MapLibre holds) from a changed one (rebuild). */
function sourceKey(tileConfig: TileConfig): string {
  return JSON.stringify([
    tileConfig.tiles,
    tileConfig.tileSize,
    tileConfig.minZoom,
    tileConfig.maxZoom,
    tileConfig.credentialKey ?? null,
  ]);
}

const appliedKeys = new WeakMap<maplibregl.Map, string>();

/**
 * Make `map`'s satellite layer draw `tileConfig`, or remove it for `null`.
 *
 * A raster source cannot be re-pointed in place, so a provider switch (or an
 * edit to a custom provider, which changes its URL's revision or its
 * `credentialKey`) removes the layer and source and adds them again. An unchanged config is a no-op, so
 * calling this on every render-time effect keeps the loaded tiles.
 *
 * Returns `true` when the layer was (re)added.
 */
export function syncSatelliteLayer(
  map: maplibregl.Map,
  tileConfig: TileConfig | null,
  options: { opacity: number; beforeId?: string | undefined; atBottom?: boolean },
): boolean {
  const key = tileConfig ? sourceKey(tileConfig) : null;
  const present = !!map.getSource(SATELLITE_SOURCE_ID);
  if (present && key !== null && appliedKeys.get(map) === key) return false;

  if (map.getLayer(SATELLITE_SOURCE_ID)) map.removeLayer(SATELLITE_SOURCE_ID);
  if (present) map.removeSource(SATELLITE_SOURCE_ID);
  appliedKeys.delete(map);
  if (!tileConfig || key === null) return false;

  map.addSource(SATELLITE_SOURCE_ID, {
    type: 'raster',
    tiles: tileConfig.tiles,
    tileSize: tileConfig.tileSize,
    attribution: tileConfig.attribution,
    minzoom: tileConfig.minZoom,
    maxzoom: tileConfig.maxZoom,
  });
  // `atBottom`: under every layer already on the map, for a surface whose
  // other layers were added first (Global View's survey overlay).
  const beforeId = options.atBottom
    ? map.getStyle().layers?.[0]?.id
    : options.beforeId && map.getLayer(options.beforeId)
      ? options.beforeId
      : undefined;
  map.addLayer(
    {
      id: SATELLITE_SOURCE_ID,
      type: 'raster',
      source: SATELLITE_SOURCE_ID,
      paint: { 'raster-opacity': options.opacity },
    },
    beforeId,
  );
  appliedKeys.set(map, key);
  return true;
}

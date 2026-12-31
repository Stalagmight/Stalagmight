import type * as maplibregl from 'maplibre-gl';

/**
 * Check if map instance has a live style (not destroyed).
 * Uses internal property access since maplibre-gl doesn't expose this publicly.
 * After map.remove() is called, the internal style object is destroyed,
 * and any calls to getLayer/getSource/etc will throw.
 */
export function hasLiveStyle(map: maplibregl.Map | null): boolean {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return !!(map && (map as any).style);
}

/**
 * Anchor candidates, bottom-most first, for an overlay that must draw beneath
 * the survey: pass the first one `getLayer` resolves as `beforeId`.
 *
 * `initializeLayers` adds the ghost shot hitbox first, so it is the bottom of
 * the survey stack; the rest are live fallbacks, not decoration, since an
 * unresolved anchor means MapLibre appends the overlay ON TOP of everything.
 * `survey-custom-render` (the WebGL geometry) is last because anchoring there
 * puts the overlay under the geometry but above the ghosts and loop closures.
 * Every id here must be one production code actually creates - the bug this
 * list replaced was a lone `survey-shots`, a stock layer the custom renderer
 * removed.
 */
export const BOTTOM_SURVEY_LAYERS = [
  'survey-ghost-shots-hitbox',
  'survey-ghost-shots',
  'survey-custom-render',
] as const;

/** The search circle's fill, the lower of its two layers. */
export const SURFACE_ESTIMATE_FILL_LAYER = 'surface-estimate-fill';

/**
 * Anchor candidates for the search circle, which goes below the grid. The grid
 * has to lead: it anchors on the same bottom-most survey layer, so whichever
 * came later would otherwise be on top.
 */
export const SURFACE_ESTIMATE_BOTTOM_CANDIDATES = ['grid-lines', ...BOTTOM_SURVEY_LAYERS] as const;

/**
 * Anchor candidates for the satellite raster, which goes below the search
 * circle, the grid and the survey, in that order from the bottom. Anchoring it
 * on a layer above one of them would let the 0.7-opacity raster hide it.
 */
export const SATELLITE_BOTTOM_CANDIDATES = [
  SURFACE_ESTIMATE_FILL_LAYER,
  ...SURFACE_ESTIMATE_BOTTOM_CANDIDATES,
] as const;

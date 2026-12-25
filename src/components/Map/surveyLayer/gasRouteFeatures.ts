/**
 * The gas route highlight's GeoJSON (#233): one LineString per route leg, with
 * `isJump` flagged so jump legs draw faded (#243). A leg with an endpoint on a
 * line the map does not draw (a hidden Section's line, #327) is left out, like
 * the line itself.
 */
import type { RouteLeg } from '../../../types/ipc.generated';
import type { GpsOrigin } from '../../../types/config';
import type { Station, StationRef } from '../../../types/project';
import { metersToMapCoords } from '../../../utils/coordinates';
import { findStation } from '../../../utils/findStation';

export function gasRouteFeatures(
  legs: readonly (RouteLeg & { color: string })[],
  stations: readonly Pick<Station, 'station_ref' | 'coordinates'>[],
  hiddenLines: ReadonlySet<number>,
  gpsOrigin: GpsOrigin | null,
) {
  if (legs.length === 0) return [];
  // Resolve only the route's endpoints via the cached station index, caching
  // projected coordinates per unique route vertex so consecutive legs sharing a
  // station project it once without scanning or materializing unrelated stations.
  const coordCache = new Map<string, [number, number] | null>();
  const coordFor = (ref: StationRef): [number, number] | null => {
    if (hiddenLines.has(ref.line_id)) return null;
    const key = `${ref.line_id}:${ref.station_index}`;
    const cached = coordCache.get(key);
    if (cached !== undefined) return cached;
    const st = findStation(stations, ref.line_id, ref.station_index);
    const coord = st
      ? (metersToMapCoords(st.coordinates.x, st.coordinates.y, gpsOrigin) as [number, number])
      : null;
    coordCache.set(key, coord);
    return coord;
  };
  return legs.flatMap((leg) => {
    const from = coordFor(leg.from);
    const to = coordFor(leg.to);
    if (!from || !to) return [];
    return [
      {
        type: 'Feature' as const,
        geometry: { type: 'LineString' as const, coordinates: [from, to] },
        properties: { isJump: leg.is_jump, segmentColor: leg.color },
      },
    ];
  });
}

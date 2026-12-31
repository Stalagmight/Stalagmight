import { mapCoordsToMeters, metersToMapCoords } from './coordinates';
import type { GpsOrigin } from '../types/config';

/** A search radius in round metres, never smaller than the estimate's. */
export function roundUpRadius(radiusM: number): number {
  const step = radiusM <= 10 ? 1 : radiusM <= 100 ? 5 : 10;
  return Math.ceil(radiusM / step) * step;
}

const RING_POINTS = 72;

/** The circle of `radiusM` metres around a GPS position, as a closed ring. */
export function surfaceCircle(
  center: { latitude: number; longitude: number },
  radiusM: number,
  gpsOrigin: GpsOrigin | null,
): GeoJSON.Feature<GeoJSON.Polygon> {
  const { x, y } = mapCoordsToMeters(center.longitude, center.latitude, gpsOrigin);
  const ring = Array.from({ length: RING_POINTS + 1 }, (_, i) => {
    const angle = ((i % RING_POINTS) / RING_POINTS) * 2 * Math.PI;
    return metersToMapCoords(x + radiusM * Math.cos(angle), y + radiusM * Math.sin(angle), gpsOrigin);
  });
  return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
}

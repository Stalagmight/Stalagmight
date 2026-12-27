/**
 * Keeps `uiStore.mapViewportCenterProject` on the middle of the map: where the
 * New Line form's "Map center" puts a line (#920). Reported when the camera
 * settles, not per frame. The map stays mounted under the Data workspace, so
 * the form has it there too; with no map (WebGL off, still loading) the store
 * answers the local origin.
 */
import { useEffect, type RefObject } from 'react';
import type { Map as MapLibreMap } from 'maplibre-gl';
import { useUIStore } from '../../store/uiStore';
import type { GpsOrigin } from '../../types/config';
import { mapCoordsToMeters } from '../../utils/coordinates';

export function useReportMapCenter(
  map: RefObject<MapLibreMap | null>,
  mapLoaded: boolean,
  gpsOrigin: GpsOrigin | null,
): void {
  useEffect(() => {
    const m = map.current;
    if (!mapLoaded || !m) return undefined;
    const report = () => {
      const { lng, lat } = m.getCenter();
      useUIStore.getState().setMapViewportCenterProject(mapCoordsToMeters(lng, lat, gpsOrigin));
    };
    report();
    m.on('moveend', report);
    return () => {
      m.off('moveend', report);
      useUIStore.getState().setMapViewportCenterProject(null);
    };
  }, [map, mapLoaded, gpsOrigin]);
}

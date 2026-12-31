import { useEffect } from 'react';
import type * as maplibregl from 'maplibre-gl';
import type { GpsOrigin } from '../../types/config';
import { useSurfaceEstimateStore } from '../../store/surfaceEstimateStore';
import { useUIStore } from '../../store/uiStore';
import { roundUpRadius, surfaceCircle } from '../../utils/surfaceEstimate';
import { getThemeColor } from '../../utils/themeColors';
import { hasLiveStyle, SURFACE_ESTIMATE_BOTTOM_CANDIDATES, SURFACE_ESTIMATE_FILL_LAYER as FILL } from './mapUtils';
import { isStyleRestoring, onStyleRestored } from './surveyLayer/customRender/styleRestore';

const SOURCE = 'surface-estimate';
const OUTLINE = 'surface-estimate-outline';

/**
 * The area to search on the surface for the selected station, under the survey.
 * Dashed, so it does not read as the selection halo, which can share its colour.
 */
export default function SurfaceEstimateCircle({ map, gpsOrigin }: { map: maplibregl.Map; gpsOrigin: GpsOrigin | null }) {
  const estimate = useSurfaceEstimateStore((s) => s.estimate);
  const theme = useUIStore((s) => s.resolvedTheme);

  useEffect(() => {
    const remove = () => {
      if (!hasLiveStyle(map) || isStyleRestoring(map)) return;
      for (const id of [OUTLINE, FILL]) if (map.getLayer(id)) map.removeLayer(id);
      if (map.getSource(SOURCE)) map.removeSource(SOURCE);
    };
    // Also what a rebuilt style runs: it brings back the circle it was saved
    // with, which may since have changed or gone.
    const draw = () => {
      remove();
      if (estimate?.kind !== 'estimated' || !hasLiveStyle(map) || isStyleRestoring(map)) return;
      const color = getThemeColor('--cc-accent');
      const before = SURFACE_ESTIMATE_BOTTOM_CANDIDATES.find((id) => map.getLayer(id));
      map.addSource(SOURCE, {
        type: 'geojson',
        data: surfaceCircle(estimate, roundUpRadius(estimate.radius_m), gpsOrigin),
      });
      map.addLayer({ id: FILL, type: 'fill', source: SOURCE, paint: { 'fill-color': color, 'fill-opacity': 0.12 } }, before);
      map.addLayer({ id: OUTLINE, type: 'line', source: SOURCE, paint: { 'line-color': color, 'line-width': 2, 'line-dasharray': [3, 2] } }, before);
    };
    draw();
    const unsubscribe = onStyleRestored(map, draw);
    return () => {
      unsubscribe();
      remove();
    };
  }, [map, estimate, gpsOrigin, theme]);

  return null;
}

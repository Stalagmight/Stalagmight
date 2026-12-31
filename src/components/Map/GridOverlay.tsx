import { useEffect, useRef, useCallback } from 'react';
import * as maplibregl from 'maplibre-gl';
import { useShallow } from 'zustand/react/shallow';
import { getBoundsFromStationCoords, metersToMapCoords } from '../../utils/coordinates';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { hasLiveStyle, BOTTOM_SURVEY_LAYERS } from './mapUtils';
import { getThemeColor } from '../../utils/themeColors';
import type { GpsOrigin } from '../../types/config';

interface GridOverlayProps {
  map: maplibregl.Map;
  gpsOrigin: GpsOrigin | null;
}

/** Available grid spacing options in meters */
export const GRID_SPACING_OPTIONS = [1, 5, 10, 25, 50, 100] as const;

const MAX_LINES_PER_AXIS = 10_000;

function* gridPositions(min: number, max: number, spacing: number): Generator<number> {
  // Keep the grid anchored at zero as the survey grows beyond the line cap.
  const stride = Math.max(1, Math.ceil((max - min) / (spacing * MAX_LINES_PER_AXIS)));
  const effectiveSpacing = spacing * stride;
  const first = stride === 1 ? min : Math.ceil(min / effectiveSpacing) * effectiveSpacing;
  let position = first;
  for (let i = 0; i < MAX_LINES_PER_AXIS && position <= max; i++) {
    yield position;
    const next = first + (i + 1) * effectiveSpacing;
    if (!(next > position)) break;
    position = next;
  }
}

/**
 * GridOverlay renders a coordinate grid on the map that scales with the survey data.
 * Grid lines are rendered in map coordinates (meters) and update when the map view changes.
 */
export default function GridOverlay({ map, gpsOrigin }: GridOverlayProps) {
  const layerAdded = useRef(false);
  const showGrid = useUIStore((s) => s.showGrid);
  const gridSpacing = useUIStore((s) => s.gridSpacing);
  // Subscribe to resolvedTheme so gridColor re-reads the CSS variable on theme change
  useUIStore((s) => s.resolvedTheme);
  const { stations, surveyData } = useProjectStore(
    useShallow((s) => ({ stations: s.stations, surveyData: s.surveyData })),
  );

  const gridColor = getThemeColor('--cc-grid-default');

  // Generate grid GeoJSON based on current station bounds
  const generateGridGeoJSON = useCallback((): GeoJSON.FeatureCollection => {
    if (!Number.isFinite(gridSpacing) || gridSpacing < 0.1 || gridSpacing > 10_000) {
      return { type: 'FeatureCollection', features: [] };
    }
    const hasSurveyCoords = surveyData !== null && surveyData.stationCount > 0;
    if (!hasSurveyCoords && stations.length === 0) {
      return { type: 'FeatureCollection', features: [] };
    }

    // Calculate bounds directly from SoA coordinates when available to avoid
    // materializing lazy Station objects on every grid rebuild.
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;

    if (hasSurveyCoords) {
      const b = getBoundsFromStationCoords(surveyData.stationCoords);
      minX = b.minX;
      maxX = b.maxX;
      minY = b.minY;
      maxY = b.maxY;
    } else {
      for (const station of stations) {
        const { x, y } = station.coordinates;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    // Expand bounds generously so grid extends well beyond the survey
    const width = maxX - minX;
    const height = maxY - minY;
    const padding = Math.max(width, height) * 1.0;
    minX -= padding;
    maxX += padding;
    minY -= padding;
    maxY += padding;

    // Align to grid spacing
    const gridMinX = Math.floor(minX / gridSpacing) * gridSpacing;
    const gridMaxX = Math.ceil(maxX / gridSpacing) * gridSpacing;
    const gridMinY = Math.floor(minY / gridSpacing) * gridSpacing;
    const gridMaxY = Math.ceil(maxY / gridSpacing) * gridSpacing;

    if (![gridMinX, gridMaxX, gridMinY, gridMaxY].every(Number.isFinite)) {
      return { type: 'FeatureCollection', features: [] };
    }
    const features: GeoJSON.Feature[] = [];

    // Vertical lines (constant X)
    for (const x of gridPositions(gridMinX, gridMaxX, gridSpacing)) {
      const start = metersToMapCoords(x, gridMinY, gpsOrigin);
      const end = metersToMapCoords(x, gridMaxY, gpsOrigin);
      features.push({
        type: 'Feature',
        properties: { type: 'grid-line' },
        geometry: {
          type: 'LineString',
          coordinates: [start, end],
        },
      });
    }

    // Horizontal lines (constant Y)
    for (const y of gridPositions(gridMinY, gridMaxY, gridSpacing)) {
      const start = metersToMapCoords(gridMinX, y, gpsOrigin);
      const end = metersToMapCoords(gridMaxX, y, gpsOrigin);
      features.push({
        type: 'Feature',
        properties: { type: 'grid-line' },
        geometry: {
          type: 'LineString',
          coordinates: [start, end],
        },
      });
    }

    return { type: 'FeatureCollection', features };
  }, [stations, surveyData, gridSpacing, gpsOrigin]);

  // Add/update grid layer
  useEffect(() => {
    if (!map) return;

    const sourceId = 'grid-source';
    const layerId = 'grid-lines';

    const updateGrid = () => {
      const geojson = generateGridGeoJSON();
      const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
      if (source) {
        source.setData(geojson);
      }
    };

    if (showGrid && !layerAdded.current) {
      // Add source and layer
      const geojson = generateGridGeoJSON();

      if (!map.getSource(sourceId)) {
        map.addSource(sourceId, {
          type: 'geojson',
          data: geojson,
        });
      }

      if (!map.getLayer(layerId)) {
        // The grid belongs under every survey layer, ghosts and loop closures
        // included, which the first candidate gives; the last one only lands it
        // under the geometry, above ghosts and closures. No anchor means no
        // survey layer exists yet, and layers added after this one are appended
        // above it anyway.
        const firstSurveyLayer = BOTTOM_SURVEY_LAYERS.find((id) => map.getLayer(id));
        map.addLayer(
          {
            id: layerId,
            type: 'line',
            source: sourceId,
            paint: {
              'line-color': gridColor,
              'line-width': 1,
              'line-opacity': 0.8,
            },
          },
          firstSurveyLayer
        );
      }

      layerAdded.current = true;
    } else if (!showGrid && layerAdded.current) {
      // Remove layer and source
      if (map.getLayer(layerId)) {
        map.removeLayer(layerId);
      }
      if (map.getSource(sourceId)) {
        map.removeSource(sourceId);
      }
      layerAdded.current = false;
    } else if (showGrid && layerAdded.current) {
      // Update existing grid data
      updateGrid();
    }

    return () => {
      // Guard against map being destroyed (race condition on unmount)
      if (!hasLiveStyle(map)) {
        layerAdded.current = false;
        return;
      }

      try {
        if (map.getLayer(layerId)) {
          map.removeLayer(layerId);
        }
        if (map.getSource(sourceId)) {
          map.removeSource(sourceId);
        }
      } catch {
        // Map already destroyed during unmount, cleanup not needed
      }
      layerAdded.current = false;
    };
  }, [map, showGrid, generateGridGeoJSON, gridColor]);

  // Update grid color when config changes
  useEffect(() => {
    if (!map || !showGrid) return;

    const layerId = 'grid-lines';
    if (map.getLayer(layerId)) {
      map.setPaintProperty(layerId, 'line-color', gridColor);
    }
  }, [map, showGrid, gridColor]);

  // Update grid when spacing changes
  useEffect(() => {
    if (!map || !showGrid) return;

    const sourceId = 'grid-source';
    const source = map.getSource(sourceId) as maplibregl.GeoJSONSource | undefined;
    if (source) {
      source.setData(generateGridGeoJSON());
    }
  }, [map, showGrid, gridSpacing, generateGridGeoJSON]);

  return null;
}

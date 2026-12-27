import { useEffect, useMemo, useRef, useCallback, useState, forwardRef, useImperativeHandle } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import * as maplibregl from 'maplibre-gl';
import type { ProjectMetadata } from '../../types/project';
import GlobalSurveyLayer, { type SystemGeometry, generateSystemColor } from './GlobalSurveyLayer';
import type { SurveyGeometry } from '../../types/survey';
import { useGlobalViewStore, type SystemGeometryState } from '../../store/globalViewStore';
import { ViewModeToggle, useViewMode, type ViewMode } from './ViewModeToggle';
import { useSatelliteImagery } from '../../hooks/useSatelliteImagery';
import { syncSatelliteLayer, SATELLITE_SOURCE_ID } from '../Map/satelliteLayer';
import { attachDragReleaseForwarder } from '../../utils/mapDragRelease';
import { getMapThemeColors, getThemeColor } from '../../utils/themeColors';
import { useUIStore } from '../../store/uiStore';
import { useNetworkStore } from '../../store/networkStore';
import { formatFixed, formatNumber } from '../../i18n/format';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { testIdPart } from '../../utils/testId';
import { MapAttribution } from '../Map/MapAttribution';
import { OfflineIndicator } from '../common/OfflineIndicator';
import { createMap } from '../Map/createMap';
import { MapUnavailable } from '../Map/MapUnavailable';

/** Local storage key for persisting map position/zoom. */
const MAP_STATE_STORAGE_KEY = 'globalViewMapState';

/** Shape of persisted map state. */
interface PersistedMapState {
  center: [number, number]; // [lng, lat]
  zoom: number;
}

/**
 * The zoom range of the Global View. Not the imagery provider's: a provider
 * with fewer zoom levels is overzoomed, and switching providers must not
 * re-clamp (or re-create) the map.
 */
const GLOBAL_VIEW_MIN_ZOOM = 0;
const GLOBAL_VIEW_MAX_ZOOM = 22;

/**
 * Load persisted map state from local storage.
 * Returns null if no valid state is found.
 * Clamps restored zoom to the tile provider's supported range.
 */
function loadPersistedMapState(): PersistedMapState | null {
  try {
    const stored = localStorage.getItem(MAP_STATE_STORAGE_KEY);
    if (!stored) return null;

    const parsed = JSON.parse(stored);
    // Validate structure, types, and coordinate ranges
    // MapLibre throws on latitude outside [-90, 90]
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray(parsed.center) &&
      parsed.center.length === 2 &&
      typeof parsed.center[0] === 'number' &&
      typeof parsed.center[1] === 'number' &&
      typeof parsed.zoom === 'number' &&
      Number.isFinite(parsed.center[0]) &&
      Number.isFinite(parsed.center[1]) &&
      Number.isFinite(parsed.zoom) &&
      parsed.center[0] >= -180 &&
      parsed.center[0] <= 180 &&
      parsed.center[1] >= -90 &&
      parsed.center[1] <= 90
    ) {
      return {
        center: [parsed.center[0], parsed.center[1]],
        // Clamp zoom to the map's range
        zoom: Math.max(GLOBAL_VIEW_MIN_ZOOM, Math.min(GLOBAL_VIEW_MAX_ZOOM, parsed.zoom)),
      };
    }
  } catch {
    // Invalid JSON or other error - ignore
  }
  return null;
}

/**
 * Save map state to local storage.
 */
function saveMapState(center: [number, number], zoom: number): void {
  try {
    const state: PersistedMapState = { center, zoom };
    localStorage.setItem(MAP_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Local storage may be full or disabled - ignore
  }
}

/**
 * Handle exposed by GlobalViewMap for parent components.
 */
export interface GlobalViewMapHandle {
  /**
   * Get centroids of all GPS-positioned systems.
   * Returns a Map of file_path -> [lng, lat] centroid.
   * For systems with geometry, uses the average of all station positions.
   * For systems without geometry, uses gps_center.
   */
  getSystemCentroids: () => Map<string, [number, number]>;
}

interface GlobalViewMapProps {
  projects: ProjectMetadata[];
  selectedProjectId: string | null;
  onProjectSelect: (filePath: string) => void;
  onProjectOpen: (filePath: string) => void;
  /** Survey geometry data keyed by file_path. */
  geometryData?: Map<string, SurveyGeometry>;
  /** Loading states keyed by file_path. */
  geometryStates?: Map<string, SystemGeometryState>;
  /** Search filter term (owned by GlobalView, passed down for filtering) */
  searchTerm?: string;
  /** Called when user right-clicks on a system (for context menu). */
  onContextMenu?: (filePath: string, x: number, y: number) => void;
  /** Called to zoom to a specific system by file path. */
  zoomToSystem?: string | null;
  /** Called after zoom to system is handled, to clear the zoom request. */
  onZoomHandled?: () => void;
}

/**
 * Map component for GlobalView showing all GPS-positioned systems.
 * Uses MapLibre GL JS with satellite tiles.
 */
const GlobalViewMap = forwardRef<GlobalViewMapHandle, GlobalViewMapProps>(function GlobalViewMap(
  {
    projects,
    selectedProjectId,
    onProjectSelect,
    onProjectOpen,
    geometryData = new Map(),
    geometryStates = new Map(),
    searchTerm = '',
    onContextMenu,
    zoomToSystem,
    onZoomHandled,
  },
  ref
) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const markersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const surveyLayerRef = useRef<GlobalSurveyLayer | null>(null);
  const errorPopupRef = useRef<maplibregl.Popup | null>(null);
  const errorPopupFilePathRef = useRef<string | null>(null);
  const markerTooltipRef = useRef<HTMLDivElement | null>(null);
  const contextMenuOpenRef = useRef(false);
  const [mapLoaded, setMapLoaded] = useState(false);
  const [webgl2Unavailable, setWebgl2Unavailable] = useState(false);
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const resolvedTheme = useUIStore((s) => s.resolvedTheme);
  // Buffer for geometry data that arrives before map is ready
  const pendingGeometryRef = useRef<Map<string, SurveyGeometry> | null>(null);
  // Store searchTerm in ref for access during map initialization (avoids stale closure)
  const searchTermRef = useRef(searchTerm);
  searchTermRef.current = searchTerm;
  // Flag to suppress persistence for "Fit All" button (temporary override per spec)
  const suppressNextPersistRef = useRef(false);

  // Access lazy loading functions and multi-select from store
  const {
    loadGeometryBatch,
    selectedSystemIds,
    selectSystem,
    toggleSystemSelection,
    cancelPendingLoads,
    invalidationVersion,
  } = useGlobalViewStore(
    useShallow((s) => ({
      loadGeometryBatch: s.loadGeometryBatch,
      selectedSystemIds: s.selectedSystemIds,
      selectSystem: s.selectSystem,
      toggleSystemSelection: s.toggleSystemSelection,
      cancelPendingLoads: s.cancelPendingLoads,
      invalidationVersion: s.invalidationVersion,
    })),
  );

  // View mode state (persisted in localStorage)
  const [viewMode, setViewMode] = useViewMode();
  // Store viewMode in ref for callbacks that need current value without closure staleness
  const viewModeRef = useRef<ViewMode>(viewMode);
  viewModeRef.current = viewMode;

  // The FPS-driven tolerance throttle was removed with the GeoJSON source (#mem):
  // GlobalSurveyLayer now serves bulk geometry as on-demand vector tiles, which
  // bound rendered geometry to the visible tiles. GeoJSON `tolerance` (whole-
  // source simplification) has no vector-tile equivalent, so there is nothing
  // left for an FPS monitor to throttle.

  // Filter to only projects with GPS coordinates (null check only, no sentinel).
  // Memoized on `projects` so geometryStates updates (such as a damaged project
  // settling into 'error') do not produce a new array identity and re-trigger
  // the viewport lazy-loader in a tight retry loop.
  const gpsProjects = useMemo(
    () => projects.filter((p) => p.gps_center !== null),
    [projects],
  );
  const hasGpsProjects = gpsProjects.length > 0;

  // Store gpsProjects and geometryData in refs for imperative handle
  const gpsProjectsRef = useRef(gpsProjects);
  const geometryDataRef = useRef(geometryData);
  useEffect(() => {
    gpsProjectsRef.current = gpsProjects;
    geometryDataRef.current = geometryData;
  }, [gpsProjects, geometryData]);

  // Expose imperative handle for parent to get system centroids
  useImperativeHandle(ref, () => ({
    getSystemCentroids: () => {
      const centroids = new Map<string, [number, number]>();

      for (const project of gpsProjectsRef.current) {
        const geometry = geometryDataRef.current.get(project.file_path);

        if (geometry && geometry.shots.length > 0) {
          // Calculate centroid from station positions
          const stations = new Set<string>();
          let sumLng = 0;
          let sumLat = 0;

          for (const shot of geometry.shots) {
            const fromKey = `${shot.from[0]},${shot.from[1]}`;
            const toKey = `${shot.to[0]},${shot.to[1]}`;

            if (!stations.has(fromKey)) {
              stations.add(fromKey);
              sumLng += shot.from[0];
              sumLat += shot.from[1];
            }
            if (!stations.has(toKey)) {
              stations.add(toKey);
              sumLng += shot.to[0];
              sumLat += shot.to[1];
            }
          }

          if (stations.size > 0) {
            centroids.set(project.file_path, [sumLng / stations.size, sumLat / stations.size]);
          }
        } else if (project.gps_center) {
          // Fall back to gps_center if no geometry loaded
          centroids.set(project.file_path, project.gps_center);
        }
      }

      return centroids;
    },
  }), []);

  // Calculate raw bounds (no padding) for all systems
  // Note: These are the actual bounds of all systems, without any span limiting
  const calculateRawBounds = useCallback((): maplibregl.LngLatBounds | null => {
    if (gpsProjects.length === 0) {
      return null;
    }

    // Use individual project bounds if available, otherwise use center points
    let minLng = Infinity;
    let maxLng = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;

    for (const project of gpsProjects) {
      if (project.gps_bounds) {
        minLng = Math.min(minLng, project.gps_bounds.west);
        maxLng = Math.max(maxLng, project.gps_bounds.east);
        minLat = Math.min(minLat, project.gps_bounds.south);
        maxLat = Math.max(maxLat, project.gps_bounds.north);
      } else if (project.gps_center) {
        const [lng, lat] = project.gps_center;
        minLng = Math.min(minLng, lng);
        maxLng = Math.max(maxLng, lng);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);
      }
    }

    return new maplibregl.LngLatBounds([minLng, minLat], [maxLng, maxLat]);
  }, [gpsProjects]);

  // Calculate bounds with padding factor
  // MIN_SPAN_DEG ensures single-point or line cases get reasonable bounds (~1km)
  const MIN_SPAN_DEG = 0.01;
  const addPaddingToBounds = useCallback((bounds: maplibregl.LngLatBounds, paddingFactor: number): maplibregl.LngLatBounds => {
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    // Enforce minimum span to avoid degenerate bounds for single-point/line cases
    const lngSpan = Math.max(ne.lng - sw.lng, MIN_SPAN_DEG);
    const latSpan = Math.max(ne.lat - sw.lat, MIN_SPAN_DEG);

    // Add padding as percentage of span
    const lngPadding = lngSpan * paddingFactor;
    const latPadding = latSpan * paddingFactor;

    // For single-point case, center the bounds on the point
    const centerLng = (sw.lng + ne.lng) / 2;
    const centerLat = (sw.lat + ne.lat) / 2;
    const halfLngSpan = lngSpan / 2 + lngPadding;
    const halfLatSpan = latSpan / 2 + latPadding;

    return new maplibregl.LngLatBounds(
      [centerLng - halfLngSpan, Math.max(-85, centerLat - halfLatSpan)],
      [centerLng + halfLngSpan, Math.min(85, centerLat + halfLatSpan)]
    );
  }, []);

  // Calculate bounds to fit all systems (for Fit All button and initial view)
  const calculateBounds = useCallback(() => {
    const rawBounds = calculateRawBounds();
    if (!rawBounds) {
      // Default to world view if no GPS projects
      return new maplibregl.LngLatBounds([-180, -85], [180, 85]);
    }
    return rawBounds;
  }, [calculateRawBounds]);

  // Soft bounds (20% padding) - animate back if user pans beyond this
  const softBoundsRef = useRef<maplibregl.LngLatBounds | null>(null);

  // Calculate hard bounds (50% padding) for maxBounds constraint
  const calculateHardBounds = useCallback((): maplibregl.LngLatBounds | null => {
    const rawBounds = calculateRawBounds();
    if (!rawBounds) return null;
    return addPaddingToBounds(rawBounds, 0.5);
  }, [calculateRawBounds, addPaddingToBounds]);

  // Update soft and hard bounds when projects change
  // This ensures newly added/removed systems are reflected in pan constraints
  useEffect(() => {
    const rawBounds = calculateRawBounds();
    if (rawBounds) {
      softBoundsRef.current = addPaddingToBounds(rawBounds, 0.2);
    } else {
      softBoundsRef.current = null;
    }

    // Update map's minZoom if map is initialized
    // No maxBounds constraint - allow free panning
    if (map.current) {
      // Remove any existing maxBounds constraint
      map.current.setMaxBounds(undefined);
      // No minZoom limit - allow unlimited zoom out
      map.current.setMinZoom(0);
    }
  }, [calculateRawBounds, addPaddingToBounds, calculateHardBounds]);

  // Initialize map whenever GPS projects exist (and tear it down cleanly if
  // the last GPS project is restored to a pre-GPS copy or removed, so a later
  // 0 -> 1 transition mounts a fresh MapLibre instance instead of a blank canvas).
  useEffect(() => {
    if (!hasGpsProjects || !mapContainer.current || map.current) return;

    let disposed = false;
    const bounds = calculateBounds();
    const defaultCenter = bounds.getCenter();

    // Try to restore persisted map state
    const persistedState = loadPersistedMapState();
    // Use persisted state if available, otherwise use calculated bounds center
    const initialCenter: [number, number] = persistedState
      ? persistedState.center
      : [defaultCenter.lng, defaultCenter.lat];
    const initialZoom = persistedState?.zoom ?? 10;

    // Build map options - only include maxBounds if we have GPS projects.
    // The imagery is this map's base layer, but it is added by the effect
    // below rather than baked into the style: the provider can change (or its
    // list can still be loading) after the map exists.
    const mapOptions: maplibregl.MapOptions = {
      container: mapContainer.current,
      style: {
        version: 8,
        sources: {},
        layers: [],
      },
      center: initialCenter,
      zoom: initialZoom,
      minZoom: GLOBAL_VIEW_MIN_ZOOM, // Dynamic minZoom set after load based on system bounds
      maxZoom: GLOBAL_VIEW_MAX_ZOOM,
      attributionControl: false, // Hide provider badge
    };

    // No maxBounds - allow free panning and zooming
    const created = createMap(mapOptions);
    if (!created) {
      setWebgl2Unavailable(true);
      return;
    }
    setWebgl2Unavailable(false);
    map.current = created;

    // Disable rotation
    map.current.dragRotate.disable();
    map.current.touchPitch.disable();
    // Two-finger twist rotates by default; the global view is a top-down plan,
    // so a pinch must zoom only.
    map.current.touchZoomRotate.disableRotation();

    // Disable MapLibre's built-in keyboard handler to prevent conflicts with our shortcuts
    // Per memory: disable the map library's built-in keyboard handler to prevent double-zoom
    map.current.keyboard.disable();

    // Add navigation controls
    map.current.addControl(
      new maplibregl.NavigationControl({ showCompass: false }),
      'top-right'
    );

    // Add scale control
    map.current.addControl(
      new maplibregl.ScaleControl({ maxWidth: 100, unit: 'metric' }),
      'bottom-left'
    );

    map.current.on('load', () => {
      if (disposed || !map.current) return;
      // Fit to bounds after load only if no persisted state
      // (persisted state is already applied via initial center/zoom)
      if (gpsProjectsRef.current.length > 0 && !persistedState) {
        map.current.fitBounds(bounds, { padding: 50, maxZoom: 15 });
      }

      // Initialize survey layer now that map is loaded
      if (!surveyLayerRef.current && map.current) {
        // Disable default double-click zoom so our handler can open projects
        map.current.doubleClickZoom.disable();

        surveyLayerRef.current = new GlobalSurveyLayer(map.current, {
          onSystemClick: (filePath, _event, ctrlKey) => {
            if (ctrlKey) {
              // Ctrl+click: toggle selection (multi-select)
              // Don't call onProjectSelect to avoid resetting to single-select
              toggleSystemSelectionRef.current(filePath);
            } else {
              // Regular click: select single system in store and notify parent
              selectSystemRef.current(filePath);
              onProjectSelectRef.current(filePath);
            }
          },
          onSystemDoubleClick: (filePath) => {
            onProjectOpenRef.current(filePath);
          },
          onSystemHover: () => {
            // Hover handling could update metadata panel preview
          },
          onSystemContextMenu: (filePath, event) => {
            event.preventDefault();
            onContextMenuRef.current?.(filePath, event.clientX, event.clientY);
          },
        });

        // Apply any pending geometry that arrived before map was ready
        // Only apply if still in survey mode (user may have toggled to markers while map was loading)
        if (pendingGeometryRef.current && pendingGeometryRef.current.size > 0 && viewModeRef.current === 'survey') {
          const systems: SystemGeometry[] = [];
          for (const project of gpsProjectsRef.current) {
            const geometry = pendingGeometryRef.current.get(project.file_path);
            if (geometry) {
              systems.push({ metadata: project, geometry });
            }
          }
          if (systems.length > 0) {
            surveyLayerRef.current.update(systems);
          }
        }
        // Always clear pending ref after processing (whether applied or not)
        pendingGeometryRef.current = null;

        // Apply current search filter immediately after layer construction
        surveyLayerRef.current.setSearchFilter(searchTermRef.current || null);
      }

      // Trigger re-render so effects that depend on mapLoaded can run
      setMapLoaded(true);
    });

    // Click on map (not on marker/system) clears selection
    const handleMapClick = () => {
      // Clear selection - markers use stopPropagation so this only fires for empty space
      // Survey layer has its own click handling that also clears on empty space
      selectSystemRef.current(null);
      onProjectSelectRef.current('');
    };
    map.current.on('click', handleMapClick);

    // Rubber-band effect: when user releases pan outside soft bounds, animate back
    // This creates a natural "spring" feel without requiring internal MapLibre APIs
    let isRubberBanding = false;
    let rubberBandIdleHandler: (() => void) | null = null;

    const handleMoveEndRubberBand = (e: maplibregl.MapMovementEvent) => {
      if (!map.current || !softBoundsRef.current) return;

      // Skip if we're already in a rubber-band animation (prevents infinite loop)
      if (isRubberBanding) return;

      // Only apply rubber-band effect for user-initiated moves (not programmatic moves)
      // originalEvent is present when the move was user-initiated
      if (!e.originalEvent) return;

      const mapCenter = map.current.getCenter();
      const softBounds = softBoundsRef.current;

      // Check if center is outside soft bounds
      let targetLng = mapCenter.lng;
      let targetLat = mapCenter.lat;
      let needsCorrection = false;

      const sw = softBounds.getSouthWest();
      const ne = softBounds.getNorthEast();

      if (mapCenter.lng < sw.lng) {
        targetLng = sw.lng;
        needsCorrection = true;
      } else if (mapCenter.lng > ne.lng) {
        targetLng = ne.lng;
        needsCorrection = true;
      }

      if (mapCenter.lat < sw.lat) {
        targetLat = sw.lat;
        needsCorrection = true;
      } else if (mapCenter.lat > ne.lat) {
        targetLat = ne.lat;
        needsCorrection = true;
      }

      if (needsCorrection) {
        // Set flag to prevent re-triggering during animation
        isRubberBanding = true;

        // Animate back to soft bounds with gentle easing
        map.current.easeTo({
          center: [targetLng, targetLat],
          duration: 300,
          easing: (t) => 1 - Math.pow(1 - t, 3), // Ease out cubic
        });

        // Clear flag when animation completes using one-shot idle event
        // This is more reliable than setTimeout as it handles interrupted animations
        rubberBandIdleHandler = () => {
          isRubberBanding = false;
          rubberBandIdleHandler = null;
        };
        map.current.once('idle', rubberBandIdleHandler);
      }
    };

    map.current.on('moveend', handleMoveEndRubberBand);

    // Persist map position/zoom to local storage on every moveend
    // Exception: "Fit All" button sets suppressNextPersistRef to skip one persist
    // This ensures state persists across sessions while Fit All overrides temporarily per spec
    const handleMoveEndPersist = () => {
      if (!map.current) return;
      // Check and clear suppress flag (used by Fit All button)
      if (suppressNextPersistRef.current) {
        suppressNextPersistRef.current = false;
        return;
      }
      const center = map.current.getCenter();
      const zoom = map.current.getZoom();
      saveMapState([center.lng, center.lat], zoom);
    };
    map.current.on('moveend', handleMoveEndPersist);

    // A drag released over floating chrome (the navigation/scale controls, the
    // surrounding panels) would otherwise leave the map stuck "moving" - so the
    // moveend above, which is what persists the viewport, would never fire;
    // src/utils/mapDragRelease.ts has why MapLibre needs the help.
    const detachDragReleaseForwarder = attachDragReleaseForwarder(() => map.current);

    return () => {
      disposed = true;
      detachDragReleaseForwarder();
      // Clean up rubber-band handler and any pending idle listener
      if (rubberBandIdleHandler && map.current) {
        map.current.off('idle', rubberBandIdleHandler);
      }
      map.current?.off('moveend', handleMoveEndRubberBand);
      map.current?.off('moveend', handleMoveEndPersist);
      map.current?.off('click', handleMapClick);
      // Clean up survey layer
      surveyLayerRef.current?.destroy();
      surveyLayerRef.current = null;
      // Clean up error popup
      errorPopupRef.current?.remove();
      errorPopupRef.current = null;
      errorPopupFilePathRef.current = null;
      // Clean up marker tooltip
      markerTooltipRef.current?.remove();
      markerTooltipRef.current = null;
      // Clean up markers
      markersRef.current.forEach((marker) => marker.remove());
      markersRef.current.clear();
      map.current?.remove();
      map.current = null;
      setMapLoaded(false);
      setWebgl2Unavailable(false);
    };
  }, [hasGpsProjects]); // eslint-disable-line react-hooks/exhaustive-deps

  // The imagery base layer: added once the map has loaded, and replaced when
  // the selected provider (Settings > Map) changes.
  const imagery = useSatelliteImagery();
  useEffect(() => {
    if (!map.current || !mapLoaded) return;
    syncSatelliteLayer(map.current, imagery.tileConfig, { opacity: 1, atBottom: true });
  }, [imagery.tileConfig, mapLoaded]);

  // Reload stale satellite tiles after offline→online recovery
  const tileReloadGeneration = useNetworkStore((s) => s.tileReloadGeneration);
  useEffect(() => {
    if (!map.current || !mapLoaded || tileReloadGeneration === 0) return;
    const source = map.current.getSource(SATELLITE_SOURCE_ID);
    if (source && 'clearTiles' in source) {
      (source as any).clearTiles();
      map.current.triggerRepaint();
    }
  }, [tileReloadGeneration, mapLoaded]);

  // Store callbacks in refs to avoid stale closures in map event handlers
  const onProjectSelectRef = useRef(onProjectSelect);
  const onProjectOpenRef = useRef(onProjectOpen);
  const selectSystemRef = useRef(selectSystem);
  const toggleSystemSelectionRef = useRef(toggleSystemSelection);
  const onContextMenuRef = useRef(onContextMenu);
  useEffect(() => {
    onProjectSelectRef.current = onProjectSelect;
    onProjectOpenRef.current = onProjectOpen;
    selectSystemRef.current = selectSystem;
    toggleSystemSelectionRef.current = toggleSystemSelection;
    onContextMenuRef.current = onContextMenu;
  }, [onProjectSelect, onProjectOpen, selectSystem, toggleSystemSelection, onContextMenu]);

  // Update survey layer when geometry data changes (from props)
  useEffect(() => {
    if (geometryData.size === 0) {
      pendingGeometryRef.current = null;
      // Clear stale lines if the last cached system was invalidated/removed
      if (surveyLayerRef.current?.hasData()) {
        surveyLayerRef.current.update([]);
      }
      return;
    }

    // Build system geometry array
    const systems: SystemGeometry[] = [];
    for (const project of gpsProjects) {
      const geometry = geometryData.get(project.file_path);
      if (geometry) {
        systems.push({ metadata: project, geometry });
      }
    }

    if (surveyLayerRef.current) {
      // Layer ready - apply immediately
      surveyLayerRef.current.update(systems);
      pendingGeometryRef.current = null;
    } else {
      // Layer not ready yet - buffer for when it initializes
      pendingGeometryRef.current = geometryData;
    }
  }, [geometryData, gpsProjects]);

  // Update survey layer selection when selected systems change (from store)
  useEffect(() => {
    surveyLayerRef.current?.setSelectedSystems(selectedSystemIds);
  }, [selectedSystemIds, mapLoaded]);

  // Apply theme colors to survey layer when theme changes
  useEffect(() => {
    if (surveyLayerRef.current) {
      surveyLayerRef.current.applyThemeColors(getMapThemeColors());
    }
  }, [resolvedTheme, mapLoaded]);

  // Sync precision to survey layer
  useEffect(() => {
    if (surveyLayerRef.current) {
      surveyLayerRef.current.setPrecision(precision);
    }
  }, [precision, mapLoaded]);

  // Sync search filter to survey layer (searchTerm is owned by GlobalView, passed as prop)
  useEffect(() => {
    surveyLayerRef.current?.setSearchFilter(searchTerm || null);
  }, [searchTerm]);

  // Sync single-selection prop to store for compatibility
  useEffect(() => {
    // If selectedProjectId from props changes, update the store
    // This maintains backward compatibility with existing code
    // Handle both truthy and null/undefined cases
    selectSystem(selectedProjectId);
  }, [selectedProjectId, selectSystem]);

  // Handle view mode changes - cancel pending loads and update visibility
  const handleViewModeChange = useCallback((newMode: ViewMode) => {
    setViewMode(newMode);

    // Cancel any in-progress geometry loads when switching to markers mode
    // (preserves already-loaded geometry so it's available when switching back)
    if (newMode === 'markers') {
      cancelPendingLoads();
      // Clear pending geometry buffer to prevent stale data from being applied
      pendingGeometryRef.current = null;
    }

    // Update survey layer visibility
    surveyLayerRef.current?.setVisible(newMode === 'survey');
  }, [setViewMode, cancelPendingLoads]);

  // Sync view mode to survey layer when it becomes ready
  useEffect(() => {
    if (surveyLayerRef.current) {
      surveyLayerRef.current.setVisible(viewMode === 'survey');
    }
  }, [mapLoaded, viewMode]);

  // Lazy load geometry for visible systems when map loads or moveend
  // Only load when in survey mode
  useEffect(() => {
    if (!map.current || !mapLoaded) return;
    // Don't load geometry when in markers-only mode
    if (viewMode !== 'survey') return;

    const loadVisibleSystems = () => {
      if (!map.current) return;
      // Check ref for current mode (avoid stale closure)
      if (viewModeRef.current !== 'survey') return;

      const bounds = map.current.getBounds();
      const center = bounds.getCenter();

      // Find systems in view and sort by distance from center
      const visibleSystems = gpsProjects
        .filter((p) => {
          if (!p.gps_center) return false;
          const [lng, lat] = p.gps_center;
          return bounds.contains([lng, lat]);
        })
        .map((p) => {
          const [lng, lat] = p.gps_center!;
          const dist = Math.sqrt(
            Math.pow(lng - center.lng, 2) + Math.pow(lat - center.lat, 2)
          );
          return { project: p, dist };
        })
        .sort((a, b) => a.dist - b.dist)
        .map((item) => item.project.file_path);

      // Load systems sequentially in priority order (loadGeometryBatch handles this)
      // Don't await - let it run in background so map stays responsive
      loadGeometryBatch(visibleSystems);
    };

    // Load visible systems now
    loadVisibleSystems();

    // Load visible systems on map movement
    const handleMoveEnd = () => loadVisibleSystems();
    map.current.on('moveend', handleMoveEnd);

    return () => {
      map.current?.off('moveend', handleMoveEnd);
    };
  }, [mapLoaded, gpsProjects, loadGeometryBatch, viewMode, invalidationVersion]);

  // Dismiss an open error popup if that project recovered or left the GPS list
  useEffect(() => {
    const popupPath = errorPopupFilePathRef.current;
    if (!popupPath) return;
    const state = geometryStates.get(popupPath)?.state;
    const stillOnMap = gpsProjects.some((p) => p.file_path === popupPath);
    if (state !== 'error' || !stillOnMap) {
      errorPopupRef.current?.remove();
      errorPopupRef.current = null;
      errorPopupFilePathRef.current = null;
    }
  }, [geometryStates, gpsProjects]);

  // Show error popup for a failed geometry load
  const showErrorPopup = useCallback((filePath: string, name: string, error: string, lng: number, lat: number) => {
    if (!map.current) return;

    // Remove existing error popup if any
    if (errorPopupRef.current) {
      errorPopupRef.current.remove();
    }

    // Build popup content using DOM to prevent XSS (per memory: use textContent, not innerHTML)
    const container = document.createElement('div');
    container.style.cssText = `color: ${getThemeColor('--cc-text-primary')}; padding: 8px; max-width: 300px;`;

    const title = document.createElement('div');
    title.style.cssText = `font-weight: 600; margin-bottom: 4px; color: ${getThemeColor('--cc-error')};`;
    title.textContent = t('globalView.map.errorLoading', { name });
    container.appendChild(title);

    const errorDiv = document.createElement('div');
    errorDiv.style.cssText = `font-size: 0.85em; color: ${getThemeColor('--cc-gray-line')}; word-wrap: break-word;`;
    errorDiv.textContent = error;
    container.appendChild(errorDiv);

    const pathDiv = document.createElement('div');
    pathDiv.style.cssText = `font-size: 0.75em; color: ${getThemeColor('--cc-gray-text')}; margin-top: 8px; word-wrap: break-word;`;
    pathDiv.textContent = filePath;
    container.appendChild(pathDiv);

    const popup = new maplibregl.Popup({
      closeButton: true,
      closeOnClick: true,
      maxWidth: '320px',
      offset: 15,
    })
      .setLngLat([lng, lat])
      .setDOMContent(container)
      .addTo(map.current);
    popup.on('close', () => {
      if (errorPopupRef.current === popup) {
        errorPopupRef.current = null;
        errorPopupFilePathRef.current = null;
      }
    });
    errorPopupRef.current = popup;
    errorPopupFilePathRef.current = filePath;
  }, [t]);

  // Update markers when projects or selection changes
  useEffect(() => {
    if (!map.current || !mapLoaded) return;

    const strokeColor = getThemeColor('--cc-stroke-color');
    const strokeLight = getThemeColor('--cc-stroke-light');
    const shadow = getThemeColor('--cc-map-ctrl-shadow');
    const tooltipBg = getThemeColor('--cc-preview-bg');
    const tooltipText = getThemeColor('--cc-depth-text');

    // Remove old markers
    markersRef.current.forEach((marker) => marker.remove());
    markersRef.current.clear();

    // Create tooltip element if it doesn't exist (shared across all markers)
    if (!markerTooltipRef.current) {
      const tooltip = document.createElement('div');
      tooltip.className = 'globalview-marker-tooltip';
      map.current.getContainer().appendChild(tooltip);
      markerTooltipRef.current = tooltip;
    }
    // Always re-apply tooltip styles so theme changes are reflected
    markerTooltipRef.current.style.cssText = `
      position: absolute;
      pointer-events: none;
      background-color: ${tooltipBg};
      color: ${tooltipText};
      padding: 8px 12px;
      border-radius: 4px;
      font-size: 12px;
      line-height: 1.4;
      z-index: 1000;
      white-space: nowrap;
      box-shadow: 0 2px 8px ${shadow};
      display: none;
    `;

    // Add markers for each GPS project
    for (const project of gpsProjects) {
      if (!project.gps_center) continue;

      const [lng, lat] = project.gps_center;
      const loadingState = geometryStates.get(project.file_path)?.state ?? 'idle';
      const isSelected = selectedProjectId === project.file_path;

      // Use same color as survey mode (deterministic based on file path)
      // Error state overrides with red
      const systemColor = loadingState === 'error'
        ? getThemeColor('--cc-error')
        : generateSystemColor(project.file_path);

      // Create container element (fixed size, handles positioning)
      const el = document.createElement('div');
      el.className = 'globalview-system-marker';
      el.setAttribute('data-testid', `system-marker-${testIdPart(project.file_path)}`);
      el.style.cssText = `
        width: 24px;
        height: 24px;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
      `;

      // Create inner visual marker (can scale from center)
      const inner = document.createElement('div');
      inner.className = 'marker-inner';
      inner.style.cssText = `
        width: 20px;
        height: 20px;
        border-radius: 50%;
        background-color: ${systemColor};
        border: 2px solid ${isSelected ? strokeColor : strokeLight};
        box-shadow: ${isSelected ? `0 0 0 3px ${strokeLight}, ` : ''}0 2px 4px ${shadow};
        transition: transform 0.15s ease-out, border-color 0.2s, box-shadow 0.2s;
        display: flex;
        align-items: center;
        justify-content: center;
      `;
      el.appendChild(inner);

      // Add spinner for loading state
      if (loadingState === 'loading') {
        const spinner = document.createElement('div');
        spinner.className = 'marker-spinner';
        spinner.style.cssText = `
          width: 10px;
          height: 10px;
          border: 2px solid ${strokeLight};
          border-top-color: ${strokeColor};
          border-radius: 50%;
          animation: spin 0.8s linear infinite;
        `;
        inner.appendChild(spinner);
      }

      // Hover effect - scale inner element (grows uniformly from center)
      el.addEventListener('mouseenter', () => {
        inner.style.transform = 'scale(1.3)';

        // Don't show tooltip if context menu is open
        if (contextMenuOpenRef.current) return;

        // Build tooltip content (same format as survey view)
        if (markerTooltipRef.current) {
          const tooltip = markerTooltipRef.current;
          const projectName = el.dataset.projectName || t('globalView.tooltip.unknown');
          const totalLength = parseFloat(el.dataset.totalLength || '0');
          const stationCount = parseInt(el.dataset.stationCount || '0', 10);

          // Format length like survey view
          let lengthStr: string;
          if (totalLength >= 1000) {
            lengthStr = `${formatFixed(totalLength / 1000, undefined, precision.length)} ${t('common.units.kilometers')}`;
          } else {
            lengthStr = `${formatFixed(totalLength, undefined, precision.length)} ${t('common.units.meters')}`;
          }

          // Build tooltip content using DOM to prevent XSS (matches survey view format)
          tooltip.textContent = '';

          // Name row (bold)
          const nameDiv = document.createElement('div');
          nameDiv.style.cssText = 'font-weight: 600; margin-bottom: 4px;';
          nameDiv.textContent = projectName;
          tooltip.appendChild(nameDiv);

          // Length row
          const lengthDiv = document.createElement('div');
          lengthDiv.style.color = getThemeColor('--cc-gray-text');
          lengthDiv.textContent = t('globalView.tooltip.length', { length: lengthStr });
          tooltip.appendChild(lengthDiv);

          // Station count row
          const stationDiv = document.createElement('div');
          stationDiv.style.color = getThemeColor('--cc-gray-text');
          stationDiv.textContent = t('globalView.tooltip.stations', {
            count: stationCount,
            countFormatted: formatNumber(stationCount),
          });
          tooltip.appendChild(stationDiv);

          tooltip.style.transform = '';
          tooltip.style.display = 'block';
        }
      });

      // Follow mouse while hovering (position at bottom-right of cursor like survey view)
      el.addEventListener('mousemove', (e) => {
        // Don't update tooltip if context menu is open
        if (contextMenuOpenRef.current) return;

        if (markerTooltipRef.current && map.current) {
          const tooltip = markerTooltipRef.current;
          const container = map.current.getContainer();
          const rect = container.getBoundingClientRect();

          // Position 15px offset from cursor (bottom-right)
          const x = e.clientX - rect.left + 15;
          const y = e.clientY - rect.top + 15;

          // Measure tooltip and clamp to container bounds
          const tooltipRect = tooltip.getBoundingClientRect();
          const maxX = container.clientWidth - tooltipRect.width - 10;
          const maxY = container.clientHeight - tooltipRect.height - 10;

          tooltip.style.left = `${Math.max(0, Math.min(x, maxX))}px`;
          tooltip.style.top = `${Math.max(0, Math.min(y, maxY))}px`;
        }
      });

      el.addEventListener('mouseleave', () => {
        inner.style.transform = 'scale(1)';

        // Clear context menu flag (menu closes when mouse leaves)
        contextMenuOpenRef.current = false;

        // Hide tooltip
        if (markerTooltipRef.current) {
          markerTooltipRef.current.style.display = 'none';
        }
      });

      // Click handler - for error markers, show error popup instead of selecting
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (loadingState === 'error') {
          // Show error popup on click of red error marker
          const errorState = geometryStates.get(project.file_path);
          const errorMsg = errorState?.error ?? 'Unknown error';
          showErrorPopup(project.file_path, project.name, errorMsg, lng, lat);
        } else {
          onProjectSelect(project.file_path);
        }
      });

      // Double-click handler
      el.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        onProjectOpen(project.file_path);
      });

      // Context menu handler (right-click) - use ref to avoid stale closures
      el.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();

        // Hide tooltip while context menu is open
        contextMenuOpenRef.current = true;
        if (markerTooltipRef.current) {
          markerTooltipRef.current.style.display = 'none';
        }

        onContextMenuRef.current?.(project.file_path, e.clientX, e.clientY);
      });

      // Touch long-press → context menu
      let markerLongPressTimer: ReturnType<typeof setTimeout> | null = null;
      let markerTouchStart: { x: number; y: number } | null = null;
      el.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        const touch = e.touches[0]!;
        markerTouchStart = { x: touch.clientX, y: touch.clientY };
        markerLongPressTimer = setTimeout(() => {
          markerLongPressTimer = null;
          if (!markerTouchStart) return;
          contextMenuOpenRef.current = true;
          if (markerTooltipRef.current) {
            markerTooltipRef.current.style.display = 'none';
          }
          onContextMenuRef.current?.(project.file_path, markerTouchStart.x, markerTouchStart.y);
          markerTouchStart = null;
        }, 500);
      }, { passive: false });
      el.addEventListener('touchmove', (e) => {
        if (!markerTouchStart || !markerLongPressTimer) return;
        const touch = e.touches[0];
        if (!touch) return;
        const dx = touch.clientX - markerTouchStart.x;
        const dy = touch.clientY - markerTouchStart.y;
        if (dx * dx + dy * dy > 100) {
          clearTimeout(markerLongPressTimer);
          markerLongPressTimer = null;
          markerTouchStart = null;
        }
      }, { passive: false });
      el.addEventListener('touchend', () => {
        if (markerLongPressTimer) {
          clearTimeout(markerLongPressTimer);
          markerLongPressTimer = null;
        }
        markerTouchStart = null;
      });
      el.addEventListener('touchcancel', () => {
        if (markerLongPressTimer) {
          clearTimeout(markerLongPressTimer);
          markerLongPressTimer = null;
        }
        markerTouchStart = null;
      });

      // Set initial visibility based on current view mode (via ref, not dep)
      // In survey mode, hide markers for systems whose geometry has loaded successfully
      if (viewModeRef.current === 'survey' && loadingState === 'loaded') {
        el.style.display = 'none';
      }

      // Create and add marker
      const marker = new maplibregl.Marker({ element: el })
        .setLngLat([lng, lat])
        .addTo(map.current!);

      // Store project info for tooltip (avoids closure over stale data)
      el.dataset.projectName = project.name;
      el.dataset.totalLength = String(project.total_length ?? 0);
      el.dataset.stationCount = String(project.station_count ?? 0);
      el.dataset.loadingState = loadingState;

      markersRef.current.set(project.file_path, marker);
    }
  }, [gpsProjects, selectedProjectId, mapLoaded, onProjectSelect, onProjectOpen, geometryStates, resolvedTheme, t]);

  // Update marker styles when selection, loading states, or theme changes
  useEffect(() => {
    const strokeColor = getThemeColor('--cc-stroke-color');
    const strokeLight = getThemeColor('--cc-stroke-light');
    const errorColor = getThemeColor('--cc-error');
    const shadow = getThemeColor('--cc-map-ctrl-shadow');

    markersRef.current.forEach((marker, filePath) => {
      const el = marker.getElement();
      const inner = el.querySelector('.marker-inner') as HTMLElement | null;
      if (!inner) return;

      const isSelected = selectedProjectId === filePath;
      const loadingState = geometryStates.get(filePath)?.state ?? 'idle';

      // Use same color as survey mode, with error override
      const systemColor = loadingState === 'error'
        ? errorColor
        : generateSystemColor(filePath);

      inner.style.backgroundColor = systemColor;
      inner.style.borderColor = isSelected ? strokeColor : strokeLight;
      inner.style.boxShadow = isSelected
        ? `0 0 0 3px ${strokeLight}, 0 2px 4px ${shadow}`
        : `0 2px 4px ${shadow}`;

      const spinner = inner.querySelector('.marker-spinner') as HTMLElement | null;
      if (spinner) {
        spinner.style.borderColor = strokeLight;
        spinner.style.borderTopColor = strokeColor;
      }
    });
  }, [selectedProjectId, geometryStates, resolvedTheme]);

  // Sync marker visibility when view mode or geometry states change
  // In survey mode, hide markers for systems whose geometry has loaded successfully.
  // In markers mode, all markers are visible.
  // This effect only toggles display; colors and spinners are handled by creation/styles effects.
  useEffect(() => {
    if (!mapLoaded) return;

    markersRef.current.forEach((marker, filePath) => {
      const el = marker.getElement();
      const loadingState = geometryStates.get(filePath)?.state ?? 'idle';

      if (viewMode === 'survey' && loadingState === 'loaded') {
        el.style.display = 'none';
      } else {
        el.style.display = 'flex';
      }
    });
  }, [viewMode, geometryStates, mapLoaded]);

  // Fit to bounds button handler
  // Per spec: "Fit All button works regardless of persisted state" - it overrides temporarily
  // so we suppress the next persist to avoid saving this programmatic camera change
  const fitToBounds = useCallback(() => {
    if (!map.current || gpsProjects.length === 0) return;
    // Suppress next persist so Fit All doesn't overwrite user's persisted position
    suppressNextPersistRef.current = true;
    const bounds = calculateBounds();
    map.current.fitBounds(bounds, { padding: 50, maxZoom: 15 });
  }, [calculateBounds, gpsProjects.length]);

  // Handle zoom to specific system when zoomToSystem prop changes
  useEffect(() => {
    if (!map.current || !mapLoaded || !zoomToSystem) return;

    // Find the project to zoom to
    const project = gpsProjects.find(p => p.file_path === zoomToSystem);
    if (!project) {
      // Project not found, still clear the zoom request
      onZoomHandled?.();
      return;
    }

    // Get bounds from project if available, otherwise use center point
    if (project.gps_bounds) {
      const bounds = new maplibregl.LngLatBounds(
        [project.gps_bounds.west, project.gps_bounds.south],
        [project.gps_bounds.east, project.gps_bounds.north]
      );
      map.current.fitBounds(bounds, { padding: 100, maxZoom: 16 });
    } else if (project.gps_center) {
      // Zoom to center point with a reasonable zoom level
      map.current.flyTo({
        center: project.gps_center,
        zoom: 15,
        duration: 500,
      });
    }

    // Signal that zoom was handled so parent can clear the request
    onZoomHandled?.();
  }, [zoomToSystem, mapLoaded, gpsProjects, onZoomHandled]);

  if (gpsProjects.length === 0) {
    return (
      <div
        data-testid="globalview-map"
        className="h-full flex items-center justify-center bg-panel text-text-secondary"
      >
        <div className="text-center">
          <div className="text-4xl mb-4">&#127758;</div>
          <p>{t('globalView.map.empty.title')}</p>
          <p className="text-sm mt-2">
            {t('globalView.map.empty.subtitle')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="globalview-map" className="h-full relative">
      <div ref={mapContainer} className="w-full h-full" />
      {webgl2Unavailable && <MapUnavailable testId="globalview-webgl2-unavailable" />}

      {/* Fit to bounds button */}
      <button
        onClick={fitToBounds}
        data-testid="globalview-map-fit-all"
        className="absolute top-2 left-2 bg-panel border border-border rounded px-2 py-1 text-sm hover:bg-background"
        title={t('globalView.map.fitAllTitle')}
      >
        {t('globalView.map.fitAll')}
      </button>

      {/* Offline / blocked-imagery indicator - mirrors SingleSystemView placement */}
      <OfflineIndicator className="absolute top-2 right-14 z-10" />

      {/* View mode toggle - positioned below navigation controls */}
      <div className="absolute top-24 right-2">
        <ViewModeToggle
          mode={viewMode}
          onModeChange={handleViewModeChange}
        />
      </div>

      {/* Imagery source names. Unconditional here: unlike the survey map, the
          satellite layer IS this map's base layer, so the attribution is owed
          for as long as the view exists. Bottom-flush on the right, with the
          project count lifted above it - providers require their credit not
          be obstructed, and the count chip previously owned this corner. */}
      <MapAttribution
        visible
        provider={imagery.providerId}
        unavailable={imagery.available ? null : imagery.problem}
        className="absolute bottom-0 right-0 z-10"
      />

      {/* Project count indicator */}
      <div className="absolute bottom-8 right-2 bg-panel-90 border border-border rounded px-2 py-1 text-xs">
        {t('globalView.map.systemCount', {
          count: gpsProjects.length,
          countFormatted: formatNumber(gpsProjects.length),
        })}
      </div>
    </div>
  );
});

export default GlobalViewMap;

/**
 * Gas-dim opacity clamp on the interact/hover overlay (Codex review on #397).
 *
 * `shotOverlayFeature` draws the hovered/selected copy of a shot through
 * MapLibre rather than the custom shader; #395's plan-idle/gas-dim tint set its
 * opacity to a flat `GAS_DIM_ALPHA` (0.45), which BRIGHTENS a reference leg
 * (base 0.28) instead of dimming it. The fix clamps via
 * `Math.min(GAS_DIM_ALPHA, SHOT_ALPHA_BY_KIND[kind])`, mirroring the shader's
 * `min()` clamp in shaders.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  shotOverlayFeature,
  stationOverlayFeature,
  type InteractOverlayDeps,
} from '../interactOverlayFeatures';
import { commentColorForKey } from '../displayColor';
import { SurveyGeometryIndex } from '../geometryIndex';
import type { Projector } from '../dragPreviewSource';
import { emptySurveyData, surveyDataFromLegacy } from '../../../../types/survey-data';
import { getMapThemeColors } from '../../../../utils/themeColors';
import { GAS_DIM_ALPHA, SHOT_ALPHA_REFERENCE, SHOT_ALPHA_NORMAL } from '../customRender/shaders';
import type { Line } from '../../../../types/ipc/Line';
import type { Station } from '../../../../types/ipc/Station';

const stubProjector: Projector = {
  project: (lngLat) => ({ x: lngLat[0], y: lngLat[1] }),
  unproject: (point) => ({ lng: point[0], lat: point[1] }),
};

function shot(id: number, kind: 'Normal' | 'Reference') {
  return {
    id,
    azimuth_in: 0,
    azimuth_out: 0,
    length: 10,
    depth_in: 0,
    depth_out: 0,
    pitch_in: null,
    pitch_out: null,
    left: null,
    right: null,
    up: null,
    down: null,
    comment: null,
    kind,
    marker_index: null,
    temperature: null,
  };
}

function fixture() {
  const lines: Line[] = [
    {
      id: 1, name: 'A', color: '#ff0000',
      direction: 'in', quality: 1, next_shot_id: 10, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [shot(101, 'Normal'), shot(102, 'Reference')],
    },
  ];
  const st = (station_index: number, x: number, y: number): Station => ({
    station_ref: { line_id: 1, station_index },
    coordinates: { x, y, z: 0 },
    is_zero_datum: false,
    gps_coordinates: null,
    merged_with: [], id: 0, name: '',
    closures_with: [],
  });
  const stations: Station[] = [st(0, 0, 0), st(1, 10, 0), st(2, 20, 0)];
  return surveyDataFromLegacy(lines, stations);
}

function baseDeps(data: ReturnType<typeof fixture>, idleActive: boolean): InteractOverlayDeps {
  return {
    geoIndex: new SurveyGeometryIndex(data, null),
    cachedSurveyData: data,
    visibleKinds: { jump: true, reference: true },
    parseFeatureId: () => null,
    measuredPathIds: null,
    measuredPathStationIds: null,
    measureTintColor: '#ffffff',
    isLineAnchored: () => false,
    isPlanIdleActive: idleActive,
    displayColorContext: {
      showDepthGradient: false,
      depthRange: { min: 0, max: 1 },
      themeColors: getMapThemeColors(),
      showIssueSeverity: false,
    },
    themeColors: getMapThemeColors(),
    distanceMode: false,
    distanceState: null,
    gasReachMode: false,
    gasReachState: null,
    dragOverlayOffset: null,
    dragMovingShots: new Map(),
    dragMovingStationKeys: new Set(),
    dragProjector: () => stubProjector,
  };
}

describe('shotOverlayFeature gas-dim opacity clamp (#395 review)', () => {
  it('a reference leg beyond gas range keeps its fainter base alpha, never brightens', () => {
    const data = fixture();
    const feature = shotOverlayFeature(baseDeps(data, true), '1:102', 2);
    expect(feature?.properties?.opacity).toBe(SHOT_ALPHA_REFERENCE);
    expect(feature?.properties?.opacity).toBeLessThan(GAS_DIM_ALPHA);
  });

  it('a normal shot still dims to GAS_DIM_ALPHA when idle-active', () => {
    const data = fixture();
    const feature = shotOverlayFeature(baseDeps(data, true), '1:101', 2);
    expect(feature?.properties?.opacity).toBe(GAS_DIM_ALPHA);
    expect(GAS_DIM_ALPHA).toBeLessThan(SHOT_ALPHA_NORMAL);
  });

  it('idle-inactive keeps the plain per-kind base', () => {
    const data = fixture();
    const feature = shotOverlayFeature(baseDeps(data, false), '1:102', 2);
    expect(feature?.properties?.opacity).toBe(SHOT_ALPHA_REFERENCE);
  });
});

describe('interact overlay move_comment tint parity', () => {
  it('keeps the canonical comment tint colour when hovering or selecting a commented junction slot or shot', () => {
    const data = emptySurveyData();
    data.lines = [
      { id: 1, name: 'Main', color: '#4ecdc4', direction: 'in' as never, quality: 0, next_shot_id: 2, shotOffset: 0, shotCount: 2 },
      { id: 2, name: 'Side', color: '#f59e0b', direction: 'in' as never, quality: 0, next_shot_id: 1, shotOffset: 2, shotCount: 1 },
    ];
    data.shotCount = 3;
    data.shotIds = new Uint32Array([101, 102, 201]);
    data.shotLineIds = new Uint32Array([1, 1, 2]);
    data.shotFlags = new Uint8Array([0, 0, 0]);
    data.stationCount = 5;
    data.stationLineIds = new Uint32Array([1, 1, 1, 2, 2]);
    data.stationIndices = new Uint32Array([0, 1, 2, 0, 1]);
    // Main:1 (g=1) and Side:0 (g=3) share Station ID 101 -> junction represented by Main:1.
    data.stationIds = new Uint32Array([100, 101, 102, 101, 104]);
    data.stationCoords = new Float64Array([0, 0, 0, 10, 0, 0, 20, 0, 0, 10, 0, 0, 10, 10, 0]);
    data.stationFlags = new Uint8Array(5);
    data.stationComments = new Map([
      [1, 'Tie-off note'],
      [3, 'Tie-off note'],
    ]);
    data.shotComments = new Map([[0, 'Shot note']]);

    const deps = baseDeps(data, false);
    deps.displayColorContext.commentTint = true;

    const mainDot = stationOverlayFeature(deps, '1:1', 'selected', 6);
    const sideDot = stationOverlayFeature(deps, '2:0', 'hover', 6);
    const expectedJunction = commentColorForKey('1:st1');
    expect(mainDot?.properties?.color).toBe(expectedJunction);
    expect(sideDot?.properties?.color).toBe(expectedJunction);

    const shot = shotOverlayFeature(deps, '1:101', 3);
    expect(shot?.properties?.color).toBe(commentColorForKey('1:s101'));

    // Distance / gas overlay still owns colour outright over commentTint.
    deps.distanceMode = true;
    const underOverlay = stationOverlayFeature(deps, '1:1', 'selected', 6);
    expect(underOverlay?.properties?.color).toBe('#4ecdc4');
  });
});

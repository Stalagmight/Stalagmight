/**
 * Hit-test equivalence tests (#mem).
 *
 * The merged-feature sources can no longer resolve per-item hits from feature
 * properties, so `SurveyGeometryIndex` re-derives them from the SoA
 * `SurveyData`. These tests prove the new resolver picks the SAME station /
 * shot as the old per-feature path (`resolveNearestStation` /
 * `resolveNearestShot` over per-feature build output) for a grid of probe
 * points, with the same tolerances.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Map as MaplibreMap, MapMouseEvent, MapGeoJSONFeature } from 'maplibre-gl';
import { distanceToLineSegment } from '../hitTest';
import { SurveyGeometryIndex } from '../geometryIndex';
import { padProbeBox } from '../hitProbe';
import { surveyDataFromLegacy } from '../../../../types/survey-data';
import { metersToMapCoords } from '../../../../utils/coordinates';
import type { Line } from '../../../../types/ipc/Line';
import type { Station } from '../../../../types/ipc/Station';

function resolveNearestStation(
  map: MaplibreMap,
  e: MapMouseEvent,
  features: MapGeoJSONFeature[],
  maxDistance?: number
): MapGeoJSONFeature | null {
  if (features.length === 0) return null;
  if (features.length === 1) return features[0]!;

  let nearest: MapGeoJSONFeature = features[0]!;
  let nearestDist = Infinity;

  for (const feature of features) {
    const geom = feature.geometry;
    if (geom.type === 'Point') {
      const coords = geom.coordinates as [number, number];
      const screenPos = map.project(coords);
      const dist = Math.sqrt(
        (screenPos.x - e.point.x) ** 2 + (screenPos.y - e.point.y) ** 2
      );
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = feature;
      }
    }
  }

  if (maxDistance !== undefined && nearestDist > maxDistance) {
    return null;
  }

  return nearest;
}

function resolveNearestShot(
  map: MaplibreMap,
  e: MapMouseEvent,
  features: MapGeoJSONFeature[],
  maxDistance?: number
): MapGeoJSONFeature | null {
  if (features.length === 0) return null;
  if (features.length === 1) return features[0]!;

  let nearest: MapGeoJSONFeature = features[0]!;
  let nearestDist = Infinity;

  for (const feature of features) {
    const geom = feature.geometry;
    if (geom.type === 'LineString' && geom.coordinates.length >= 2) {
      for (let i = 0; i < geom.coordinates.length - 1; i++) {
        const coord1 = geom.coordinates[i] as [number, number] | undefined;
        const coord2 = geom.coordinates[i + 1] as [number, number] | undefined;
        if (!coord1 || !coord2) continue;

        const p1 = map.project(coord1);
        const p2 = map.project(coord2);

        const dist = distanceToLineSegment(
          e.point.x,
          e.point.y,
          p1.x,
          p1.y,
          p2.x,
          p2.y
        );

        if (dist < nearestDist) {
          nearestDist = dist;
          nearest = feature;
        }
      }
    }
  }

  if (maxDistance !== undefined && nearestDist > maxDistance) {
    return null;
  }

  return nearest;
}

/** #27: both virtual kinds drawn (the default) / neither drawn. */
const ALL_KINDS = { jump: true, reference: true } as const;
const NO_VIRTUAL = { jump: false, reference: false } as const;

/** Deterministic screen projection for tests: 1 degree = 100000 px, y down. */
const SCALE = 100000;
const project = (lngLat: [number, number]) => ({
  x: lngLat[0] * SCALE,
  y: -lngLat[1] * SCALE,
});
const fakeMap = { project: (c: [number, number]) => project(c) } as unknown as MaplibreMap;
const eventAt = (x: number, y: number) => ({ point: { x, y } }) as MapMouseEvent;

function fixture(): { lines: Line[]; stations: Station[] } {
  const shot = (id: number, isVirtual = false) => ({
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
    kind: isVirtual ? ('Reference' as const) : ('Normal' as const),
    marker_index: null,
    temperature: null,
  });
  // Two lines crossing near the origin plus a reference spur, so probe
  // points have competing candidates from different lines.
  const lines: Line[] = [
    {
      id: 1, name: 'A', color: '#ff0000',
      direction: 'in', quality: 1, next_shot_id: 10, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [shot(101), shot(102), shot(103, true)],
    },
    {
      id: 2, name: 'B', color: '#00ff00',
      direction: 'in', quality: 1, next_shot_id: 10, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [shot(201), shot(202)],
    },
  ];
  const st = (line_id: number, station_index: number, x: number, y: number): Station => ({
    station_ref: { line_id, station_index },
    coordinates: { x, y, z: 0 },
    is_zero_datum: false,
    gps_coordinates: null,
    merged_with: [], id: 0, name: '',
    closures_with: [],
  });
  const stations: Station[] = [
    st(1, 0, 0, 0),
    st(1, 1, 30, 0),
    st(1, 2, 30, 25),
    st(1, 3, 60, 25), // reference-shot endpoint
    st(2, 0, 5, 20),
    st(2, 1, 25, -10),
    st(2, 2, 55, -10),
  ];
  return { lines, stations };
}

/**
 * Build the per-feature station Points + shot LineStrings the equivalence oracle
 * compares against, directly from the SoA. This mirrors the (deleted) stock
 * non-merged feature builder for exactly the fields these tests read: geometry
 * (via the same `metersToMapCoords` transform `SurveyGeometryIndex` uses) plus
 * `lineId` / `stationIndex` / `shotId`, in the same emit order (stations in
 * global-index order; shots in line -> shot-offset order; reference shots
 * included). It is an INDEPENDENT oracle - it does not call the index under test.
 */
function buildRefFeatures(data: ReturnType<typeof surveyDataFromLegacy>): {
  stationFeatures: GeoJSON.Feature[];
  shotFeatures: GeoJSON.Feature[];
} {
  // (lineId, stationIndex) -> global station index.
  const stationLookup = new Map<number, Map<number, number>>();
  for (let g = 0; g < data.stationCount; g++) {
    const sid = data.stationLineIds[g]!;
    const stIdx = data.stationIndices[g]!;
    let inner = stationLookup.get(sid);
    if (!inner) {
      inner = new Map();
      stationLookup.set(sid, inner);
    }
    inner.set(stIdx, g);
  }
  const stationFeatures: GeoJSON.Feature[] = [];
  for (let g = 0; g < data.stationCount; g++) {
    const base = g * 3;
    stationFeatures.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: metersToMapCoords(data.stationCoords[base]!, data.stationCoords[base + 1]!, null),
      },
      properties: { lineId: data.stationLineIds[g], stationIndex: data.stationIndices[g] },
    });
  }
  const shotFeatures: GeoJSON.Feature[] = [];
  for (const line of data.lines) {
    const inner = stationLookup.get(line.id);
    if (!inner) continue;
    for (let i = 0; i < line.shotCount; i++) {
      const fromGlobal = inner.get(i);
      const toGlobal = inner.get(i + 1);
      if (fromGlobal === undefined || toGlobal === undefined) continue;
      const shotId = data.shotIds[line.shotOffset + i]!;
      const f = fromGlobal * 3;
      const t = toGlobal * 3;
      shotFeatures.push({
        type: 'Feature',
        geometry: {
          type: 'LineString',
          coordinates: [
            metersToMapCoords(data.stationCoords[f]!, data.stationCoords[f + 1]!, null),
            metersToMapCoords(data.stationCoords[t]!, data.stationCoords[t + 1]!, null),
          ],
        },
        properties: { lineId: line.id, shotId },
      });
    }
  }
  return { stationFeatures, shotFeatures };
}

function buildPerFeature() {
  const { lines, stations } = fixture();
  const data = surveyDataFromLegacy(lines, stations);
  return { data, sets: buildRefFeatures(data) };
}

/** Wrap a built GeoJSON feature as the minimal MapGeoJSONFeature shape the
 *  old resolvers consumed. */
function asRendered(f: GeoJSON.Feature): MapGeoJSONFeature {
  return { geometry: f.geometry, properties: f.properties } as unknown as MapGeoJSONFeature;
}

/** Probe grid covering the fixture extent (in px). */
function probeGrid(): Array<{ x: number; y: number }> {
  const points: Array<{ x: number; y: number }> = [];
  // Fixture spans roughly x 0..60 m, y -10..25 m; meters/deg = 111320 so px
  // ~ m * (SCALE / 111320) ~ m * 0.898. Probe a dense grid over that region.
  for (let mx = -5; mx <= 65; mx += 2.5) {
    for (let my = -15; my <= 30; my += 2.5) {
      points.push({ x: (mx / 111320) * SCALE, y: -(my / 111320) * SCALE });
    }
  }
  return points;
}

describe('SurveyGeometryIndex equivalence with per-feature resolvers', () => {
  const { data, sets } = buildPerFeature();
  const index = new SurveyGeometryIndex(data, null);
  const allLineIds = [1, 2];
  const stationHitArea = 10;
  const shotHitArea = 8;

  const stationFeatures = sets.stationFeatures.map(asRendered);
  const shotFeatures = sets.shotFeatures.map(asRendered);

  it('nearest station matches the old resolver across the probe grid', () => {
    let hits = 0;
    for (const p of probeGrid()) {
      // Old path: candidates = features whose rendered circle contains the
      // cursor (radius = hit area), i.e. distance <= stationHitArea.
      const oldCandidates = stationFeatures.filter((f) => {
        const c = (f.geometry as GeoJSON.Point).coordinates as [number, number];
        const s = project(c);
        return Math.hypot(s.x - p.x, s.y - p.y) <= stationHitArea;
      });
      const oldPick = resolveNearestStation(fakeMap, eventAt(p.x, p.y), oldCandidates, stationHitArea);
      const newPick = index.nearestStation(
        (c) => project(c), p.x, p.y, allLineIds, stationHitArea, { visibleKinds: { jump: true, reference: true } },
      );
      if (oldPick) {
        hits++;
        expect(newPick).not.toBeNull();
        expect(newPick!.ref.line_id).toBe(oldPick.properties!.lineId);
        expect(newPick!.ref.station_index).toBe(oldPick.properties!.stationIndex);
      } else {
        expect(newPick).toBeNull();
      }
    }
    expect(hits).toBeGreaterThan(0); // the grid actually exercised hits
  });

  it('nearest shot matches the old resolver across the probe grid', () => {
    let hits = 0;
    for (const p of probeGrid()) {
      // Old path: candidates = features within half the rendered line width
      // of the cursor (MapLibre's line hit test), then nearest-of-candidates.
      const oldCandidates = shotFeatures.filter((f) => {
        const coords = (f.geometry as GeoJSON.LineString).coordinates as [number, number][];
        const a = project(coords[0]!);
        const b = project(coords[1]!);
        const t = Math.max(0, Math.min(1,
          ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) /
          (((b.x - a.x) ** 2 + (b.y - a.y) ** 2) || 1)));
        const qx = a.x + t * (b.x - a.x);
        const qy = a.y + t * (b.y - a.y);
        return Math.hypot(p.x - qx, p.y - qy) <= shotHitArea / 2;
      });
      const oldPick = resolveNearestShot(fakeMap, eventAt(p.x, p.y), oldCandidates, shotHitArea);
      const newPick = index.nearestShot(
        (c) => project(c), p.x, p.y, allLineIds, shotHitArea, { visibleKinds: { jump: true, reference: true } },
      );
      if (oldPick) {
        hits++;
        expect(newPick).not.toBeNull();
        expect(newPick!.lineId).toBe(oldPick.properties!.lineId);
        expect(newPick!.shotId).toBe(oldPick.properties!.shotId);
      } else if (newPick) {
        // The rendered gate (half line width) is narrower than the resolver
        // ceiling (full hit area): the resolver may hit where the old query
        // returned nothing only OUTSIDE the rendered gate.
        expect(newPick.distance).toBeGreaterThan(shotHitArea / 2);
      }
    }
    expect(hits).toBeGreaterThan(0);
  });

  it('reference filtering hides reference shots and all-reference stations', () => {
    // Probe directly on the reference shot (line 1, shot 103: (30,25)-(60,25)).
    const px = (45 / 111320) * SCALE;
    const py = -(25 / 111320) * SCALE;
    const withRef = index.nearestShot((c) => project(c), px, py, allLineIds, 8, { visibleKinds: { jump: true, reference: true } });
    expect(withRef?.shotId).toBe(103);
    const withoutRef = index.nearestShot((c) => project(c), px, py, allLineIds, 8, { visibleKinds: { jump: false, reference: false } });
    expect(withoutRef?.shotId).not.toBe(103);
    // Station (1,3) only touches the reference shot -> hidden when refs are.
    const stPx = (60 / 111320) * SCALE;
    const stPy = -(25 / 111320) * SCALE;
    const stWith = index.nearestStation((c) => project(c), stPx, stPy, allLineIds, 10, { visibleKinds: { jump: true, reference: true } });
    expect(stWith?.ref).toEqual({ line_id: 1, station_index: 3 });
    const stWithout = index.nearestStation((c) => project(c), stPx, stPy, allLineIds, 10, { visibleKinds: { jump: false, reference: false } });
    expect(stWithout?.ref).not.toEqual({ line_id: 1, station_index: 3 });
  });

  it('a reference-only station goes non-interactive when only References are hidden (#27)', () => {
    // The regression: station (1,3) touches nothing but the reference shot, but
    // the gate asked "is ANY virtual kind visible anywhere?" rather than "is any
    // kind touching THIS station visible?". With Jumps on and References off the
    // answer was yes, so an orphan marker stayed hit-testable over geometry the
    // line shader had already collapsed.
    const stPx = (60 / 111320) * SCALE;
    const stPy = -(25 / 111320) * SCALE;
    const at = (visibleKinds: { jump: boolean; reference: boolean }) =>
      index.nearestStation((c) => project(c), stPx, stPy, allLineIds, 10, { visibleKinds });

    expect(at({ jump: true, reference: true })?.ref).toEqual({ line_id: 1, station_index: 3 });
    // Jumps still on - irrelevant to a station no jump touches.
    expect(at({ jump: true, reference: false })?.ref).not.toEqual({
      line_id: 1,
      station_index: 3,
    });
    // And hiding jumps alone must NOT hide it: its own leg is still drawn.
    expect(at({ jump: false, reference: true })?.ref).toEqual({
      line_id: 1,
      station_index: 3,
    });
  });

  it('t parameter matches projectParamOnSegment on the true endpoints', () => {
    // Probe near the midpoint of shot 101 ((0,0)-(30,0)).
    const px = (12 / 111320) * SCALE;
    const py = -(1 / 111320) * SCALE;
    const hit = index.nearestShot((c) => project(c), px, py, [1], 8, { visibleKinds: { jump: true, reference: true } })!;
    expect(hit.shotId).toBe(101);
    expect(hit.t).toBeCloseTo(12 / 30, 3);
    expect(hit.from[0]).toBeCloseTo(0, 9);
    expect(hit.to[0]).toBeCloseTo(30 / 111320, 9);
  });

  it('shotGeometry / stationCoords resolve overlay geometry', () => {
    const g = index.shotGeometry(1, 102)!;
    expect(g.from[0]).toBeCloseTo(30 / 111320, 9);
    expect(g.to[1]).toBeCloseTo(25 / 111320, 9);
    expect(g.isReference).toBe(false);
    const ref = index.stationCoords({ line_id: 2, station_index: 2 })!;
    expect(ref[0]).toBeCloseTo(55 / 111320, 9);
    expect(index.stationCoords({ line_id: 9, station_index: 0 })).toBeNull();
    expect(index.isZeroDatum({ line_id: 1, station_index: 0 })).toBe(false);
  });
});

/**
 * Per-line geometry, used by the drag-preview capture. It must agree with the
 * per-item accessors and expose each shot's TRUE line position (`index`), since
 * the capture maps shot i to stations i / i+1. Reading this from the SoA replaces
 * filtering the lazy `Station[]` proxy per line, which was quadratic and froze
 * segment drags on a 14k-line project.
 */
describe('SurveyGeometryIndex.sectionGeometry', () => {
  const { data } = buildPerFeature();
  const index = new SurveyGeometryIndex(data, null);

  it('returns a line\'s stations in station_index order with matching coords', () => {
    const { stations } = index.lineGeometry(1);
    expect(stations.map((s) => s.stationIndex)).toEqual([0, 1, 2, 3]);
    for (const s of stations) {
      expect(s.lngLat).toEqual(
        index.stationCoords({ line_id: 1, station_index: s.stationIndex })!,
      );
    }
  });

  it('returns shots with their line position and endpoints matching shotGeometry', () => {
    const { shots } = index.lineGeometry(1);
    expect(shots.map((s) => s.index)).toEqual([0, 1, 2]);
    for (const sh of shots) {
      const geo = index.shotGeometry(1, sh.shotId)!;
      expect(sh.from).toEqual(geo.from);
      expect(sh.to).toEqual(geo.to);
      expect(sh.globalIdx).toBe(geo.globalIdx);
      expect(sh.isReference).toBe(geo.isReference);
    }
    // Shot `index` joins station index -> index+1, which the drag capture relies on.
    for (const sh of shots) {
      expect(sh.from).toEqual(index.stationCoords({ line_id: 1, station_index: sh.index })!);
      expect(sh.to).toEqual(index.stationCoords({ line_id: 1, station_index: sh.index + 1 })!);
    }
  });

  it('includes reference shots (the drag capture moves them too)', () => {
    // Fixture shot 103 in line 1 is a reference shot.
    const { shots } = index.lineGeometry(1);
    const ref = shots.find((s) => s.shotId === 103);
    expect(ref?.isReference).toBe(true);
  });

  it('returns empty for an unknown line', () => {
    expect(index.lineGeometry(999)).toEqual({ stations: [], shots: [] });
  });
});

/**
 * Bulk geometry enumeration. With the custom renderer there are no stock
 * `survey-stations` / `survey-shots` layers, so E2E tests project these coords
 * instead of calling `queryRenderedFeatures`. Must agree with the per-item
 * accessors (`stationCoords` / `shotGeometry`) and honor reference visibility.
 */
describe('SurveyGeometryIndex.enumerateGeometry', () => {
  const { data } = buildPerFeature();
  const index = new SurveyGeometryIndex(data, null);

  it('enumerates every station and shot with identities matching the per-item accessors', () => {
    const { stations, shots } = index.enumerateGeometry(ALL_KINDS);
    // Fixture: line 1 has 3 shots (4 stations), line 2 has 2 shots (3 stations).
    expect(stations).toHaveLength(7);
    expect(shots).toHaveLength(5);
    for (const s of stations) {
      const viaAccessor = index.stationCoords({
        line_id: s.lineId,
        station_index: s.stationIndex,
      })!;
      expect(s.lngLat).toEqual(viaAccessor);
    }
    for (const sh of shots) {
      const geo = index.shotGeometry(sh.lineId, sh.shotId)!;
      expect(sh.from).toEqual(geo.from);
      expect(sh.to).toEqual(geo.to);
    }
  });

  it('omits reference shots and all-reference stations when reference is hidden', () => {
    const all = index.enumerateGeometry(ALL_KINDS);
    const visible = index.enumerateGeometry(NO_VIRTUAL);
    // Fixture shot 103 is a reference shot; it drops out, as does the station
    // that only that shot touches.
    expect(visible.shots.length).toBeLessThan(all.shots.length);
    expect(visible.shots.some((s) => s.shotId === 103)).toBe(false);
    expect(all.shots.some((s) => s.shotId === 103)).toBe(true);
    expect(visible.stations.length).toBeLessThan(all.stations.length);
  });
});

/**
 * Ruler path shot resolver. Shot ids are globally encoded (`lineId *
 * FEATURE_ID_STRIDE + local`), so a shot must be found by its id on its line,
 * never by splitting the id. This fixture uses the production id scheme.
 */
describe('SurveyGeometryIndex.pathShotEnds (global shot ids)', () => {
  const mkShot = (id: number, isVirtual = false): Line['shots'][number] => ({
    id, azimuth_in: 0, azimuth_out: 0, length: 10, depth_in: 0, depth_out: 0,
    pitch_in: null, pitch_out: null, left: null, right: null, up: null, down: null,
    comment: null, kind: isVirtual ? ('Reference' as const) : ('Normal' as const), marker_index: null, temperature: null,
  });
  // Line 0 shot ids are local-sized (< STRIDE); line 1 shot ids are the
  // production global form (100000, 100001), which is where the old decode broke.
  const lines: Line[] = [
    {
      id: 0, name: 'A', color: '#f00',
      direction: 'in', quality: 1, next_shot_id: 2, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null, shots: [mkShot(0), mkShot(1)],
    },
    {
      id: 1, name: 'B', color: '#0f0',
      direction: 'in', quality: 1, next_shot_id: 100002, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [mkShot(100000), mkShot(100001, true)],
    },
  ];
  const st = (line_id: number, station_index: number, x: number, y: number): Station => ({
    station_ref: { line_id, station_index },
    coordinates: { x, y, z: 0 },
    is_zero_datum: false, gps_coordinates: null, merged_with: [], id: 0, name: '', closures_with: [],
  });
  const stations: Station[] = [
    st(0, 0, 0, 0), st(0, 1, 10, 0), st(0, 2, 10, 10),
    st(1, 0, 100, 0), st(1, 1, 110, 0), st(1, 2, 110, 10),
  ];
  const index = new SurveyGeometryIndex(surveyDataFromLegacy(lines, stations), null);
  const mc = (m: number) => m / 111320;

  const a0 = { line_id: 0, shot_id: 0 };
  const b0 = { line_id: 1, shot_id: 100000 };
  const bRef = { line_id: 1, shot_id: 100001 };

  it('finds shots across lines, in path order, from-station first', () => {
    const ends = index.pathShotEnds([b0, a0], ALL_KINDS);
    expect(ends).toHaveLength(2);
    expect(ends[0]!.from[0]).toBeCloseTo(mc(100), 9);
    expect(ends[0]!.to[0]).toBeCloseTo(mc(110), 9);
    expect(ends[1]!.from[0]).toBeCloseTo(mc(0), 9);
    expect(ends[1]!.to[0]).toBeCloseTo(mc(10), 9);
  });

  it('leaves null in place of a shot of a hidden kind', () => {
    expect(index.pathShotEnds([bRef, b0], NO_VIRTUAL).map((e) => e !== null)).toEqual([false, true]);
    expect(index.pathShotEnds([bRef, b0], ALL_KINDS).map((e) => e !== null)).toEqual([true, true]);
  });

  it('leaves null in place of a shot or line that is not there', () => {
    const gone = [{ line_id: 1, shot_id: 5 }, { line_id: 9, shot_id: 0 }];
    expect(index.pathShotEnds(gone, ALL_KINDS)).toEqual([null, null]);
  });
});

/**
 * Candidate-line gate (#customRender): `linesIntersectingBox` replaces the
 * old `queryRenderedFeatures` prefilter, so candidate discovery no longer needs
 * the stock layers to be rendered. The gate must return a SUPERSET of the
 * lines the per-item SoA resolvers then pick - never dropping an in-tolerance
 * hit - and honor the padded-box reach semantics (`padProbeBox`).
 */
describe('SurveyGeometryIndex.linesIntersectingBox candidate gate', () => {
  const { data } = buildPerFeature();
  const index = new SurveyGeometryIndex(data, null);
  const proj = (c: [number, number]) => project(c);
  const stationReach = 10;
  const shotReach = 4;
  /** Fixture meters -> the deterministic test screen space. */
  const screen = (mx: number, my: number) => ({
    x: (mx / 111320) * SCALE,
    y: -(my / 111320) * SCALE,
  });
  const linesAt = (box: ReturnType<typeof padProbeBox>) =>
    index.linesIntersectingBox(proj, box[0][0], box[0][1], box[1][0], box[1][1]);

  it('returns empty for a probe far from every line', () => {
    const p = screen(500, 500);
    expect(linesAt(padProbeBox([p.x, p.y], stationReach)).size).toBe(0);
  });

  it('includes a line whose geometry sits under the probe box', () => {
    // Station (1,3) at (60,25) m: line 1 owns the geometry near there.
    const p = screen(60, 25);
    expect(linesAt(padProbeBox([p.x, p.y], stationReach)).has(1)).toBe(true);
  });

  it('is a SUPERSET of the lines the SoA resolver picks (station + shot)', () => {
    for (const p of probeGrid()) {
      const st = index.nearestStation(proj, p.x, p.y, [1, 2], stationReach, {
        visibleKinds: { jump: true, reference: true },
      });
      if (st) {
        expect(linesAt(padProbeBox([p.x, p.y], stationReach)).has(st.ref.line_id)).toBe(true);
      }
      const sh = index.nearestShot(proj, p.x, p.y, [1, 2], shotReach, { visibleKinds: { jump: true, reference: true } });
      if (sh) {
        expect(linesAt(padProbeBox([p.x, p.y], shotReach)).has(sh.lineId)).toBe(true);
      }
    }
  });

  it('reach padding captures a line just beyond its bounds (missed unpadded)', () => {
    // Probe 8 px to the RIGHT of station (1,3) at (60,25) m - line 1's max x.
    // The station is within the 10 px reach, but an UNPADDED point box lands past
    // the line's AABB and misses it; padding by the reach restores it.
    const at = screen(60, 25);
    const p = { x: at.x + 8, y: at.y };
    expect(linesAt(padProbeBox([p.x, p.y], 0)).has(1)).toBe(false);
    const cand = linesAt(padProbeBox([p.x, p.y], stationReach));
    expect(cand.has(1)).toBe(true);
    // The resolver, fed that candidate set, confirms the real in-reach hit.
    const hit = index.nearestStation(proj, p.x, p.y, cand, stationReach, { visibleKinds: { jump: true, reference: true } });
    expect(hit?.ref).toEqual({ line_id: 1, station_index: 3 });
  });
});

/**
 * Camera-keyed projected-AABB cache (#customRender). The gate now reuses each
 * line's projected screen AABB across probes of the SAME camera. The cached
 * path (and its axis-aligned 2-corner fast path) must return EXACTLY the sets
 * the legacy per-call 4-corner reprojection did, and must reproject only when
 * the caller's camera key changes.
 */
describe('SurveyGeometryIndex.linesIntersectingBox camera cache', () => {
  const { data } = buildPerFeature();
  const proj = (c: [number, number]) => project(c);
  const stationReach = 10;
  const boxes = probeGrid().map((p) => padProbeBox([p.x, p.y], stationReach));
  const runAt = (
    idx: SurveyGeometryIndex,
    box: ReturnType<typeof padProbeBox>,
    cam?: { key: string; axisAligned: boolean },
  ) => idx.linesIntersectingBox(proj, box[0][0], box[0][1], box[1][0], box[1][1], cam);

  it('cached (2-corner + 4-corner) matches the uncached path across the probe grid', () => {
    const naive = new SurveyGeometryIndex(data, null);
    const cached2 = new SurveyGeometryIndex(data, null);
    const cached4 = new SurveyGeometryIndex(data, null);
    for (const box of boxes) {
      const want = [...runAt(naive, box)].sort();
      expect([...runAt(cached2, box, { key: 'cam', axisAligned: true })].sort()).toEqual(want);
      expect([...runAt(cached4, box, { key: 'cam', axisAligned: false })].sort()).toEqual(want);
    }
  });

  it('reprojects only when the camera key changes', () => {
    const index = new SurveyGeometryIndex(data, null);
    const spy = vi.fn(proj);
    const box = boxes[0]!;
    // First probe with key A -> projects (2 lines * 2 corners under axisAligned).
    index.linesIntersectingBox(spy, box[0][0], box[0][1], box[1][0], box[1][1], { key: 'A', axisAligned: true });
    const afterFirst = spy.mock.calls.length;
    expect(afterFirst).toBe(4);
    // Same key -> cache hit, no further project() calls even for a different box.
    const box2 = boxes[boxes.length - 1]!;
    index.linesIntersectingBox(spy, box2[0][0], box2[0][1], box2[1][0], box2[1][1], { key: 'A', axisAligned: true });
    expect(spy.mock.calls.length).toBe(afterFirst);
    // New key -> reproject once more.
    index.linesIntersectingBox(spy, box[0][0], box[0][1], box[1][0], box[1][1], { key: 'B', axisAligned: true });
    expect(spy.mock.calls.length).toBe(afterFirst * 2);
  });

  it('an omitted snapshot reprojects every call (legacy behavior preserved)', () => {
    const index = new SurveyGeometryIndex(data, null);
    const spy = vi.fn(proj);
    const box = boxes[0]!;
    // No camera -> 4-corner reprojection each call (2 lines * 4 corners = 8).
    index.linesIntersectingBox(spy, box[0][0], box[0][1], box[1][0], box[1][1]);
    expect(spy.mock.calls.length).toBe(8);
    index.linesIntersectingBox(spy, box[0][0], box[0][1], box[1][0], box[1][1]);
    expect(spy.mock.calls.length).toBe(16);
  });
});

/**
 * Overlapping markers of different ranks. The circles draw real-line stations
 * on top (`writeCircleDrawOrder`), and the pick must agree: a jump or reference
 * line tied in at a real station must not take the real station's click.
 */
describe('SurveyGeometryIndex.nearestStation rank priority', () => {
  /** px -> meters under the test projection (1 degree = SCALE px). */
  const m = (px: number) => (px * 111320) / SCALE;
  const kindShot = (id: number, kind: 'Normal' | 'Jump' | 'Reference') => ({
    id, azimuth_in: 0, azimuth_out: 0, length: 1, depth_in: 0, depth_out: 0,
    pitch_in: null, pitch_out: null, left: null, right: null, up: null, down: null,
    comment: null, kind, marker_index: null, temperature: null,
  });
  const sec = (id: number, kind: 'Normal' | 'Jump' | 'Reference'): Line => ({
    id, name: `S${id}`, color: '#ffffff', direction: 'in', quality: 1,
    next_shot_id: 2, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
    shots: [kindShot(id * 10, kind)],
  });
  const st = (line_id: number, station_index: number, xPx: number, yPx: number): Station => ({
    station_ref: { line_id, station_index },
    coordinates: { x: m(xPx), y: m(yPx), z: 0 },
    is_zero_datum: false, gps_coordinates: null, merged_with: [], id: 0, name: '', closures_with: [],
  });
  /** Each line: station 0 at `at`, station 1 30 px further along its own
   *  direction, out of reach of every probe below. */
  function build(specs: Array<{ id: number; kind: 'Normal' | 'Jump' | 'Reference'; at: [number, number]; dir: [number, number] }>) {
    const lines = specs.map((s) => sec(s.id, s.kind));
    const stations = specs.flatMap((s) => [
      st(s.id, 0, s.at[0], s.at[1]),
      st(s.id, 1, s.at[0] + 30 * s.dir[0], s.at[1] + 30 * s.dir[1]),
    ]);
    return new SurveyGeometryIndex(surveyDataFromLegacy(lines, stations), null);
  }
  const DISC = 5; // radius 4 + stroke 1, the app default
  const pick = (
    index: SurveyGeometryIndex, xPx: number, yPx: number, ids: number[],
    visibleKinds: { jump: boolean; reference: boolean } = ALL_KINDS, disc: number | null = DISC,
  ) =>
    index.nearestStation(project, xPx, -yPx, ids, 10, disc === null ? { visibleKinds } : { visibleKinds, stationDiscPx: disc })
      ?.ref.line_id ?? null;

  // A tie-in: a reference and a jump line start ON the real station, listed
  // (and so iterated) before it.
  const tieIn = build([
    { id: 1, kind: 'Reference', at: [0, 0], dir: [0, -1] },
    { id: 2, kind: 'Jump', at: [0, 0], dir: [0, 1] },
    { id: 3, kind: 'Normal', at: [0, 0], dir: [1, 0] },
  ]);

  it('coincident markers: the real station wins, whatever the line order', () => {
    expect(pick(tieIn, 0, 0, [1, 2, 3])).toBe(3);
    expect(pick(tieIn, 0, 0, [3, 2, 1])).toBe(3);
    // Off the discs but within reach: equal distances, rank still decides.
    expect(pick(tieIn, -7, 0, [1, 2, 3])).toBe(3);
    // No disc size passed: the equal-distance tie-break alone.
    expect(pick(tieIn, 0, 0, [1, 2, 3], ALL_KINDS, null)).toBe(3);
  });

  it('coincident virtual markers: the jump beats the reference', () => {
    expect(pick(tieIn, 0, 0, [1, 2])).toBe(2);
    expect(pick(tieIn, 0, 0, [2, 1])).toBe(2);
    // Jumps hidden: the reference is all that is drawn there.
    expect(pick(tieIn, 0, 0, [1, 2], { jump: false, reference: true })).toBe(1);
  });

  // A reference station 3 px right of a real one: their discs overlap, the real
  // one drawn on top.
  const offset = build([
    { id: 1, kind: 'Reference', at: [3, 0], dir: [0, -1] },
    { id: 3, kind: 'Normal', at: [0, 0], dir: [-1, 0] },
  ]);

  it('on the real disc the real station wins, though the reference centre is nearer', () => {
    // 2.5 px from the real centre (inside its disc), 0.5 px from the reference one.
    expect(pick(offset, 2.5, 0, [1, 3])).toBe(3);
    // Without the disc size, plain nearest (the old behaviour).
    expect(pick(offset, 2.5, 0, [1, 3], ALL_KINDS, null)).toBe(1);
  });

  it('the visible edge of the reference marker still picks the reference', () => {
    // 6 px from the real centre (off its disc), 3 px from the reference one.
    expect(pick(offset, 6, 0, [1, 3])).toBe(1);
    // Off both discs: nearest, as before.
    expect(pick(offset, 0, 7, [1, 3])).toBe(3);
    expect(pick(offset, 3, 7.5, [1, 3])).toBe(1);
  });

  it('sizes the drawn disc like the shader: zero datum 2x, highlight size', () => {
    // Real zero-datum station at 0, reference 6 px right: the real disc is
    // 10 px there (2 x 5), so 7 px out is still on it.
    const lines = [sec(1, 'Reference'), sec(3, 'Normal')];
    const stations = [
      st(1, 0, 6, 0), st(1, 1, 6, -30),
      { ...st(3, 0, 0, 0), is_zero_datum: true }, st(3, 1, -30, 0),
    ];
    const zd = new SurveyGeometryIndex(surveyDataFromLegacy(lines, stations), null);
    expect(pick(zd, 7, 0, [1, 3])).toBe(3);
    // A hovered real line draws at the hover size (1.5x = 7.5 px), which
    // wins over the zero-datum 2x: 7 px is on its disc, 8 px is off.
    const hover = (sid: number, zero: boolean) => (sid === 3 ? 1.5 : zero ? 2 : 1);
    const pickSized = (x: number) =>
      zd.nearestStation(project, x, 0, [1, 3], 10, {
        visibleKinds: ALL_KINDS, stationDiscPx: DISC, stationSizeMul: hover,
      })?.ref.line_id;
    expect(pickSized(7)).toBe(3);
    expect(pickSized(8)).toBe(1);
    // Plain offset fixture, real line selected (1.25x = 6.25 px disc): 6 px
    // out is now on the real disc, though nearer the reference centre.
    const sel = (sid: number) => (sid === 3 ? 1.25 : 1);
    expect(
      offset.nearestStation(project, 6, 0, [1, 3], 10, {
        visibleKinds: ALL_KINDS, stationDiscPx: DISC, stationSizeMul: sel,
      })?.ref.line_id,
    ).toBe(3);
  });

  // The selection's line is drawn above every rank (#700 review), so it
  // takes the pick where its marker is drawn, and only there.
  it('the raised line outranks every rank, where its marker is drawn', () => {
    const raisedPick = (index: SurveyGeometryIndex, xPx: number, yPx: number, ids: number[], raised: number | null) =>
      index.nearestStation(project, xPx, -yPx, ids, 10, {
        visibleKinds: ALL_KINDS, stationDiscPx: DISC, raisedLineId: raised,
      })?.ref.line_id ?? null;
    // Coincident tie-in: the raised jump or reference station beats the real one.
    expect(raisedPick(tieIn, 0, 0, [1, 2, 3], 2)).toBe(2);
    expect(raisedPick(tieIn, 0, 0, [3, 2, 1], 1)).toBe(1);
    expect(raisedPick(tieIn, 0, 0, [1, 2, 3], 3)).toBe(3);
    expect(raisedPick(tieIn, 0, 0, [1, 2, 3], null)).toBe(3);
    // On the raised reference's disc it beats a nearer real centre...
    expect(raisedPick(offset, 0.5, 0, [1, 3], 1)).toBe(1);
    expect(raisedPick(offset, 0.5, 0, [1, 3], null)).toBe(3);
    // ...but the real marker's edge showing past it still picks the real one.
    expect(raisedPick(offset, -4, 0, [1, 3], 1)).toBe(3);
  });

  it('stations of one rank keep the nearest pick', () => {
    const same = build([
      { id: 1, kind: 'Normal', at: [3, 0], dir: [0, -1] },
      { id: 3, kind: 'Normal', at: [0, 0], dir: [-1, 0] },
    ]);
    // Inside line 3's disc but nearer line 1's centre: nearest wins.
    expect(pick(same, 2.5, 0, [1, 3])).toBe(1);
    expect(pick(same, 2.5, 0, [3, 1])).toBe(1);
  });

  // In Survey Issues mode, higher-severity markers paint on top of lower-severity
  // ones (`writeCircleDrawOrder`), so `nearestStation` picks the flagged marker
  // drawn on top (even over a real-line or raised healthy station).
  it('stationSeverity outranks kind and raised line in Survey Issues mode, matching circle draw order (#843 U6)', () => {
    const sevPick = (
      index: SurveyGeometryIndex,
      xPx: number,
      yPx: number,
      ids: number[],
      stationSeverity: Float32Array | null,
      raised: number | null = null,
    ) =>
      index.nearestStation(project, xPx, -yPx, ids, 10, {
        visibleKinds: ALL_KINDS,
        stationDiscPx: DISC,
        raisedLineId: raised,
        stationSeverity,
      })?.ref.line_id ?? null;

    // `tieIn` stations: globals 0-1 on line 1 (Ref), 2-3 on line 2 (Jump), 4-5 on line 3 (Normal).
    // Flagged Reference (line 1, global 0 -> score 1) beats healthy Real (line 3) even when line 3 is raised.
    const refWarn = Float32Array.from([1, 0, 0, 0, 0, 0]);
    expect(sevPick(tieIn, 0, 0, [1, 2, 3], refWarn, 3)).toBe(1);
    expect(sevPick(tieIn, 0, 0, [3, 2, 1], refWarn, 3)).toBe(1);
    // Error (score 3) on Jump (line 2, global 2) beats Warning (score 1) on Ref (line 1).
    const jumpErr = Float32Array.from([1, 0, 3, 0, 0, 0]);
    expect(sevPick(tieIn, 0, 0, [1, 2, 3], jumpErr, 3)).toBe(2);
    // Equal severity (all 1): falls back to normal (raised, kindRank) tie-break.
    const equalWarn = Float32Array.from([1, 1, 1, 1, 1, 1]);
    expect(sevPick(tieIn, 0, 0, [1, 2, 3], equalWarn, null)).toBe(3);
    expect(sevPick(tieIn, 0, 0, [1, 2, 3], equalWarn, 2)).toBe(2);
    // Offset discs: cursor on flagged Ref's disc picks Ref over nearer healthy Real,
    // while the Real disc's visible edge outside Ref's disc still picks Real.
    const offsetRefWarn = Float32Array.from([1, 0, 0, 0]);
    expect(sevPick(offset, 0.5, 0, [1, 3], offsetRefWarn, 3)).toBe(1);
    expect(sevPick(offset, -4, 0, [1, 3], offsetRefWarn, 3)).toBe(3);
    // Clearing stationSeverity restores standard raised/kind priority.
    expect(sevPick(tieIn, 0, 0, [1, 2, 3], null, 3)).toBe(3);
  });
});

/**
 * Overlapping shot lines of different kinds. The lines draw Normal on top
 * (`writeLineDrawOrder`), and the pick must agree: a reference tie run over the
 * real line must not take the real shot's click.
 */
describe('SurveyGeometryIndex.nearestShot rank priority', () => {
  const m = (px: number) => (px * 111320) / SCALE;
  const kindShot = (id: number, kind: 'Normal' | 'Jump' | 'Reference') => ({
    id, azimuth_in: 0, azimuth_out: 0, length: 1, depth_in: 0, depth_out: 0,
    pitch_in: null, pitch_out: null, left: null, right: null, up: null, down: null,
    comment: null, kind, marker_index: null, temperature: null,
  });
  const st = (line_id: number, station_index: number, xPx: number, yPx: number): Station => ({
    station_ref: { line_id, station_index },
    coordinates: { x: m(xPx), y: m(yPx), z: 0 },
    is_zero_datum: false, gps_coordinates: null, merged_with: [], id: 0, name: '', closures_with: [],
  });
  /** Each line: one horizontal shot from x 0 to 40 px at height `y`. */
  function build(specs: Array<{ id: number; kind: 'Normal' | 'Jump' | 'Reference'; y: number }>) {
    const lines: Line[] = specs.map((s) => ({
      id: s.id, name: `S${s.id}`, surveyor: null, date: null, color: '#ffffff', direction: 'in', quality: 1,
      next_shot_id: 2, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [kindShot(s.id * 10, s.kind)],
    }));
    const stations = specs.flatMap((s) => [st(s.id, 0, 0, s.y), st(s.id, 1, 40, s.y)]);
    return new SurveyGeometryIndex(surveyDataFromLegacy(lines, stations), null);
  }
  const HALF = 1; // shot width 2, the app default
  const pick = (
    index: SurveyGeometryIndex, xPx: number, yPx: number, ids: number[],
    extra: { half?: number | null; mul?: (sid: number) => number; kinds?: { jump: boolean; reference: boolean } } = {},
  ) => {
    const half = extra.half === undefined ? HALF : extra.half;
    return index.nearestShot(project, xPx, -yPx, ids, 4, {
      visibleKinds: extra.kinds ?? ALL_KINDS,
      ...(half === null ? {} : { shotHalfWidthPx: half }),
      ...(extra.mul ? { shotWidthMul: extra.mul } : {}),
    })?.lineId ?? null;
  };

  // A reference and a jump line run exactly over the real line, listed first.
  const over = build([
    { id: 1, kind: 'Reference', y: 0 },
    { id: 2, kind: 'Jump', y: 0 },
    { id: 3, kind: 'Normal', y: 0 },
  ]);

  it('coincident lines: the real shot wins, then jump over reference', () => {
    expect(pick(over, 20, 0, [1, 2, 3])).toBe(3);
    expect(pick(over, 20, 3, [3, 2, 1])).toBe(3); // off the drawn width: tie-break alone
    expect(pick(over, 20, 0, [1, 2, 3], { half: null })).toBe(3);
    expect(pick(over, 20, 0, [1, 2])).toBe(2);
    expect(pick(over, 20, 0, [1, 2], { kinds: { jump: false, reference: true } })).toBe(1);
  });

  // A reference line 1.5 px below the real one: their drawn widths touch.
  const near = build([
    { id: 1, kind: 'Reference', y: -1.5 },
    { id: 3, kind: 'Normal', y: 0 },
  ]);

  it('on the drawn real line the real shot wins, though the reference is nearer', () => {
    // 1 px below the real line (on its 1 px half-width), 0.5 px from the reference.
    expect(pick(near, 20, -1, [1, 3])).toBe(3);
    expect(pick(near, 20, -1, [1, 3], { half: null })).toBe(1); // plain nearest
    // Off the real line's width: the reference.
    expect(pick(near, 20, -1.4, [1, 3])).toBe(1);
    // A selected real line draws wider (1.5x): 1.4 px is on it now.
    expect(pick(near, 20, -1.4, [1, 3], { mul: (sid) => (sid === 3 ? 1.5 : 1) })).toBe(3);
  });

  it('the raised line outranks every kind, where its line is drawn', () => {
    const raisedPick = (index: SurveyGeometryIndex, xPx: number, yPx: number, ids: number[], raised: number | null) =>
      index.nearestShot(project, xPx, -yPx, ids, 4, {
        visibleKinds: ALL_KINDS, shotHalfWidthPx: HALF, raisedLineId: raised,
      })?.lineId ?? null;
    expect(raisedPick(over, 20, 0, [1, 2, 3], 1)).toBe(1);
    expect(raisedPick(over, 20, 0, [3, 2, 1], 2)).toBe(2);
    expect(raisedPick(over, 20, 0, [1, 2, 3], null)).toBe(3);
    // 1 px below the real line: on both drawn lines, the raised reference wins.
    expect(raisedPick(near, 20, -1, [1, 3], 1)).toBe(1);
    // 0.2 px below it: off the reference's width, so the real line, as drawn.
    expect(raisedPick(near, 20, -0.2, [1, 3], 1)).toBe(3);
  });

  // Inside the raised line its own kinds keep their order, as drawn: here a
  // Reference shot out and a Normal shot straight back over it, so station 0
  // (reference-only) and station 2 (real) coincide, both listed reference first.
  it('inside the raised line, its real line still beats its own virtual one', () => {
    const line: Line = {
      id: 5, name: 'S5', color: '#ffffff', direction: 'in', quality: 1,
      next_shot_id: 2, reverse_parity: false, gauge_shot_uuid: null, gauge_neighbour_uuid: null,
      shots: [kindShot(50, 'Reference'), kindShot(51, 'Normal')],
    };
    const loop = new SurveyGeometryIndex(
      surveyDataFromLegacy([line], [st(5, 0, 0, 0), st(5, 1, 40, 0), st(5, 2, 0, 0)]), null,
    );
    const opts = { visibleKinds: ALL_KINDS, raisedLineId: 5, shotHalfWidthPx: HALF, stationDiscPx: 5 };
    expect(loop.nearestShot(project, 20, 0, [5], 4, opts)?.shotId).toBe(51); // the Normal shot
    expect(loop.nearestStation(project, 0, 0, [5], 10, opts)?.ref.station_index).toBe(2);
  });

  it('shots of one kind keep the nearest pick', () => {
    const same = build([
      { id: 1, kind: 'Normal', y: -1.5 },
      { id: 3, kind: 'Normal', y: 0 },
    ]);
    expect(pick(same, 20, -1, [1, 3])).toBe(1);
    expect(pick(same, 20, -1, [3, 1])).toBe(1);
  });
});

describe('SurveyGeometryIndex hidden-line visibility mask', () => {
  it('reuses the same instance on visibility-only sync and excludes hidden lines from every query', () => {
    const { lines, stations } = fixture();
    const data = surveyDataFromLegacy(lines, stations);
    const idx = new SurveyGeometryIndex(data, null);

    // Prime bounds + projected AABBs once for camera key 'cam1'
    const projectSpy = vi.fn(project);
    const fullBox = idx.linesIntersectingBox(projectSpy, -1000, -1000, 1000, 1000, {
      key: 'cam1',
      axisAligned: true,
    });
    expect([...fullBox].sort()).toEqual([1, 2]);
    const projectionsAfterPrime = projectSpy.mock.calls.length;

    // Hide line 1 via SurveyGeometryIndex.sync -> reuses the exact instance,
    // zero re-projections on the same camera, and excludes line 1 everywhere!
    const synced = SurveyGeometryIndex.sync(idx, data, null, new Set([1]));
    expect(synced).toBe(idx);
    expect(
      [...idx.linesIntersectingBox(projectSpy, -1000, -1000, 1000, 1000, { key: 'cam1', axisAligned: true })],
    ).toEqual([2]);
    expect(projectSpy.mock.calls.length).toBe(projectionsAfterPrime);

    // Even when a caller passes hidden line 1 explicitly (e.g. handleEmptyClick),
    // nearestStation and nearestShot must skip it.
    const st10 = project(metersToMapCoords(0, 0, null));
    expect(idx.nearestStation(project, st10.x, st10.y, [1], 20, { visibleKinds: ALL_KINDS })).toBeNull();
    expect(idx.nearestShot(project, st10.x, st10.y, [1], 20, { visibleKinds: ALL_KINDS })).toBeNull();

    // Overlays, closures, measured path, drag capture, and geometry enumeration all omit line 1
    expect(idx.stationCoords({ line_id: 1, station_index: 0 })).toBeNull();
    expect(idx.stationGlobalIndex({ line_id: 1, station_index: 0 })).toBeNull();
    expect(idx.shotGeometry(1, 101)).toBeNull();
    expect(idx.line(1)).toBeUndefined();
    expect(idx.isStationDrawn({ line_id: 1, station_index: 0 }, ALL_KINDS)).toBe(false);
    expect(idx.lineGeometry(1)).toEqual({ stations: [], shots: [] });
    expect(
      idx
        .pathShotEnds([{ line_id: 1, shot_id: 101 }, { line_id: 2, shot_id: 201 }], ALL_KINDS)
        .map((e) => e !== null),
    ).toEqual([false, true]);
    const drawn = idx.enumerateGeometry(ALL_KINDS);
    expect(drawn.stations.every((s) => s.lineId === 2)).toBe(true);
    expect(drawn.shots.every((s) => s.lineId === 2)).toBe(true);

    // Temporary reveal (removing line 1 from hiddenLines) restores line 1 immediately
    idx.setHiddenLines(new Set());
    expect(idx.stationCoords({ line_id: 1, station_index: 0 })).not.toBeNull();
    expect(idx.shotGeometry(1, 101)).not.toBeNull();
    expect(idx.enumerateGeometry(ALL_KINDS).shots.some((s) => s.lineId === 1)).toBe(true);

    // A new SurveyData or GPS origin forces a fresh index instance
    const freshData = surveyDataFromLegacy(lines, stations);
    expect(SurveyGeometryIndex.sync(idx, freshData, null, new Set())).not.toBe(idx);
    expect(SurveyGeometryIndex.sync(idx, data, { latitude: 20, longitude: -87 }, new Set())).not.toBe(idx);
  });
});

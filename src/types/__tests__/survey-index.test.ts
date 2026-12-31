/**
 * Correctness, dataset-scoping, edge-case, and materialization-count tests for
 * the WeakMap-scoped survey indexes (`survey-index.ts`, `findStation.ts`,
 * `survey-data.ts`, `stationIdentity.ts`, `gasRouteFeatures.ts`).
 */
import { describe, expect, it } from 'vitest';
import {
  STATION_FLAG_IS_GPS_FIX,
  STATION_FLAG_IS_ZERO_DATUM,
  emptySurveyData,
  findStationGlobalIndex,
  lazyStationArray,
  surveyDataWithAdjustedCoords,
  withGpsFixFlags,
  type SurveyData,
} from '../survey-data';
import {
  findLineById,
  findShotGlobalIndex,
  findShotIndexInSurvey,
  isFrozenShotInList,
} from '../survey-index';
import {
  findStation,
  getLineDepthRange,
  getStationDepthRange,
  getStationsForLine,
  getStationsForLines,
  getZeroDatumStations,
  hasStation,
} from '../../utils/findStation';
import {
  lineNameOf,
  lineStationNamesOf,
  lineWithStationNamed,
  planStationLabelOf,
  shotIndexOf,
  stationGlobalIndexOf,
} from '../../utils/stationIdentity';
import { gasRouteFeatures } from '../../components/Map/surveyLayer/gasRouteFeatures';
import type { DatumRole } from '../ipc/DatumRole';
import type { Station } from '../project';

/** Build a synthetic multi-line SurveyData (P1/P6 layout: N shots & N+1 stations per line). */
function buildSyntheticSurvey(lineCount: number, shotsPerLine = 20): SurveyData {
  const shotCount = lineCount * shotsPerLine;
  const stationsPerLine = shotsPerLine + 1;
  const stationCount = lineCount * stationsPerLine;
  const data = emptySurveyData();
  data.shotCount = shotCount;
  data.shotIds = new Uint32Array(shotCount);
  data.shotLineIds = new Uint32Array(shotCount);
  data.shotAzimuthIn = new Float32Array(shotCount);
  data.shotAzimuthOut = new Float32Array(shotCount);
  data.shotLength = new Float32Array(shotCount);
  data.shotDepthIn = new Float32Array(shotCount);
  data.shotDepthOut = new Float32Array(shotCount);
  data.shotPitchIn = new Float32Array(shotCount).fill(NaN);
  data.shotPitchOut = new Float32Array(shotCount).fill(NaN);
  data.shotLeft = new Float32Array(shotCount).fill(NaN);
  data.shotRight = new Float32Array(shotCount).fill(NaN);
  data.shotUp = new Float32Array(shotCount).fill(NaN);
  data.shotDown = new Float32Array(shotCount).fill(NaN);
  data.shotTemperature = new Float32Array(shotCount).fill(NaN);
  data.shotFlags = new Uint8Array(shotCount);
  data.shotMarkerIndex = new Int32Array(shotCount).fill(-1);

  data.stationCount = stationCount;
  data.stationLineIds = new Uint32Array(stationCount);
  data.stationIndices = new Uint32Array(stationCount);
  data.stationCoords = new Float64Array(stationCount * 3);
  data.stationFlags = new Uint8Array(stationCount);
  data.stationIds = new Uint32Array(stationCount);

  let shotCursor = 0;
  let stationCursor = 0;
  for (let l = 1; l <= lineCount; l++) {
    data.lines.push({
      id: l,
      name: `Line ${l}`,
      color: '#4a90e2',
      direction: 'in',
      quality: 1,
      next_shot_id: shotsPerLine + 1,
      shotOffset: shotCursor,
      shotCount: shotsPerLine,
    });
    for (let k = 0; k < shotsPerLine; k++) {
      data.shotIds[shotCursor] = l * 100_000 + k + 1;
      data.shotLineIds[shotCursor] = l;
      data.shotLength[shotCursor] = 5;
      shotCursor++;
    }
    for (let s = 0; s < stationsPerLine; s++) {
      data.stationLineIds[stationCursor] = l;
      data.stationIndices[stationCursor] = s;
      data.stationCoords[stationCursor * 3] = s * 5;
      data.stationCoords[stationCursor * 3 + 1] = l * 10;
      data.stationCoords[stationCursor * 3 + 2] = l + s * 0.5;
      data.stationIds[stationCursor] = stationCursor + 1;
      data.stationNames.set(stationCursor, `L${l}-${s}`);
      stationCursor++;
    }
  }
  return data;
}

/**
 * Wrap `data.stationGps.get` so every `getStation(data, g)` materialization
 * increments a counter (only `getStation` reads `stationGps`).
 */
function instrumentMaterializations(data: SurveyData): { count: () => number; reset: () => void } {
  let hits = 0;
  const origGet = data.stationGps.get.bind(data.stationGps);
  data.stationGps.get = ((key: number) => {
    hits++;
    return origGet(key);
  }) as typeof data.stationGps.get;
  return {
    count: () => hits,
    reset: () => {
      hits = 0;
    },
  };
}

describe('survey-index: lazyStationArray zero-scan lookups', () => {
  it('resolves first, middle, last, and missing stations with at most 1 materialization', () => {
    const data = buildSyntheticSurvey(100, 100); // 10,100 stations
    const mat = instrumentMaterializations(data);
    const lazy = lazyStationArray(data);

    // First station
    mat.reset();
    const first = findStation(lazy, 1, 0);
    expect(first?.station_ref).toEqual({ line_id: 1, station_index: 0 });
    expect(first?.name).toBe('L1-0');
    expect(mat.count()).toBe(1);

    // Middle station
    mat.reset();
    const mid = findStation(lazy, 50, 50);
    expect(mid?.station_ref).toEqual({ line_id: 50, station_index: 50 });
    expect(mid?.name).toBe('L50-50');
    expect(mat.count()).toBe(1);

    // Last station
    mat.reset();
    const last = findStation(lazy, 100, 100);
    expect(last?.station_ref).toEqual({ line_id: 100, station_index: 100 });
    expect(last?.name).toBe('L100-100');
    expect(mat.count()).toBe(1);

    // Missing line / missing index / invalid refs materialize 0 stations
    mat.reset();
    expect(findStation(lazy, 999, 0)).toBeUndefined();
    expect(findStation(lazy, 100, 101)).toBeUndefined();
    expect(findStation(lazy, 1, -1)).toBeUndefined();
    expect(findStation(lazy, 1, 1.5)).toBeUndefined();
    expect(findStation(lazy, 1, Number.NaN)).toBeUndefined();
    expect(findStation(lazy, undefined, 0)).toBeUndefined();
    expect(findStation(lazy, 1, undefined)).toBeUndefined();
    expect(mat.count()).toBe(0);
  });

  it('hasStation, getStationDepthRange, and getLineDepthRange materialize 0 stations', () => {
    const data = buildSyntheticSurvey(100, 100); // 10,100 stations
    const mat = instrumentMaterializations(data);
    const lazy = lazyStationArray(data);

    expect(hasStation(lazy, 1, 0)).toBe(true);
    expect(hasStation(lazy, 100, 100)).toBe(true);
    expect(hasStation(lazy, 100, 101)).toBe(false);
    expect(hasStation(lazy, 999, 0)).toBe(false);

    const overall = getStationDepthRange(lazy);
    expect(overall).toEqual({ min: 1, max: 150, count: 10_100 });

    const line100 = getLineDepthRange(lazy, 100);
    expect(line100).toEqual({ min: 100, max: 150, count: 101 });

    const missingLine = getLineDepthRange(lazy, 999);
    expect(missingLine).toEqual({ min: 0, max: 0, count: 0 });

    expect(mat.count()).toBe(0);
  });

  it('getStationsForLine, getStationsForLines, and getZeroDatumStations materialize only matching rows', () => {
    const data = buildSyntheticSurvey(100, 100); // 10,100 stations
    data.stationFlags[0] = STATION_FLAG_IS_ZERO_DATUM;
    data.stationFlags[data.stationCount - 1] = STATION_FLAG_IS_ZERO_DATUM;
    const mat = instrumentMaterializations(data);
    const lazy = lazyStationArray(data);

    mat.reset();
    const line50 = getStationsForLine(lazy, 50);
    expect(line50).toHaveLength(101);
    expect(line50[0]?.name).toBe('L50-0');
    expect(line50[100]?.name).toBe('L50-100');
    expect(mat.count()).toBe(101);

    mat.reset();
    const twoLines = getStationsForLines(lazy, new Set([1, 100]));
    expect(twoLines).toHaveLength(202);
    expect(mat.count()).toBe(202);

    mat.reset();
    const datums = getZeroDatumStations(lazy);
    expect(datums).toHaveLength(2);
    expect(datums.map((d) => d.station_ref)).toEqual([
      { line_id: 1, station_index: 0 },
      { line_id: 100, station_index: 100 },
    ]);
    expect(mat.count()).toBe(2);
  });

  it('gasRouteFeatures resolves only route vertices instead of scanning all stations', () => {
    const data = buildSyntheticSurvey(100, 100); // 10,100 stations
    const mat = instrumentMaterializations(data);
    const lazy = lazyStationArray(data);

    const legs = Array.from({ length: 25 }, (_, i) => ({
      from: { line_id: 100, station_index: i },
      to: { line_id: 100, station_index: i + 1 },
      is_jump: false,
      color: '#ff0000',
    }));

    mat.reset();
    const features = gasRouteFeatures(legs, lazy, new Set(), null);
    expect(features).toHaveLength(25);
    // 25 contiguous legs share 26 unique vertices.
    expect(mat.count()).toBe(26);
  });
});

describe('survey-index: non-contiguous, out-of-order, gapped, and duplicate layouts', () => {
  it('promotes non-contiguous lines to map lookup with first-match and filter-order parity', () => {
    const data = emptySurveyData();
    // Line 1: contiguous 0..2
    // Line 2: starts at index 2, then 0, then interleaved after line 3, plus duplicate (2, 0)
    // Line 3: gapped indices 1, 5
    const lineIds = [1, 1, 1, 2, 2, 3, 2, 3, 2];
    const indices = [0, 1, 2, 2, 0, 1, 4, 5, 0];
    data.stationCount = lineIds.length;
    data.stationLineIds = new Uint32Array(lineIds);
    data.stationIndices = new Uint32Array(indices);
    data.stationCoords = new Float64Array(lineIds.length * 3);
    data.stationFlags = new Uint8Array(lineIds.length);
    data.stationIds = new Uint32Array(lineIds.map((_, i) => i + 10));
    for (let g = 0; g < lineIds.length; g++) {
      data.stationCoords[g * 3 + 2] = g * 3;
      data.stationNames.set(g, `S${g}`);
    }

    // First-match parity with linear scan (duplicate (2, 0) at g=4 and g=8 -> returns 4)
    expect(findStationGlobalIndex(data, 1, 0)).toBe(0);
    expect(findStationGlobalIndex(data, 1, 2)).toBe(2);
    expect(findStationGlobalIndex(data, 2, 2)).toBe(3);
    expect(findStationGlobalIndex(data, 2, 0)).toBe(4);
    expect(findStationGlobalIndex(data, 2, 4)).toBe(6);
    expect(findStationGlobalIndex(data, 3, 1)).toBe(5);
    expect(findStationGlobalIndex(data, 3, 5)).toBe(7);
    expect(findStationGlobalIndex(data, 3, 0)).toBeNull();
    expect(findStationGlobalIndex(data, 2, 3)).toBeNull();

    // `stationGlobalIndexOf` shares the same index
    expect(stationGlobalIndexOf(data, { line_id: 2, station_index: 4 })).toBe(6);
    expect(stationGlobalIndexOf(data, { line_id: 3, station_index: 5 })).toBe(7);

    // `getStationsForLine` preserves all slots of line 2 in exact original order
    const lazy = lazyStationArray(data);
    const line2 = getStationsForLine(lazy, 2);
    expect(line2.map((s) => s.name)).toEqual(['S3', 'S4', 'S6', 'S8']);

    // `getLineDepthRange` visits all slots of line 2 (z = 9, 12, 18, 24)
    expect(getLineDepthRange(lazy, 2)).toEqual({ min: 9, max: 24, count: 4 });

    // `lineStationNamesOf` & `lineWithStationNamed` work on promoted map lines too
    expect(lineStationNamesOf({ surveyData: data }, 2)).toEqual(['S4', '1', 'S3', '3', 'S6']);
    expect(lineWithStationNamed({ surveyData: data }, { line_id: 2, station_index: 0 }, 'S6')).toBe(2);
    expect(lineWithStationNamed({ surveyData: data }, { line_id: 2, station_index: 0 }, 'FreeName')).toBeNull();
  });
});

describe('survey-index: plain arrays, adjusted geometry, and switched projects', () => {
  function makePlainStations(lineCount: number, perLine: number, xOffset = 0): Station[] {
    const out: Station[] = [];
    let id = 1;
    for (let l = 1; l <= lineCount; l++) {
      for (let i = 0; i < perLine; i++) {
        out.push({
          station_ref: { line_id: l, station_index: i },
          coordinates: { x: i * 5 + xOffset, y: l * 10, z: l + i },
          is_zero_datum: l === 1 && i === 0,
          gps_coordinates: null,
          merged_with: [],
          id: id++,
          name: `${l}-${i}`,
        });
      }
    }
    return out;
  }

  it('indexes plain Station[] (>16 items), returns exact references, and tracks adjusted views', () => {
    const measured = makePlainStations(10, 10, 0); // 100 stations
    const adjusted = makePlainStations(10, 10, 12.5);

    const mFirst = findStation(measured, 1, 0);
    const mLast = findStation(measured, 10, 9);
    expect(mFirst).toBe(measured[0]);
    expect(mLast).toBe(measured[99]);
    expect(findStation(measured, 99, 0)).toBeUndefined();

    // Adjusted view has its own index and coordinates
    const aLast = findStation(adjusted, 10, 9);
    expect(aLast).toBe(adjusted[99]);
    expect(aLast?.coordinates.x).toBe(9 * 5 + 12.5);
    expect(mLast?.coordinates.x).toBe(9 * 5);

    // SurveyData adjusted helper builds an independent station index
    const baseData = buildSyntheticSurvey(10, 9);
    const adjData = surveyDataWithAdjustedCoords(
      baseData,
      Float64Array.from(adjusted.flatMap((s) => [s.coordinates.x, s.coordinates.y, s.coordinates.z])),
    );
    const adjLazy = lazyStationArray(adjData);
    expect(findStation(adjLazy, 10, 9)?.coordinates.x).toBe(9 * 5 + 12.5);
    expect(findStation(lazyStationArray(baseData), 10, 9)?.coordinates.x).toBe(9 * 5);
  });

  it('scopes indexes to switched projects and handles defensive in-place array mutations', () => {
    const projectA = buildSyntheticSurvey(30, 5);
    const projectB = buildSyntheticSurvey(5, 5);
    const lazyA = lazyStationArray(projectA);
    const lazyB = lazyStationArray(projectB);

    expect(findStation(lazyA, 30, 5)?.name).toBe('L30-5');
    expect(findStation(lazyB, 30, 5)).toBeUndefined();
    expect(findStation(lazyB, 5, 5)?.name).toBe('L5-5');

    // Plain array mutated in place via push invalidates via length check
    const plain = makePlainStations(5, 5); // 25 stations (> 16)
    expect(findStation(plain, 99, 0)).toBeUndefined();
    plain.push({
      station_ref: { line_id: 99, station_index: 0 },
      coordinates: { x: 1, y: 2, z: 3 },
      is_zero_datum: false,
      gps_coordinates: null,
      merged_with: [],
      id: 999,
      name: 'pushed',
    });
    expect(findStation(plain, 99, 0)?.name).toBe('pushed');
  });
});

describe('survey-index: withGpsFixFlags, lines, shots, closures, and frozen shots', () => {
  it('withGpsFixFlags sets, preserves, and clears GPS fix bits accurately', () => {
    const data = buildSyntheticSurvey(20, 20); // 420 stations
    data.stationFlags[0] = STATION_FLAG_IS_ZERO_DATUM;
    data.stationFlags[data.stationCount - 1] = STATION_FLAG_IS_ZERO_DATUM;

    const lastFixes: Array<{ station_ref: { line_id: number; station_index: number }; role: DatumRole }> = [
      { station_ref: { line_id: 1, station_index: 0 }, role: 'Placement' },
      { station_ref: { line_id: 20, station_index: 20 }, role: 'GpsFix' },
      { station_ref: { line_id: 20, station_index: 19 }, role: 'GpsFix' },
      { station_ref: { line_id: 999, station_index: 0 }, role: 'GpsFix' }, // missing ref ignored
    ];

    const flagged = withGpsFixFlags(data, lastFixes);
    expect(flagged).not.toBe(data);
    expect(flagged.stationFlags[0]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(flagged.stationFlags[data.stationCount - 1]).toBe(
      STATION_FLAG_IS_ZERO_DATUM | STATION_FLAG_IS_GPS_FIX,
    );
    expect(flagged.stationFlags[data.stationCount - 2]).toBe(STATION_FLAG_IS_GPS_FIX);

    // Calling again with same datums returns identical SurveyData reference (no copy)
    expect(withGpsFixFlags(flagged, lastFixes)).toBe(flagged);

    // Removing a GPS fix clears its stale bit while preserving zero-datum bit
    const cleared = withGpsFixFlags(flagged, [
      { station_ref: { line_id: 1, station_index: 0 }, role: 'Placement' },
    ]);
    expect(cleared).not.toBe(flagged);
    expect(cleared.stationFlags[data.stationCount - 1]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(cleared.stationFlags[data.stationCount - 2]).toBe(0);
  });

  it('withGpsFixFlags propagates STATION_FLAG_IS_GPS_FIX across merged junction slots unless a Placement datum occupies the junction (#843 U6)', () => {
    // 3 lines, 2 stations each -> 6 global stations:
    //   0: (1,0), 1: (1,1), 2: (2,0), 3: (2,1), 4: (3,0), 5: (3,1)
    const data = buildSyntheticSurvey(3, 1);
    // 3-way merged junction at 1:1 == 2:1 == 3:1 (globals 1, 3, 5).
    data.stationMergedWith.set(1, [
      { line_id: 2, station_index: 1 },
      { line_id: 3, station_index: 1 },
    ]);
    data.stationMergedWith.set(3, [
      { line_id: 1, station_index: 1 },
      { line_id: 3, station_index: 1 },
    ]);
    data.stationMergedWith.set(5, [
      { line_id: 1, station_index: 1 },
      { line_id: 2, station_index: 1 },
    ]);
    // Wire sets is_zero_datum on every slot of a datum junction.
    data.stationFlags[0] = STATION_FLAG_IS_ZERO_DATUM;
    data.stationFlags[1] = STATION_FLAG_IS_ZERO_DATUM;
    data.stationFlags[3] = STATION_FLAG_IS_ZERO_DATUM;
    data.stationFlags[5] = STATION_FLAG_IS_ZERO_DATUM;

    // GPS fix reported on 1:1 -> all three merged slots get STATION_FLAG_IS_GPS_FIX.
    const flagged = withGpsFixFlags(data, [
      { station_ref: { line_id: 1, station_index: 0 }, role: 'Placement' },
      { station_ref: { line_id: 1, station_index: 1 }, role: 'GpsFix' },
    ]);
    expect(flagged.stationFlags[0]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(flagged.stationFlags[1]).toBe(STATION_FLAG_IS_ZERO_DATUM | STATION_FLAG_IS_GPS_FIX);
    expect(flagged.stationFlags[3]).toBe(STATION_FLAG_IS_ZERO_DATUM | STATION_FLAG_IS_GPS_FIX);
    expect(flagged.stationFlags[5]).toBe(STATION_FLAG_IS_ZERO_DATUM | STATION_FLAG_IS_GPS_FIX);
    // Unmerged slots stay untouched.
    expect(flagged.stationFlags[2]).toBe(0);
    expect(flagged.stationFlags[4]).toBe(0);

    // Clearing the GPS fix removes the bit from every merged slot.
    const cleared = withGpsFixFlags(flagged, [
      { station_ref: { line_id: 1, station_index: 0 }, role: 'Placement' },
    ]);
    expect(cleared.stationFlags[1]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(cleared.stationFlags[3]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(cleared.stationFlags[5]).toBe(STATION_FLAG_IS_ZERO_DATUM);

    // If a merged junction holds BOTH a Placement datum (on 2:1) and a GpsFix
    // datum (on 1:1), the junction stays Placement-styled on every slot.
    const coLocatedPlacement = withGpsFixFlags(data, [
      { station_ref: { line_id: 2, station_index: 1 }, role: 'Placement' },
      { station_ref: { line_id: 1, station_index: 1 }, role: 'GpsFix' },
    ]);
    expect(coLocatedPlacement).toBe(data);
    expect(coLocatedPlacement.stationFlags[1]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(coLocatedPlacement.stationFlags[3]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(coLocatedPlacement.stationFlags[5]).toBe(STATION_FLAG_IS_ZERO_DATUM);

    // Defensive: even with an asymmetric merge map (GpsFix 1:1 -> Placement 2:1
    // without the reverse edge), the Placement datum junction is never overwritten.
    const asym = buildSyntheticSurvey(2, 1);
    asym.stationMergedWith.set(1, [{ line_id: 2, station_index: 1 }]);
    asym.stationFlags[1] = STATION_FLAG_IS_ZERO_DATUM;
    asym.stationFlags[3] = STATION_FLAG_IS_ZERO_DATUM;
    const asymResult = withGpsFixFlags(asym, [
      { station_ref: { line_id: 2, station_index: 1 }, role: 'Placement' },
      { station_ref: { line_id: 1, station_index: 1 }, role: 'GpsFix' },
    ]);
    expect(asymResult).toBe(asym);
    expect(asymResult.stationFlags[1]).toBe(STATION_FLAG_IS_ZERO_DATUM);
    expect(asymResult.stationFlags[3]).toBe(STATION_FLAG_IS_ZERO_DATUM);
  });

  it('findLineById, findShotGlobalIndex, findShotIndexInSurvey, and lineNameOf/shotIndexOf handle large counts', () => {
    const data = buildSyntheticSurvey(100, 100);
    expect(findLineById(data.lines, 1)?.name).toBe('Line 1');
    expect(findLineById(data.lines, 100)?.name).toBe('Line 100');
    expect(findLineById(data.lines, 999)).toBeUndefined();
    expect(findLineById(data.lines, undefined)).toBeUndefined();

    expect(lineNameOf({ surveyData: data }, 1)).toBe('Line 1');
    expect(lineNameOf({ surveyData: data }, 100)).toBe('Line 100');

    // Large single line (> 32 shots triggers per-line shotId Map cache)
    const bigLine = buildSyntheticSurvey(1, 500);
    expect(findShotGlobalIndex(bigLine, 1, 100_001)).toBe(0);
    expect(findShotGlobalIndex(bigLine, 1, 100_500)).toBe(499);
    expect(findShotGlobalIndex(bigLine, 1, 999_999)).toBeNull();
    expect(findShotGlobalIndex(bigLine, 99, 100_001)).toBeNull();
    expect(findShotIndexInSurvey(bigLine, 1, 100_500)).toBe(499);
    expect(shotIndexOf({ surveyData: bigLine }, 1, 100_500)).toBe(499);
    expect(shotIndexOf({ surveyData: bigLine }, 1, 999_999)).toBeNull();

    // Multi-line offset > 0: line 100 starts at shotOffset = 99 * 100 = 9900
    const lastLineShotId = 100 * 100_000 + 75;
    expect(findShotGlobalIndex(data, 100, lastLineShotId)).toBe(99 * 100 + 74);
    expect(findShotIndexInSurvey(data, 100, lastLineShotId)).toBe(74);
    expect(shotIndexOf({ surveyData: data }, 100, lastLineShotId)).toBe(74);
  });

  it('matches exact scan-to-map thresholds (16/17 and 32/33) and rejects non-finite / out-of-bounds inputs', () => {
    // 16 vs 17 lines for findLineById
    for (const n of [16, 17]) {
      const lines = Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `L${i + 1}` }));
      expect(findLineById(lines, 1)?.name).toBe('L1');
      expect(findLineById(lines, n)?.name).toBe(`L${n}`);
      expect(findLineById(lines, n + 1)).toBeUndefined();
    }

    // 32 vs 33 shots for findShotGlobalIndex / findShotIndexInSurvey on a non-zero offset line
    for (const shotsPerLine of [32, 33]) {
      const d = buildSyntheticSurvey(2, shotsPerLine);
      const lastId = 2 * 100_000 + shotsPerLine;
      expect(findShotGlobalIndex(d, 2, lastId)).toBe(shotsPerLine * 2 - 1);
      expect(findShotIndexInSurvey(d, 2, lastId)).toBe(shotsPerLine - 1);
      expect(findShotGlobalIndex(d, 2, 999_999)).toBeNull();
    }

    // Hostile / corrupted shotOffset & shotCount exceeding shotIds.length
    const badShots = buildSyntheticSurvey(1, 4);
    badShots.lines[0]!.shotCount = 10_000;
    expect(findShotGlobalIndex(badShots, 1, 100_004)).toBe(3);
    expect(findShotGlobalIndex(badShots, 1, Number.NaN)).toBeNull();
    expect(findShotGlobalIndex(badShots, 1, undefined as unknown as number)).toBeNull();

    // Hostile / corrupted stationCount exceeding typed-array lengths
    const badStations = buildSyntheticSurvey(1, 2);
    badStations.stationCount = 50_000;
    expect(findStationGlobalIndex(badStations, 1, 2)).toBe(2);
    expect(findStationGlobalIndex(badStations, 1, 49_999)).toBeNull();

    // Hostile huge non-contiguous station_index (0xFFFFFFFF) must not RangeError/OOM in lineStationNamesOf
    const sparse = emptySurveyData();
    sparse.stationCount = 2;
    sparse.stationLineIds = new Uint32Array([7, 7]);
    sparse.stationIndices = new Uint32Array([0, 0xffffffff]);
    sparse.stationCoords = new Float64Array(6);
    sparse.stationFlags = new Uint8Array(2);
    sparse.stationIds = new Uint32Array([1, 2]);
    sparse.stationNames.set(0, 'A');
    sparse.stationNames.set(1, 'Far');
    expect(lineStationNamesOf({ surveyData: sparse }, 7)).toEqual(['A', 'Far']);

    // NaN depth handling in getStationDepthRange / getLineDepthRange
    const nanData = buildSyntheticSurvey(1, 2);
    nanData.stationCoords[2] = Number.NaN;
    nanData.stationCoords[5] = Number.NaN;
    nanData.stationCoords[8] = Number.NaN;
    const nanLazy = lazyStationArray(nanData);
    expect(getStationDepthRange(nanLazy)).toEqual({ min: 0, max: 0, count: 0 });
    expect(getLineDepthRange(nanLazy, 1)).toEqual({ min: 0, max: 0, count: 0 });
    nanData.stationCoords[5] = -3.5;
    expect(getStationDepthRange(nanLazy)).toEqual({ min: -3.5, max: -3.5, count: 3 });
    expect(getLineDepthRange(nanLazy, 1)).toEqual({ min: -3.5, max: -3.5, count: 3 });
  });

  it('isFrozenShotInList indexes both <=16 and >16 frozen-shot lists cleanly', () => {
    for (const count of [16, 17, 100]) {
      const frozen = Array.from({ length: count }, (_, i) => ({
        line_id: (i % 10) + 1,
        shot_index: Math.floor(i / 10),
      }));
      expect(isFrozenShotInList(frozen, 1, 0)).toBe(true);
      const last = frozen[count - 1]!;
      expect(isFrozenShotInList(frozen, last.line_id, last.shot_index)).toBe(true);
      expect(isFrozenShotInList(frozen, 99, 0)).toBe(false);
    }
    expect(isFrozenShotInList([], 1, 0)).toBe(false);
  });

  it('planStationLabelOf handles 16 vs 17 closures, mixed number/bigint IDs, and rejects non-finite IDs', () => {
    for (const count of [16, 17, 30]) {
      const data = buildSyntheticSurvey(2, 2);
      const targetId = count;
      // Pass JS number as loop_closure against bigint closure.id to verify cross-type key parity
      data.stationShown.set(4, {
        id: 1,
        home_line: 1,
        foreign: false,
        loop_end: true,
        loop_closure: targetId as unknown as bigint,
      });
      const closures = Array.from({ length: count }, (_, i) => ({
        id: BigInt(i + 1),
        archived: {
          end: 'b' as const,
          shown_as: { id: 1, name: '0', home_line: 1 },
          station: { id: 100 + i, name: `Own${i + 1}`, home_line: 2 },
          comments: [],
        },
      }));
      const label = planStationLabelOf(
        { surveyData: data, closures },
        { line_id: 2, station_index: 1 },
      );
      expect(label).toContain(`Own${targetId}`);

      // Non-finite numeric closure ID must never match on either side of the 16/17 threshold
      data.stationShown.set(4, {
        id: 1,
        home_line: 1,
        foreign: false,
        loop_end: true,
        loop_closure: Number.NaN as unknown as bigint,
      });
      const nanLabel = planStationLabelOf(
        {
          surveyData: data,
          closures: [
            ...closures,
            {
              id: Number.NaN as unknown as bigint,
              archived: {
                end: 'b' as const,
                shown_as: { id: 1, name: '0', home_line: 1 },
                station: { id: 999, name: 'ShouldNotMatch', home_line: 2 },
                comments: [],
              },
            },
          ],
        },
        { line_id: 2, station_index: 1 },
      );
      expect(nanLabel).not.toContain('ShouldNotMatch');
    }
  });
});

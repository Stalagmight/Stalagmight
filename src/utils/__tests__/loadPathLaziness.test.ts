/**
 * Load-path laziness regression (#mem SoA).
 *
 * The binary loader installs a per-line *lazy* `shots` getter so a freshly
 * loaded project holds only the struct-of-arrays typed buffers, not ~75k `Shot`
 * objects. The whole-project overlay/geometry walkers that run at load or when a
 * persisted display mode is restored (distance gradient, gas reachability,
 * closure-adjusted geometry) must therefore read the SoA arrays, never
 * `line.shots`. This test drives the real decode path (`buildResult`) and
 * asserts those walkers materialize *zero* lines.
 *
 * The guarding signal is `shotMaterialization.count` (also exposed to the E2E
 * harness as `window.__shotMaterializations`) plus the line descriptors: an
 * untouched line's `shots` is an accessor (`get` defined); reading it once
 * flips it to a data property. See utils/loadProjectBinary.ts.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildResult, type BinaryEnvelope } from '../loadProjectBinary';
import { buildDistanceFeatureState } from '../distanceGradient';
import { buildGasReachFeatureState } from '../gasReach';
import {
  lineShotCount,
  shotMaterialization,
  surveyDataWithAdjustedCoords,
  surveyDataWithAdjustedStations,
  getStation,
} from '../../types/survey-data';
import { beforeSurveyEdit, applyEditAftermath } from '../reverseAftermath';
import { nearestReachableStationRef } from '../../hooks/useMapTools';
import { registerLazyStationArray } from '../../types/survey-index';
import type { Station } from '../../types/project';
import type { DistanceField } from '../../types/project';
import type { GasReachField } from '../../types/ipc.generated';

const SHOT_FLOAT_FIELDS = 12;
const SHOT_UINT_FIELDS = 3;
const STATION_FLOAT_FIELDS = 3;
const STATION_UINT_FIELDS = 2;
const MARKER_NULL_WIRE = 0xffffffff;

/** Build a synthetic binary envelope: `nLines` lines of `shotsPer` shots
 *  each, with one more station than shots per line (station 0..=n). Values
 *  are arbitrary-but-deterministic; only the shape/ids matter here. */
function makeEnvelope(nLines: number, shotsPer: number): BinaryEnvelope {
  const lines = [];
  let shotCursor = 0;
  let stationCursor = 0;
  const stationRows: Array<{ lineId: number; index: number }> = [];
  for (let s = 0; s < nLines; s++) {
    const lineId = s + 1;
    lines.push({
      id: lineId,
      name: `S${lineId}`,
      color: '#ffffff',
      direction: 'AtoB',
      quality: 0,
      shot_offset: shotCursor,
      shot_count: shotsPer,
      next_shot_id: shotsPer + 1,
      credits: [],
    });
    shotCursor += shotsPer;
    // Stations 0..=shotsPer for this line.
    for (let st = 0; st <= shotsPer; st++) {
      stationRows.push({ lineId, index: st });
      stationCursor++;
    }
  }
  const shotCount = shotCursor;
  const stationCount = stationCursor;

  const shotsF32 = new Float32Array(shotCount * SHOT_FLOAT_FIELDS);
  const shotsU32 = new Uint32Array(shotCount * SHOT_UINT_FIELDS);
  const shotsFlags = new Uint8Array(shotCount);
  let g = 0;
  for (let s = 0; s < nLines; s++) {
    const lineId = s + 1;
    for (let j = 0; j < shotsPer; j++) {
      shotsF32[g * SHOT_FLOAT_FIELDS + 2] = j + 1; // length
      shotsU32[g * SHOT_UINT_FIELDS] = lineId; // line_id
      shotsU32[g * SHOT_UINT_FIELDS + 1] = j + 1; // shot.id (1-based within line)
      shotsU32[g * SHOT_UINT_FIELDS + 2] = MARKER_NULL_WIRE;
      g++;
    }
  }

  const stationsF64 = new Float64Array(stationCount * STATION_FLOAT_FIELDS);
  const stationsU32 = new Uint32Array(stationCount * STATION_UINT_FIELDS);
  const stationsFlags = new Uint8Array(stationCount);
  stationRows.forEach((row, i) => {
    stationsF64[i * STATION_FLOAT_FIELDS] = i; // x
    stationsF64[i * STATION_FLOAT_FIELDS + 1] = i; // y
    stationsF64[i * STATION_FLOAT_FIELDS + 2] = -i; // z (depth)
    stationsU32[i * STATION_UINT_FIELDS] = row.lineId;
    stationsU32[i * STATION_UINT_FIELDS + 1] = row.index;
  });

  const u8 = (a: Float32Array | Float64Array | Uint32Array): Uint8Array =>
    new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

  return {
    // Keep in sync with BINARY_FORMAT_VERSION / EXPECTED_VERSION. This fixture
    // feeds buildResult() directly, bypassing the envelope-version gate, so a
    // stale value here rots silently rather than failing.
    version: 9,
    loading_id: 1,
    is_remote: false,
    project_header: {
      name: 'fixture',
      location: null,
      created_at: '2026-01-01T00:00:00Z',
      modified_at: '2026-01-01T00:00:00Z',
      file_path: null,
      next_line_id: nLines + 1,
      next_closure_id: 1,
      lines: lines as unknown as BinaryEnvelope['project_header']['lines'],
      station_merges: [],
      zero_datums: [],
      loop_closures: [],
      station_offsets: [],
      station_comments_map: [],
      imported_file_hashes: [],
      imported_line_hashes: [],
      validation: {} as BinaryEnvelope['project_header']['validation'],
      surface_elevation: null,
      credit_people: [],
    },
    shot_count: shotCount,
    shots_floats: u8(shotsF32),
    shots_uints: u8(shotsU32),
    shots_flags: shotsFlags,
    shot_comments: [],
    shots_credit: new Uint8Array(0),
    station_count: stationCount,
    stations_floats: u8(stationsF64),
    stations_uints: u8(stationsU32),
    stations_flags: stationsFlags,
    station_gps: [],
    station_merged_with: [],
    station_closures_with: [],
    station_comments: [],
    station_names: [],
    stations_ids: new Uint8Array(stationCount * 4),
    stats: {} as BinaryEnvelope['stats'],
    warnings: [],
    display_settings: {} as BinaryEnvelope['display_settings'],
    frozen_shots: [],
  };
}

/** A DistanceField covering every station in the fixture (all reachable). */
function distanceFieldFor(env: BinaryEnvelope): DistanceField {
  const station_refs = [];
  const distances: Array<number | null> = [];
  for (const s of env.project_header.lines) {
    for (let idx = 0; idx <= s.shot_count; idx++) {
      station_refs.push({ line_id: s.id, station_index: idx });
      distances.push(idx);
    }
  }
  return { station_refs, distances, max_reachable: 100 } as unknown as DistanceField;
}

function gasFieldFor(env: BinaryEnvelope): GasReachField {
  const station_refs = [];
  const gas_to_reach: Array<number | null> = [];
  const reachable: boolean[] = [];
  for (const s of env.project_header.lines) {
    for (let idx = 0; idx <= s.shot_count; idx++) {
      station_refs.push({ line_id: s.id, station_index: idx });
      gas_to_reach.push(idx * 10);
      reachable.push(true);
    }
  }
  return {
    station_refs,
    gas_to_reach,
    reachable,
    budget_litres: 1000,
    route: [],
  } as unknown as GasReachField;
}

describe('load-path laziness', () => {
  beforeEach(() => {
    shotMaterialization.count = 0;
  });

  it('decodes with every line lazy and zero materializations', () => {
    const { project, surveyData } = buildResult(makeEnvelope(50, 6), 0);
    expect(surveyData.shotCount).toBe(50 * 6);
    expect(shotMaterialization.count).toBe(0);
    let lazy = 0;
    for (const s of project.lines) {
      const d = Object.getOwnPropertyDescriptor(s, 'shots')!;
      expect(typeof d.get).toBe('function'); // accessor => not yet materialized
      lazy++;
    }
    expect(lazy).toBe(50);
  });

  it('distance + gas overlays and closure-adjusted geometry never materialize line.shots', () => {
    const env = makeEnvelope(50, 6);
    const { project, surveyData, stations } = buildResult(env, 0);
    shotMaterialization.count = 0;

    // Distance gradient (persisted-on at load) - used to walk line.shots.
    const dist = buildDistanceFeatureState(surveyData, distanceFieldFor(env));
    expect(dist.shots.size).toBe(50 * 6);

    // Gas reachability overlay (Plan mode) - same pattern.
    const gas = buildGasReachFeatureState(surveyData, gasFieldFor(env));
    expect(gas.shots.size).toBe(50 * 6);

    // Closure-adjusted view: rebuild from measured SoA + a fresh station set
    // (materialize the Station objects via getStation, which is SoA-only).
    const adjustedStations = Array.from({ length: surveyData.stationCount }, (_v, i) =>
      getStation(surveyData, i),
    );
    const adjusted = surveyDataWithAdjustedStations(surveyData, adjustedStations);
    expect(adjusted.shotCount).toBe(surveyData.shotCount);
    // Shot columns are shared with the measured set (no rebuild).
    expect(adjusted.shotIds).toBe(surveyData.shotIds);

    // The load-time walkers touched no lazy getter.
    expect(shotMaterialization.count).toBe(0);
    // Bonus: `stations` is the lazy proxy, and iterating it above materialized
    // no shots either.
    expect(stations.length).toBe(surveyData.stationCount);
    for (const s of project.lines) {
      expect(typeof Object.getOwnPropertyDescriptor(s, 'shots')!.get).toBe('function');
    }
  });

  it('negative control: reading line.shots once materializes exactly that line', () => {
    const { project } = buildResult(makeEnvelope(10, 4), 0);
    shotMaterialization.count = 0;
    const first = project.lines[0]!;
    expect(first.shots.length).toBe(4); // triggers the getter
    expect(shotMaterialization.count).toBe(1);
    // That line is now a data property; the rest stay lazy accessors.
    expect(Object.getOwnPropertyDescriptor(first, 'shots')!.get).toBeUndefined();
    expect(Array.isArray(Object.getOwnPropertyDescriptor(first, 'shots')!.value)).toBe(true);
    for (let i = 1; i < project.lines.length; i++) {
      expect(typeof Object.getOwnPropertyDescriptor(project.lines[i]!, 'shots')!.get).toBe(
        'function',
      );
    }
  });

  it('lineShotCount and edit-aftermath helpers never materialize lazy line.shots', async () => {
    const { project, surveyData } = buildResult(makeEnvelope(25, 8), 0);
    shotMaterialization.count = 0;

    for (const line of project.lines) {
      expect(lineShotCount(line)).toBe(8);
    }
    for (const meta of surveyData.lines) {
      expect(lineShotCount(meta)).toBe(8);
    }

    const edit = await beforeSurveyEdit(project.lines);
    applyEditAftermath(undefined, project.lines, edit);
    expect(shotMaterialization.count).toBe(0);
    for (const s of project.lines) {
      expect(typeof Object.getOwnPropertyDescriptor(s, 'shots')!.get).toBe('function');
    }
  });

  it('surveyDataWithAdjustedCoords shares all buffers except stationCoords and validates length', () => {
    const { surveyData } = buildResult(makeEnvelope(4, 3), 0);
    const coords = new Float64Array(surveyData.stationCount * 3);
    coords.fill(42.5);
    const adjusted = surveyDataWithAdjustedCoords(surveyData, coords);

    expect(adjusted.shotIds).toBe(surveyData.shotIds);
    expect(adjusted.stationNames).toBe(surveyData.stationNames);
    expect(adjusted.stationFlags).toBe(surveyData.stationFlags);
    expect(adjusted.stationCoords).toBe(coords);
    expect(shotMaterialization.count).toBe(0);

    expect(() => surveyDataWithAdjustedCoords(surveyData, new Float64Array(3))).toThrow(RangeError);
  });

  it('materializing a lazy line preserves shot fields, comments, and credits from surveyData', () => {
    const env = makeEnvelope(2, 3);
    env.shot_comments = [[1, 'tight squeeze']];
    env.project_header.credit_people = [{ name: 'Alice' }];
    env.project_header.lines[0]!.credits = [{ surveyors: [0], explorers: [], date: '2026-04-01' }];
    const creditIdx = new Uint32Array(env.shot_count).fill(0xffffffff);
    creditIdx[1] = 0;
    env.shots_credit = new Uint8Array(creditIdx.buffer);

    const { project } = buildResult(env, 0);
    shotMaterialization.count = 0;

    const shots = project.lines[0]!.shots;
    expect(shotMaterialization.count).toBe(1);
    expect(shots).toHaveLength(3);
    expect(shots[1]!.id).toBe(2);
    expect(shots[1]!.length).toBe(2);
    expect(shots[1]!.comment).toBe('tight squeeze');
    expect(shots[1]!.credit).toEqual({
      surveyors: [{ name: 'Alice' }],
      explorers: [],
      date: '2026-04-01',
    });
    expect(shots[0]!.credit).toBeUndefined();
    // Second line remains unmaterialized.
    expect(typeof Object.getOwnPropertyDescriptor(project.lines[1]!, 'shots')!.get).toBe('function');
  });

  it('nearestReachableStationRef reads SoA columns directly without materializing lazy Station proxies', () => {
    const { surveyData, stations } = buildResult(makeEnvelope(4, 3), 0);
    // Wrap a proxy registered with `surveyData` that throws on any indexed element read
    // or iterator access, proving `nearestReachableStationRef` stays purely on typed arrays.
    let stationReads = 0;
    const guarded = new Proxy([] as Station[], {
      get(_t, prop) {
        if (prop === 'length') return surveyData.stationCount;
        if (prop === Symbol.iterator) {
          stationReads++;
          throw new Error('must not iterate lazy Station[]');
        }
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          stationReads++;
          throw new Error(`must not read lazy Station[${prop}]`);
        }
        return undefined;
      },
    });
    registerLazyStationArray(guarded, surveyData);

    const reachable = new Set(['2:1', '3:2']);
    const hidden = new Set([2]);
    // Station 3:2 is global index 2*4 + 2 = 10 -> coords (10, 10, -10).
    const picked = nearestReachableStationRef({ x: 9.8, y: 10.1 }, guarded, reachable, hidden);
    expect(picked).toEqual({ line_id: 3, station_index: 2 });
    expect(stationReads).toBe(0);

    // Matches the plain array result verbatim.
    const plain = Array.from({ length: stations.length }, (_, i) => getStation(surveyData, i));
    expect(nearestReachableStationRef({ x: 9.8, y: 10.1 }, plain, reachable, hidden)).toEqual(picked);
  });

  it('buildResult rejects truncated stations_flags, non-multiple byte buffers, and out-of-range line shot spans', () => {
    const badFlags = makeEnvelope(2, 3);
    badFlags.stations_flags = badFlags.stations_flags.subarray(0, badFlags.station_count - 1);
    expect(() => buildResult(badFlags, 0)).toThrow(/stations_flags length mismatch/);

    const badFloatLen = makeEnvelope(2, 3);
    badFloatLen.shots_floats = new Uint8Array(badFloatLen.shots_floats.byteLength - 1);
    expect(() => buildResult(badFloatLen, 0)).toThrow(/not a multiple of 4/);

    const badStationFloatLen = makeEnvelope(2, 3);
    badStationFloatLen.stations_floats = new Uint8Array(badStationFloatLen.stations_floats.byteLength - 2);
    expect(() => buildResult(badStationFloatLen, 0)).toThrow(/not a multiple of 8/);

    const badLineSpan = makeEnvelope(2, 3);
    badLineSpan.project_header.lines[1]!.shot_count = 99;
    expect(() => buildResult(badLineSpan, 0)).toThrow(/exceeds shot_count/);
  });
});

import type { Station } from '../types/project';
import {
  STATION_FLAG_IS_ZERO_DATUM,
  getStation,
} from '../types/survey-data';
import {
  findLineById,
  findPlainStationIndex,
  findStationGlobalIndex,
  getLineStationLookup,
  getPlainLineStationLookup,
  surveyDataOfStationArray,
} from '../types/survey-index';

export { findLineById };

/**
 * The station at `(lineId, stationIndex)` in a computed station list, or
 * `undefined` when the list has none there (a stale selection, a dangling
 * reference).
 *
 * Uses a WeakMap-cached `(line_id, station_index)` index scoped to the active
 * dataset:
 *   - For `lazyStationArray(data)`: O(1) lookup against `data`'s typed-array
 *     index, materializing only the single matching `Station` object.
 *   - For plain `Station[]` (e.g. `stationsAdjusted`, legacy IPC, or tests):
 *     O(1) lookup returning the existing `Station` reference.
 */
export function findStation<S extends Pick<Station, 'station_ref'>>(
  stations: readonly S[] | null | undefined,
  lineId: number | undefined,
  stationIndex: number | undefined,
): S | undefined {
  if (!stations || stations.length === 0 || lineId === undefined || stationIndex === undefined) {
    return undefined;
  }
  const data = surveyDataOfStationArray(stations);
  if (data) {
    const g = findStationGlobalIndex(data, lineId, stationIndex);
    return g === null ? undefined : (getStation(data, g) as unknown as S);
  }
  const idx = findPlainStationIndex(stations, lineId, stationIndex);
  return idx === null ? undefined : stations[idx];
}

/**
 * Whether `(lineId, stationIndex)` exists in `stations`, in O(1) amortized time
 * and without materializing a `Station` object when `stations` is a
 * `lazyStationArray`.
 */
export function hasStation(
  stations: readonly Pick<Station, 'station_ref'>[] | null | undefined,
  lineId: number | undefined,
  stationIndex: number | undefined,
): boolean {
  if (!stations || stations.length === 0 || lineId === undefined || stationIndex === undefined) {
    return false;
  }
  const data = surveyDataOfStationArray(stations);
  if (data) {
    return findStationGlobalIndex(data, lineId, stationIndex) !== null;
  }
  return findPlainStationIndex(stations, lineId, stationIndex) !== null;
}

/**
 * All stations belonging to `lineId`, in original array order.
 *
 * For `lazyStationArray(data)` this materializes only the stations of `lineId`
 * in O(lineStations) instead of scanning and materializing the entire survey.
 */
export function getStationsForLine(stations: readonly Station[], lineId: number): Station[] {
  if (stations.length === 0) return [];
  const data = surveyDataOfStationArray(stations);
  if (data) {
    const entry = getLineStationLookup(data, lineId);
    if (!entry) return [];
    if (entry.kind === 'range') {
      const out = new Array<Station>(entry.count);
      for (let i = 0; i < entry.count; i++) {
        out[i] = getStation(data, entry.start + i);
      }
      return out;
    }
    return entry.globals.map((g) => getStation(data, g));
  }
  const entry = getPlainLineStationLookup(stations, lineId);
  if (!entry) return [];
  if (entry.kind === 'range') {
    return stations.slice(entry.start, entry.start + entry.count);
  }
  return entry.globals.map((idx) => stations[idx]!);
}

/**
 * All stations belonging to any line in `lineIds`.
 *
 * Avoids scanning unrelated lines when `stations` is indexed.
 */
export function getStationsForLines(
  stations: readonly Station[],
  lineIds: ReadonlySet<number>,
): Station[] {
  if (stations.length === 0 || lineIds.size === 0) return [];
  const out: Station[] = [];
  for (const lineId of lineIds) {
    const lineStations = getStationsForLine(stations, lineId);
    for (let i = 0; i < lineStations.length; i++) {
      out.push(lineStations[i]!);
    }
  }
  return out;
}

/**
 * Min/max depth (`coordinates.z`) across all stations in `stations`.
 *
 * Reads `SurveyData.stationCoords` directly for `lazyStationArray` (zero
 * `Station` materializations, zero array allocations, no `Math.min(...spread)`
 * call-stack limit).
 */
export function getStationDepthRange(stations: readonly Station[]): {
  min: number;
  max: number;
  count: number;
} {
  const data = surveyDataOfStationArray(stations);
  if (data) {
    const count = data.stationCount;
    if (count === 0) return { min: 0, max: 0, count: 0 };
    const coords = data.stationCoords;
    let min = Infinity;
    let max = -Infinity;
    for (let i = 2; i < count * 3; i += 3) {
      const z = coords[i]!;
      if (z < min) min = z;
      if (z > max) max = z;
    }
    return { min, max, count };
  }
  const count = stations.length;
  if (count === 0) return { min: 0, max: 0, count: 0 };
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < count; i++) {
    const z = stations[i]!.coordinates.z;
    if (z < min) min = z;
    if (z > max) max = z;
  }
  return { min, max, count };
}

/**
 * Min/max depth (`coordinates.z`) and station count for one line `lineId`.
 *
 * For `lazyStationArray`, reads `SurveyData.stationCoords` directly for that
 * line's indexed range (O(lineStations), zero `Station` materializations).
 */
export function getLineDepthRange(
  stations: readonly Station[],
  lineId: number,
): { min: number; max: number; count: number } {
  if (stations.length === 0) return { min: 0, max: 0, count: 0 };
  const data = surveyDataOfStationArray(stations);
  if (data) {
    const entry = getLineStationLookup(data, lineId);
    if (!entry) return { min: 0, max: 0, count: 0 };
    const coords = data.stationCoords;
    let min = Infinity;
    let max = -Infinity;
    if (entry.kind === 'range') {
      for (let i = 0; i < entry.count; i++) {
        const z = coords[(entry.start + i) * 3 + 2]!;
        if (z < min) min = z;
        if (z > max) max = z;
      }
      return { min, max, count: entry.count };
    }
    const globals = entry.globals;
    for (let i = 0; i < globals.length; i++) {
      const z = coords[globals[i]! * 3 + 2]!;
      if (z < min) min = z;
      if (z > max) max = z;
    }
    return { min, max, count: globals.length };
  }
  const entry = getPlainLineStationLookup(stations, lineId);
  if (!entry) return { min: 0, max: 0, count: 0 };
  let min = Infinity;
  let max = -Infinity;
  if (entry.kind === 'range') {
    for (let i = 0; i < entry.count; i++) {
      const z = stations[entry.start + i]!.coordinates.z;
      if (z < min) min = z;
      if (z > max) max = z;
    }
    return { min, max, count: entry.count };
  }
  const globals = entry.globals;
  for (let i = 0; i < globals.length; i++) {
    const z = stations[globals[i]!]!.coordinates.z;
    if (z < min) min = z;
    if (z > max) max = z;
  }
  return { min, max, count: globals.length };
}

/**
 * Every zero-datum station in `stations`.
 *
 * For `lazyStationArray`, scans the compact `stationFlags` byte column and
 * materializes only the zero-datum stations instead of every station in the
 * survey.
 */
export function getZeroDatumStations<
  S extends Pick<Station, 'station_ref' | 'coordinates' | 'is_zero_datum'>,
>(stations: readonly S[]): S[] {
  if (stations.length === 0) return [];
  const data = surveyDataOfStationArray(stations);
  if (data) {
    const flags = data.stationFlags;
    const count = data.stationCount;
    const out: S[] = [];
    for (let g = 0; g < count; g++) {
      if ((flags[g]! & STATION_FLAG_IS_ZERO_DATUM) !== 0) {
        out.push(getStation(data, g) as unknown as S);
      }
    }
    return out;
  }
  const out: S[] = [];
  for (let i = 0; i < stations.length; i++) {
    const st = stations[i]!;
    if (st.is_zero_datum) out.push(st);
  }
  return out;
}

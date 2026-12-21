/**
 * WeakMap-scoped O(1) lookup indexes for `SurveyData`, `Station[]`, `Line[]`,
 * and `FrozenShotRef[]`.
 *
 * Every index is attached to the immutable backing array or typed array via a
 * `WeakMap`, so:
 *   - Switching projects, refreshing state, or toggling measured <-> adjusted
 *     geometry automatically scopes lookups to the active dataset.
 *   - Old datasets and their indexes are garbage-collected together with zero
 *     manual invalidation or stale-cache hazard.
 *   - `lazyStationArray(data)` views register their backing `SurveyData`, so
 *     single-station lookups (`findStation`, `hasStation`), per-line slices
 *     (`getStationsForLine`, `getLineDepthRange`), depth extrema
 *     (`getStationDepthRange`), and zero-datum scans (`getZeroDatumStations`)
 *     avoid materializing unrelated `Station` objects through the lazy proxy.
 */

import type { Station } from './ipc/Station';
import type { FrozenShotRef } from './ipc/FrozenShotRef';
import type { SurveyData } from './survey-data';

/** Minimal `SurveyData` slice needed for `(line_id, station_index)` indexing. */
export type StationRefColumns = Pick<
  SurveyData,
  'stationCount' | 'stationLineIds' | 'stationIndices'
>;

/** Minimal `SurveyData` slice needed for `(line_id, shot_id)` indexing. */
export type ShotIdColumns = Pick<SurveyData, 'lines' | 'shotIds'>;

/**
 * Per-line station index entry.
 *
 * Most surveys store each line's stations contiguously in `0..count-1` order;
 * the `'range'` variant records just `{ start, count }` (zero per-station map
 * entries). Any line that starts non-zero, has gaps, is out of order, or is
 * split across non-contiguous ranges promotes transparently to `'map'`, keeping
 * first-match lookup parity with `Array.prototype.find` and original-order
 * iteration in `globals`.
 */
export type LineStationLookup =
  | { readonly kind: 'range'; start: number; count: number }
  | { readonly kind: 'map'; readonly byIndex: Map<number, number>; readonly globals: number[] };

interface SurveyStationRefIndex {
  readonly indices: Uint32Array;
  readonly stationCount: number;
  readonly byLine: Map<number, LineStationLookup>;
}

interface PlainStationRefIndex {
  readonly length: number;
  readonly byLine: Map<number, LineStationLookup>;
}

interface LineByIdEntry<T extends { id: number }> {
  readonly length: number;
  readonly byId: Map<number, T>;
}

interface LineShotIndexEntry {
  readonly shotOffset: number;
  readonly shotCount: number;
  readonly byShotId: Map<number, number>;
}

/** `lazyStationArray(data)` -> backing `SurveyData`. */
const lazyStationDataMap = new WeakMap<readonly Station[], SurveyData>();

/** `data.stationLineIds` -> station ref index for that `SurveyData`. */
const surveyRefIndexCache = new WeakMap<Uint32Array, SurveyStationRefIndex>();

/** Plain `Station[]` (e.g. `stationsAdjusted` or legacy IPC arrays) -> ref index. */
const plainStationIndexCache = new WeakMap<readonly Pick<Station, 'station_ref'>[], PlainStationRefIndex>();

/** `lines` (`Line[]` or `LineMetadata[]`) -> `id -> line` map. */
const lineByIdCache = new WeakMap<readonly { id: number }[], LineByIdEntry<{ id: number }>>();

/** `data.shotIds` -> per-line `shotId -> globalIndex` maps (built lazily for large lines). */
const shotIdIndexCache = new WeakMap<Uint32Array, Map<number, LineShotIndexEntry>>();

/** `frozenShots` -> `lineId -> Set<shotIndex>` for O(1) `isShotFrozen`. */
const frozenShotIndexCache = new WeakMap<readonly FrozenShotRef[], { length: number; byLine: Map<number, Set<number>> }>();

/** Arrays at or below this length scan linearly without allocating a Map. */
const SMALL_ARRAY_SCAN_LIMIT = 16;
/** Lines at or below this shot count scan `shotIds` linearly without allocating a Map. */
const SMALL_LINE_SHOT_SCAN_LIMIT = 32;

/** Register a `lazyStationArray` proxy with its backing `SurveyData`. */
export function registerLazyStationArray(view: readonly Station[], data: SurveyData): void {
  lazyStationDataMap.set(view, data);
}

/** Return the backing `SurveyData` if `stations` was created by `lazyStationArray`, else `null`. */
export function surveyDataOfStationArray(
  stations: readonly Pick<Station, 'station_ref'>[] | null | undefined,
): SurveyData | null {
  if (!stations) return null;
  return lazyStationDataMap.get(stations as readonly Station[]) ?? null;
}

function addToLineIndex(
  byLine: Map<number, LineStationLookup>,
  lineId: number,
  stationIndex: number,
  globalIndex: number,
): void {
  const entry = byLine.get(lineId);
  if (entry === undefined) {
    if (stationIndex === 0) {
      byLine.set(lineId, { kind: 'range', start: globalIndex, count: 1 });
    } else {
      const byIndex = new Map<number, number>();
      byIndex.set(stationIndex, globalIndex);
      byLine.set(lineId, { kind: 'map', byIndex, globals: [globalIndex] });
    }
    return;
  }
  if (entry.kind === 'range') {
    if (globalIndex === entry.start + entry.count && stationIndex === entry.count) {
      entry.count++;
      return;
    }
    const byIndex = new Map<number, number>();
    const globals: number[] = [];
    for (let k = 0; k < entry.count; k++) {
      const prevG = entry.start + k;
      byIndex.set(k, prevG);
      globals.push(prevG);
    }
    if (!byIndex.has(stationIndex)) byIndex.set(stationIndex, globalIndex);
    globals.push(globalIndex);
    byLine.set(lineId, { kind: 'map', byIndex, globals });
    return;
  }
  if (!entry.byIndex.has(stationIndex)) {
    entry.byIndex.set(stationIndex, globalIndex);
  }
  entry.globals.push(globalIndex);
}

function lookupInLineEntry(entry: LineStationLookup | undefined, stationIndex: number): number | null {
  if (!entry) return null;
  if (!Number.isInteger(stationIndex) || stationIndex < 0) return null;
  if (entry.kind === 'range') {
    return stationIndex < entry.count ? entry.start + stationIndex : null;
  }
  return entry.byIndex.get(stationIndex) ?? null;
}

function getSurveyStationRefIndex(data: StationRefColumns): SurveyStationRefIndex {
  const cached = surveyRefIndexCache.get(data.stationLineIds);
  if (
    cached &&
    cached.indices === data.stationIndices &&
    cached.stationCount === data.stationCount
  ) {
    return cached;
  }
  const byLine = new Map<number, LineStationLookup>();
  const lineIds = data.stationLineIds;
  const indices = data.stationIndices;
  const count = Math.min(data.stationCount, lineIds.length, indices.length);
  for (let g = 0; g < count; g++) {
    addToLineIndex(byLine, lineIds[g]!, indices[g]!, g);
  }
  const built: SurveyStationRefIndex = {
    indices,
    stationCount: data.stationCount,
    byLine,
  };
  surveyRefIndexCache.set(lineIds, built);
  return built;
}

function buildPlainStationIndex(
  stations: readonly Pick<Station, 'station_ref'>[],
): PlainStationRefIndex {
  const byLine = new Map<number, LineStationLookup>();
  for (let i = 0; i < stations.length; i++) {
    const ref = stations[i]!.station_ref;
    addToLineIndex(byLine, ref.line_id, ref.station_index, i);
  }
  const built: PlainStationRefIndex = { length: stations.length, byLine };
  plainStationIndexCache.set(stations, built);
  return built;
}

function getPlainStationIndex(
  stations: readonly Pick<Station, 'station_ref'>[],
): PlainStationRefIndex {
  const cached = plainStationIndexCache.get(stations);
  if (cached && cached.length === stations.length) return cached;
  return buildPlainStationIndex(stations);
}

/**
 * Find a station's global index in `data` by `(lineId, stationIndex)` in O(1)
 * amortized time using a WeakMap-cached index scoped to `data`.
 */
export function findStationGlobalIndex(
  data: StationRefColumns,
  lineId: number,
  stationIndex: number,
): number | null {
  if (data.stationCount === 0) return null;
  if (!Number.isInteger(lineId) || !Number.isInteger(stationIndex) || stationIndex < 0) {
    return null;
  }
  const entry = getSurveyStationRefIndex(data).byLine.get(lineId);
  return lookupInLineEntry(entry, stationIndex);
}

/**
 * Return the per-line station lookup entry for `lineId` in `data`, or
 * `undefined` when the line has no stations.
 */
export function getLineStationLookup(
  data: StationRefColumns,
  lineId: number,
): LineStationLookup | undefined {
  if (data.stationCount === 0) return undefined;
  return getSurveyStationRefIndex(data).byLine.get(lineId);
}

/**
 * Find a line (or `LineMetadata`) by `lineId` in O(1) amortized time using a
 * WeakMap-cached index scoped to the `lines` array.
 */
export function findLineById<T extends { id: number }>(
  lines: readonly T[] | null | undefined,
  lineId: number | undefined,
): T | undefined {
  if (!lines || lines.length === 0 || lineId === undefined) return undefined;
  if (lines.length <= SMALL_ARRAY_SCAN_LIMIT) {
    for (let i = 0; i < lines.length; i++) {
      if (lines[i]!.id === lineId) return lines[i]!;
    }
    return undefined;
  }
  let cached = lineByIdCache.get(lines) as LineByIdEntry<T> | undefined;
  if (!cached || cached.length !== lines.length) {
    const byId = new Map<number, T>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!byId.has(line.id)) byId.set(line.id, line);
    }
    cached = { length: lines.length, byId };
    lineByIdCache.set(lines, cached);
  }
  const hit = cached.byId.get(lineId);
  if (hit !== undefined && hit.id === lineId) return hit;
  if (hit !== undefined) {
    // Hit-only sanity guard for immutable-array contract (rebuilds on stale hit).
    const byId = new Map<number, T>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (!byId.has(line.id)) byId.set(line.id, line);
    }
    const rebuilt: LineByIdEntry<T> = { length: lines.length, byId };
    lineByIdCache.set(lines, rebuilt);
    return byId.get(lineId);
  }
  return undefined;
}

/**
 * Look up a shot's global index in `data` by `(lineId, shotId)`.
 *
 * Uses the cached line index to find the line's `[shotOffset, shotOffset + shotCount)`
 * slice in O(1). Small lines scan `shotIds` linearly without allocating; larger
 * lines lazily cache a per-line `Map<shotId, globalIndex>` scoped to `data.shotIds`.
 */
export function findShotGlobalIndex(
  data: ShotIdColumns,
  lineId: number,
  shotId: number,
): number | null {
  if (!Number.isInteger(shotId)) return null;
  const sec = findLineById(data.lines, lineId);
  if (!sec || !Number.isInteger(sec.shotCount) || sec.shotCount <= 0) return null;
  const start = sec.shotOffset;
  if (!Number.isInteger(start) || start < 0 || start >= data.shotIds.length) return null;
  const end = Math.min(data.shotIds.length, start + sec.shotCount);
  const effectiveCount = end - start;
  if (effectiveCount <= 0) return null;
  if (effectiveCount <= SMALL_LINE_SHOT_SCAN_LIMIT) {
    for (let i = start; i < end; i++) {
      if (data.shotIds[i] === shotId) return i;
    }
    return null;
  }
  let perLine = shotIdIndexCache.get(data.shotIds);
  if (!perLine) {
    perLine = new Map<number, LineShotIndexEntry>();
    shotIdIndexCache.set(data.shotIds, perLine);
  }
  let entry = perLine.get(lineId);
  if (!entry || entry.shotOffset !== start || entry.shotCount !== effectiveCount) {
    const byShotId = new Map<number, number>();
    for (let i = start; i < end; i++) {
      const id = data.shotIds[i]!;
      if (!byShotId.has(id)) byShotId.set(id, i);
    }
    entry = { shotOffset: start, shotCount: effectiveCount, byShotId };
    perLine.set(lineId, entry);
  }
  return entry.byShotId.get(shotId) ?? null;
}

/**
 * Find the 0-based shot index of `shotId` in `lineId` within `data`, or `null`.
 */
export function findShotIndexInSurvey(
  data: ShotIdColumns,
  lineId: number,
  shotId: number,
): number | null {
  const sec = findLineById(data.lines, lineId);
  if (!sec || sec.shotCount === 0) return null;
  const globalIndex = findShotGlobalIndex(data, lineId, shotId);
  return globalIndex === null ? null : globalIndex - sec.shotOffset;
}

/**
 * Find the index of `(lineId, stationIndex)` in a plain (non-lazy) station
 * array, using a WeakMap-cached index for arrays above `SMALL_ARRAY_SCAN_LIMIT`.
 */
export function findPlainStationIndex(
  stations: readonly Pick<Station, 'station_ref'>[],
  lineId: number,
  stationIndex: number,
): number | null {
  if (stations.length === 0) return null;
  if (!Number.isInteger(lineId) || !Number.isInteger(stationIndex) || stationIndex < 0) {
    return null;
  }
  if (stations.length <= SMALL_ARRAY_SCAN_LIMIT) {
    for (let i = 0; i < stations.length; i++) {
      const ref = stations[i]!.station_ref;
      if (ref.line_id === lineId && ref.station_index === stationIndex) return i;
    }
    return null;
  }
  const index = getPlainStationIndex(stations);
  const idx = lookupInLineEntry(index.byLine.get(lineId), stationIndex);
  if (idx !== null) {
    const candidate = stations[idx];
    if (
      candidate &&
      candidate.station_ref.line_id === lineId &&
      candidate.station_ref.station_index === stationIndex
    ) {
      return idx;
    }
    // Hit-only sanity guard for immutable-array contract (rebuilds on stale hit).
    const rebuilt = buildPlainStationIndex(stations);
    return lookupInLineEntry(rebuilt.byLine.get(lineId), stationIndex);
  }
  return null;
}

/**
 * Return the per-line index entry for a plain (non-lazy) station array.
 */
export function getPlainLineStationLookup(
  stations: readonly Pick<Station, 'station_ref'>[],
  lineId: number,
): LineStationLookup | undefined {
  if (stations.length === 0) return undefined;
  return getPlainStationIndex(stations).byLine.get(lineId);
}

/**
 * Check whether `(lineId, shotIndex)` is in `frozenShots` in O(1) amortized
 * time using a WeakMap-cached index scoped to `frozenShots`.
 */
export function isFrozenShotInList(
  frozenShots: readonly FrozenShotRef[],
  lineId: number,
  shotIndex: number,
): boolean {
  if (frozenShots.length === 0) return false;
  if (frozenShots.length <= SMALL_ARRAY_SCAN_LIMIT) {
    for (let i = 0; i < frozenShots.length; i++) {
      const f = frozenShots[i]!;
      if (f.line_id === lineId && f.shot_index === shotIndex) return true;
    }
    return false;
  }
  let cached = frozenShotIndexCache.get(frozenShots);
  if (!cached || cached.length !== frozenShots.length) {
    const byLine = new Map<number, Set<number>>();
    for (let i = 0; i < frozenShots.length; i++) {
      const f = frozenShots[i]!;
      let set = byLine.get(f.line_id);
      if (!set) {
        set = new Set<number>();
        byLine.set(f.line_id, set);
      }
      set.add(f.shot_index);
    }
    cached = { length: frozenShots.length, byLine };
    frozenShotIndexCache.set(frozenShots, cached);
  }
  return cached.byLine.get(lineId)?.has(shotIndex) ?? false;
}

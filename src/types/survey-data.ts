/**
 * Struct-of-Arrays representation of a survey's bulk numeric data.
 *
 * Background: the legacy in-memory shape is `Project.lines[].shots[]`
 * (75k+ JS `Shot` objects across 14k+ `Line` arrays) plus a parallel
 * `Station[]` (89k+ `Station` objects). Each object has 5-16 named
 * fields and JSC's IsoHeap commits a per-class slab that doesn't
 * decommit on close. After loading 92.stalx once the WebProcess ends
 * up with ~2 GB of committed but-mostly-empty slabs that won't return
 * to the OS without external pressure.
 *
 * This module defines a flat typed-array layout (`SurveyData`) and
 * thin accessor helpers (`getShot`, `getStation`) that materialize a
 * legacy-shape object on demand. The intent:
 *
 *   - In-store representation: ~6 typed arrays + small sparse Maps.
 *     One bmalloc large-block per array. No per-class slabs.
 *   - Consumer representation: still `Shot` / `Station` objects, but
 *     created on access. DataTable/DetailPanel only materialize the
 *     ~100 rows/items they actually display.
 *
 * Field correspondence between SurveyData and the existing IPC types
 * (`Shot`, `Station`) is intentionally one-to-one so the migration is
 * mechanical: anywhere a consumer reads `shot.azimuth_in`, after the
 * migration it reads `data.shotAzimuthIn[i]` directly, or - if it
 * needs an object - calls `getShot(data, i)`.
 */

import type { Shot } from './ipc/Shot';
import type { ShotKind } from './ipc/ShotKind';
import type { Station } from './ipc/Station';
import type { StationRef } from './ipc/StationRef';
import type { ArchivedStation } from './ipc/ArchivedStation';
import type { ShownSlot } from './ipc/ShownSlot';
import type { DatumRole } from './ipc/DatumRole';
import type { ClosureRef } from './ipc/ClosureRef';
import type { GpsCoordinates } from './ipc/GpsCoordinates';
import type { AzimuthReference } from './ipc/AzimuthReference';
import type { SurveyDirection } from './ipc/SurveyDirection';
import { displayStationName } from '../utils/formatters';
import { f32 } from '../utils/f32';
import {
  findShotGlobalIndex,
  findStationGlobalIndex,
  registerLazyStationArray,
} from './survey-index';
export { findShotGlobalIndex, findStationGlobalIndex };

/** Line metadata kept as small structured objects. ~14k items for
 *  92.stalx; total memory is tiny compared to the shot payload. The
 *  `shots[]` array is *gone* - shots live in `SurveyData` keyed by
 *  global index and looked up via `shotOffset` + `shotCount`.
 *
 *  Field names match the IPC `Line` shape minus `shots`. */
export interface LineMetadata {
  id: number;
  name: string | null;
  color: string;
  direction: SurveyDirection;
  quality: number;
  next_shot_id: number;
  /** This line's north reference (#438); `null` inherits the project's. */
  azimuth_reference?: AzimuthReference | null;
  /** Offset into the flat shot arrays where this line's shots start. */
  shotOffset: number;
  /** Number of shots in this line (== line.shots.length pre-SoA). */
  shotCount: number;
}

/** Flat struct-of-arrays layout for shots + stations. All numeric
 *  fields live in typed arrays. Sparse / variable fields live in
 *  `Map`s keyed by global index. */
export interface SurveyData {
  // ─── Lines ──────────────────────────────────────────────────────
  /** Lines in declaration order. Each entry's `shotOffset` /
   *  `shotCount` index into the flat shot arrays below. */
  lines: LineMetadata[];

  // ─── Shots (flat, one slot per shot) ───────────────────────────────
  /** Number of shots == length of each shot* array divided by stride. */
  shotCount: number;
  /** Shot.id per global shot index.
   *
   *  UNSIGNED (#555). Rust mints shot ids as
   *  `line_id * 100_000 + sequence_order` in `u32`, so a project with a
   *  high line id reaches ids past 2^31 (line 21_474 already does).
   *  An `Int32Array` wrapped those to negative numbers here while every other
   *  representation of the same id - `line.shots[j].id` off the lazy
   *  materializer, `ProjectWarning.shotId`, the map's feature ids - stayed
   *  unsigned, so the two sides silently stopped matching. */
  shotIds: Uint32Array;
  /** Line id per global shot index. Redundant with the line
   *  metadata's shotOffset+shotCount but lets a consumer go from
   *  shot index → line id without a binary search.
   *
   *  Unsigned for the same reason as `shotIds`: line ids are `u32` on the
   *  wire and nothing here ever stores a negative sentinel. */
  shotLineIds: Uint32Array;
  shotAzimuthIn: Float32Array;
  shotAzimuthOut: Float32Array;
  shotLength: Float32Array;
  shotDepthIn: Float32Array;
  shotDepthOut: Float32Array;
  /** `NaN` represents `null` (Shot.pitch_in is `number | null`). */
  shotPitchIn: Float32Array;
  shotPitchOut: Float32Array;
  shotLeft: Float32Array;
  shotRight: Float32Array;
  shotUp: Float32Array;
  shotDown: Float32Array;
  shotTemperature: Float32Array;
  /** Bits 0-1: `ShotKind` discriminant. Room to grow (e.g. has_comment cache bit). */
  shotFlags: Uint8Array;
  /** `-1` represents `null` for the IPC's optional marker_index. */
  shotMarkerIndex: Int32Array;
  /** Sparse map of shot global index → comment string. Only shots
   *  that actually have a comment are in the map (most don't). */
  shotComments: Map<number, string>;

  // ─── Stations (flat, one slot per station) ─────────────────────────
  stationCount: number;
  /** Line id per global station index. Unsigned (#555): `u32` on the wire,
   *  no negative sentinel is ever stored, and it is compared/keyed against
   *  line ids that come from unsigned sources. */
  stationLineIds: Uint32Array;
  stationIndices: Uint32Array;
  /** Stride-3 flat coordinates: [x0,y0,z0, x1,y1,z1, …]. */
  stationCoords: Float64Array;
  /** Bit 0: is_zero_datum. */
  stationFlags: Uint8Array;
  /** Sparse extras keyed by global station index. */
  stationGps: Map<number, GpsCoordinates>;
  stationMergedWith: Map<number, StationRef[]>;
  stationClosuresWith: Map<number, ClosureRef[]>;
  stationComments: Map<number, string>;
  /** Station names, unique within their line (e.g. `"17"`, `"4a"`, or the
   *  MNemo station number of a DMP import). Every station of a loaded project
   *  has one, so the map is dense; keyed by global station index. */
  stationNames: Map<number, string>;
  /** The node's Station ID per global station index (dense): what every
   *  grouping, command, move, datum and selection keys on. A display of the
   *  Station ID reads the shown one (`stationShown`, RS 6). */
  stationIds: Uint32Array;
  /** The stations merges archived in a node (its records, RS 3, oldest
   *  first), on every slot of it; sparse, only stations that have some. */
  stationArchived: Map<number, ArchivedStation[]>;
  /** How a foreign slot or a loop end shows its node (RS 6): the Station ID
   *  shown, its home line and whether it is a loop end; sparse, absent on every
   *  slot that shows its node's own identity natively. */
  stationShown: Map<number, ShownSlot>;
}

/**
 * Global counter of lazy `line.shots` materializations.
 *
 * The binary loader installs a per-line lazy `shots` getter that
 * materializes ~250 B `Shot` objects on first read. The whole point of the
 * SoA layout is that the *load / first-render* path never triggers those
 * getters for the whole project (75k+ objects). This counter lets a test or
 * the E2E harness assert that: after a settled load it must stay 0 (a single
 * line opened by the user afterwards is fine and expected to be nonzero).
 *
 * Held in a mutable object so the value can be read live (a primitive export
 * would snapshot). `main.tsx` exposes it on `window.__shotMaterializations`
 * in E2E builds.
 */
export const shotMaterialization = { count: 0 };

/** Increment the lazy-materialization counter. Called by the binary loader's
 *  `line.shots` getter on first access. Cheap enough to run unconditionally. */
export function noteShotMaterialization(): void {
  shotMaterialization.count++;
}

const lazyLineShotCounts = new WeakMap<object, number>();

/**
 * Register the shot count of a line whose `shots` property is a lazy getter.
 * Callers that only need a line's shot count (e.g. edit aftermath, station
 * detail navigation) read it via {@link lineShotCount} without triggering the
 * lazy `line.shots` materializer.
 */
export function noteLazyLineShotCount(line: object, shotCount: number): void {
  lazyLineShotCounts.set(line, shotCount);
}

/**
 * Read a line's shot count without materializing a binary-loaded lazy
 * `line.shots` getter. Accepts either a `LineMetadata` (`shotCount`) or a
 * `Line` (`shots`).
 */
export function lineShotCount(
  line: Pick<LineMetadata, 'shotCount'> | { shots: readonly unknown[] },
): number {
  if ('shotCount' in line && typeof line.shotCount === 'number') {
    return line.shotCount;
  }
  const descriptor = Object.getOwnPropertyDescriptor(line, 'shots');
  if (descriptor && typeof descriptor.get === 'function') {
    const known = lazyLineShotCounts.get(line);
    if (known !== undefined) return known;
  }
  return (line as { shots: readonly unknown[] }).shots.length;
}

/** Sentinel: `Int32Array`'s representation of "the marker_index is null". */
export const SHOT_MARKER_NULL = -1;
/**
 * Mask for the `ShotKind` discriminant packed into bits 0-1 of `shotFlags`
 * (#27). Values match Rust's `ShotKind::as_u8`: 0 Normal, 1 Jump, 2 Reference.
 * Before #27 bit 0 alone meant `is_reference`.
 */
export const SHOT_FLAG_KIND_MASK = 0b11;

/** Ordered so the index equals the wire discriminant. */
const SHOT_KINDS: readonly ShotKind[] = ['Normal', 'Jump', 'Reference'];

/**
 * Decode the 2-bit discriminant in a `shotFlags` byte. An unrecognised value
 * (only `3` is reachable through the 2-bit mask) degrades to `'Reference'`
 * rather than throwing, mirroring Rust's `ShotKind::from_u8`: a corrupt byte
 * should not break a whole project load, but it must not produce a SWIMMABLE
 * leg either. `Normal` would be the unsafe reading - it enters gas, penetration
 * and the ruler at normal cost; `Reference` can only ever shrink a route (#27).
 */
export function shotKindFromFlags(flags: number): ShotKind {
  return SHOT_KINDS[flags & SHOT_FLAG_KIND_MASK] ?? 'Reference';
}

/** Encode a `ShotKind` into the low 2 bits of a `shotFlags` byte. */
export function shotKindToFlags(kind: ShotKind): number {
  const index = SHOT_KINDS.indexOf(kind);
  return index < 0 ? 0 : index;
}

/** True for the two virtual kinds. Mirrors Rust's `ShotKind::is_virtual`. */
export function isVirtualKind(kind: ShotKind): boolean {
  return kind !== 'Normal';
}

/**
 * Rank of a station from the kinds of shot that touch it, as the station kind
 * mask encodes them (0 = a Normal shot touches it, bit 1 = a Jump, bit 2 = a
 * Reference; 3 is also the no-legs default): 0 real, 1 jump, 2 reference. A
 * station on both a Jump and a Reference ranks as a jump.
 *
 * Where the markers of several lines coincide (a jump or reference line
 * tied in at a real station), the better rank is drawn on top and takes the
 * click. The same ranks order the map's label declutter (`labelVirtualRank`).
 */
export function stationKindRank(mask: number): 0 | 1 | 2 {
  if (mask === 0) return 0;
  return (mask & 1) !== 0 ? 1 : 2;
}
/** Bit position of the `is_zero_datum` flag in `stationFlags`. */
export const STATION_FLAG_IS_ZERO_DATUM = 0b01;
/** Set, beside {@link STATION_FLAG_IS_ZERO_DATUM}, on a zero datum whose role is
 *  a GPS fix (#741): it does not place its piece, so the map draws it hollow. */
export const STATION_FLAG_IS_GPS_FIX = 0b10;

/** Convert a `Float32Array` slot back to `number | null`, using NaN as
 *  the null sentinel - matches the encoding in `loadProjectBinary.ts`. */
export function nanToNull(v: number): number | null {
  return Number.isNaN(v) ? null : v;
}

/**
 * Materialize a single `Shot` from a `SurveyData` at the given global
 * shot index (0-based across all lines). Cheap (one object alloc,
 * ~250 B) but call it sparingly - calling for every shot in a 75k
 * project undoes the point of the SoA layout. Use raw typed-array
 * field access (`data.shotAzimuthIn[i]`) in hot iteration paths.
 *
 * Throws if the index is out of range (defensive; would otherwise
 * silently return NaN'd / -1'd nonsense).
 */
export function getShot(data: SurveyData, globalIndex: number): Shot {
  if (globalIndex < 0 || globalIndex >= data.shotCount) {
    throw new RangeError(`shot index ${globalIndex} out of range (0..${data.shotCount})`);
  }
  return {
    id: data.shotIds[globalIndex]!,
    azimuth_in: f32(data.shotAzimuthIn[globalIndex]!),
    azimuth_out: f32(data.shotAzimuthOut[globalIndex]!),
    length: f32(data.shotLength[globalIndex]!),
    depth_in: f32(data.shotDepthIn[globalIndex]!),
    depth_out: f32(data.shotDepthOut[globalIndex]!),
    pitch_in: nanToNull(f32(data.shotPitchIn[globalIndex]!)),
    pitch_out: nanToNull(f32(data.shotPitchOut[globalIndex]!)),
    left: nanToNull(f32(data.shotLeft[globalIndex]!)),
    right: nanToNull(f32(data.shotRight[globalIndex]!)),
    up: nanToNull(f32(data.shotUp[globalIndex]!)),
    down: nanToNull(f32(data.shotDown[globalIndex]!)),
    comment: data.shotComments.get(globalIndex) ?? null,
    kind: shotKindFromFlags(data.shotFlags[globalIndex]!),
    marker_index: data.shotMarkerIndex[globalIndex] === SHOT_MARKER_NULL
      ? null
      : data.shotMarkerIndex[globalIndex]!,
    temperature: nanToNull(f32(data.shotTemperature[globalIndex]!)),
  };
}

/**
 * Materialize a single `Station` from a `SurveyData` at the given
 * global station index.
 */
export function getStation(data: SurveyData, globalIndex: number): Station {
  if (globalIndex < 0 || globalIndex >= data.stationCount) {
    throw new RangeError(`station index ${globalIndex} out of range (0..${data.stationCount})`);
  }
  const lineId = data.stationLineIds[globalIndex]!;
  const stationIndex = data.stationIndices[globalIndex]!;
  const coordBase = globalIndex * 3;
  const station: Station = {
    station_ref: {
      line_id: lineId,
      station_index: stationIndex,
    },
    coordinates: {
      x: data.stationCoords[coordBase]!,
      y: data.stationCoords[coordBase + 1]!,
      z: data.stationCoords[coordBase + 2]!,
    },
    is_zero_datum: (data.stationFlags[globalIndex]! & STATION_FLAG_IS_ZERO_DATUM) !== 0,
    gps_coordinates: data.stationGps.get(globalIndex) ?? null,
    merged_with: data.stationMergedWith.get(globalIndex) ?? [],
    id: data.stationIds[globalIndex] ?? 0,
    name: '',
  };
  // `closures_with` is optional on the wire and the sparse map only holds
  // non-empty lists, so materialize the absence rather than an empty array -
  // same rule as `comment` below, and the same shape `get_project_state` sends
  // (#441). Every consumer already guards.
  const closures = data.stationClosuresWith.get(globalIndex);
  if (closures !== undefined) station.closures_with = closures;
  const cmt = data.stationComments.get(globalIndex);
  if (cmt !== undefined) station.comment = cmt;
  station.name = data.stationNames.get(globalIndex) ?? '';
  const archived = data.stationArchived.get(globalIndex);
  if (archived !== undefined) station.archived = archived;
  const shown = data.stationShown.get(globalIndex);
  if (shown !== undefined) station.shown = shown;
  return station;
}

/** {@link hasStationNames} per names map: a SurveyData's map is replaced, never
 *  mutated, when the project changes, so the answer is computed once per map. */
const showableNamesCache = new WeakMap<Map<number, string>, boolean>();

/**
 * Whether any station has a name that would be drawn as a label: non-empty
 * once control and bidi characters are stripped and it is trimmed - the rule
 * the map label and the image export apply. Every station of a loaded project
 * has a name (SPEC 4.1), so this holds for any project with stations; the
 * Display menu and the export still offer the "Station names" labels only when
 * it does, because otherwise they would label nothing (an empty project).
 */
export function hasStationNames(data: Pick<SurveyData, 'stationNames'> | null | undefined): boolean {
  const names = data?.stationNames;
  if (!names || names.size === 0) return false;
  let cached = showableNamesCache.get(names);
  if (cached === undefined) {
    cached = false;
    for (const name of names.values()) {
      if (displayStationName(name).trim() !== '') {
        cached = true;
        break;
      }
    }
    showableNamesCache.set(names, cached);
  }
  return cached;
}

/**
 * `data` with {@link STATION_FLAG_IS_GPS_FIX} set on every slot of every
 * station whose wire datum is a GPS fix (propagated across `stationMergedWith`
 * unless the merged station also holds a `Placement` datum, so a sibling slot
 * drawn later cannot paint a solid dot or plain stroke over the GPS-fix ring).
 * The role is the backend's (`ZeroDatum.role`); this only finds the stations.
 * Returns `data` itself when no flag changes, else a copy with its own
 * `stationFlags`, so a renderer keyed on identity sees it.
 */
export function withGpsFixFlags(
  data: SurveyData,
  zeroDatums: ReadonlyArray<{ station_ref: StationRef; role: DatumRole }>,
): SurveyData {
  // Build undirected adjacency over the sparse merged-slot map only when both
  // datums and merges exist, so asymmetric merge maps cannot let a GpsFix cross
  // into (or overwrite) a Placement datum's junction.
  let mergeAdj: Map<number, number[]> | null = null;
  if (zeroDatums.length > 0 && data.stationMergedWith.size > 0) {
    mergeAdj = new Map();
    for (const [g, peers] of data.stationMergedWith) {
      for (const peer of peers) {
        const mg = findStationGlobalIndex(data, peer.line_id, peer.station_index);
        if (mg === null || mg === g) continue;
        let la = mergeAdj.get(g);
        if (!la) {
          la = [];
          mergeAdj.set(g, la);
        }
        la.push(mg);
        let lb = mergeAdj.get(mg);
        if (!lb) {
          lb = [];
          mergeAdj.set(mg, lb);
        }
        lb.push(g);
      }
    }
  }
  const expandMerged = (seed: number, into: Set<number>) => {
    if (into.has(seed)) return;
    into.add(seed);
    if (!mergeAdj) return;
    const stack = [seed];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const mg of mergeAdj.get(cur) ?? []) {
        if (!into.has(mg)) {
          into.add(mg);
          stack.push(mg);
        }
      }
    }
  };
  const placements = new Set<number>();
  for (const zd of zeroDatums) {
    if (zd.role !== 'Placement') continue;
    const g = findStationGlobalIndex(data, zd.station_ref.line_id, zd.station_ref.station_index);
    if (g !== null) expandMerged(g, placements);
  }
  const fixes = new Set<number>();
  for (const zd of zeroDatums) {
    if (zd.role !== 'GpsFix') continue;
    const g = findStationGlobalIndex(data, zd.station_ref.line_id, zd.station_ref.station_index);
    if (g !== null && !placements.has(g)) expandMerged(g, fixes);
  }
  const srcFlags = data.stationFlags;
  const count = data.stationCount;
  let flags: Uint8Array | null = null;
  // Clear stale GPS-fix bits without consulting `fixes` on unflagged slots.
  for (let g = 0; g < count; g++) {
    const current = srcFlags[g]!;
    if ((current & STATION_FLAG_IS_GPS_FIX) !== 0 && !fixes.has(g)) {
      flags ??= srcFlags.slice();
      flags[g] = current & ~STATION_FLAG_IS_GPS_FIX;
    }
  }
  // Set GPS-fix bits directly on the matched stations (O(|fixes|)).
  for (const g of fixes) {
    const current = (flags ?? srcFlags)[g]!;
    if ((current & STATION_FLAG_IS_GPS_FIX) === 0) {
      flags ??= srcFlags.slice();
      flags[g] = current | STATION_FLAG_IS_GPS_FIX;
    }
  }
  return flags ? { ...data, stationFlags: flags } : data;
}

/**
 * Build a read-only, lazily-materialized `Station[]` view over a
 * `SurveyData`.
 *
 * Numeric index access (`view[i]`) calls `getStation(data, i)`, `.length`
 * reports `data.stationCount`, and the standard read-only `Array` methods
 * (`find`, `filter`, `map`, `some`, `forEach`, `slice`, `for…of`,
 * `entries`) work because they read `length` and indices back through the
 * proxy traps. `Array.isArray(view)` is `true` (the proxy target is a real
 * array), so array-producing methods (`map`/`filter`/`slice`) return real
 * arrays.
 *
 * Memory intent: no `Station` object is retained. Each index access
 * materializes a fresh object, so a full pass (e.g. fit-to-bounds)
 * produces garbage-collectable temporaries instead of a persistent
 * ~89 k-object array that duplicates `stationCoords` / `stationLineIds`
 * / `stationIndices` (the eager `Station[]` the binary loader used to
 * build). The proxy is read-only - the app never mutates the store
 * `stations` array - and its `set` / `deleteProperty` traps throw so an
 * accidental write surfaces immediately instead of silently no-opping.
 */
export function lazyStationArray(data: SurveyData): Station[] {
  // Empty target: holds no slots, so no per-station memory. `length` and
  // indices are served entirely by the traps below.
  const target: Station[] = [];

  /** Parse a property key as a canonical array index, else null. Mirrors
   *  the ECMAScript "array index" definition (non-negative integer with
   *  no leading zeros / other noise), so `'01'`, `'1.0'`, `'-1'`, `'x'`
   *  fall through to the ordinary property path. */
  const asIndex = (prop: string): number | null => {
    const n = Number(prop);
    if (!Number.isInteger(n) || n < 0) return null;
    if (String(n) !== prop) return null;
    return n;
  };

  const handler: ProxyHandler<Station[]> = {
    get(t, prop, receiver) {
      if (prop === 'length') return data.stationCount;
      if (typeof prop === 'string') {
        const idx = asIndex(prop);
        if (idx !== null) {
          return idx < data.stationCount ? getStation(data, idx) : undefined;
        }
      }
      return Reflect.get(t, prop, receiver);
    },
    has(t, prop) {
      if (prop === 'length') return true;
      if (typeof prop === 'string') {
        const idx = asIndex(prop);
        if (idx !== null) return idx < data.stationCount;
      }
      return Reflect.has(t, prop);
    },
    // This is a read-only lazy VIEW over `SurveyData`; the backing target is
    // empty, so a write (`stations[i] = x`, `.push(...)`, `.sort()`) would
    // silently no-op and desync from the SoA. Throw instead of swallowing it so
    // an accidental mutation surfaces at the call site rather than as a
    // mysteriously-empty array later. Rebuild SurveyData to change stations.
    set(_t, prop) {
      throw new TypeError(
        `lazyStationArray is a read-only view over SurveyData; cannot set "${String(prop)}". ` +
          'Rebuild SurveyData instead of mutating the station array.',
      );
    },
    deleteProperty(_t, prop) {
      throw new TypeError(
        `lazyStationArray is a read-only view over SurveyData; cannot delete "${String(prop)}".`,
      );
    },
  };

  const view = new Proxy(target, handler);
  registerLazyStationArray(view, data);
  return view;
}

/**
 * Construct `SurveyData` from the legacy `Project.lines[].shots[]` +
 * `Station[]` shape that `refreshProjectState` still returns (it pulls
 * via JSON IPC, not the binary `load_project_full_binary` route).
 *
 * This is the migration-window converter - once the JSON IPC is also
 * binary-ized (out of scope for Phase A), this stops being needed.
 *
 * For the binary IPC path, see `buildSurveyData` inside
 * `utils/loadProjectBinary.ts` which builds `SurveyData` directly from
 * the wire bytes without going through legacy objects (faster, but
 * specific to that input shape).
 */
export function surveyDataFromLegacy(
  lines: import('./ipc/Line').Line[],
  stations: import('./ipc/Station').Station[],
): SurveyData {
  const totalShots = lines.reduce((s, sec) => s + sec.shots.length, 0);
  const data: SurveyData = {
    lines: [],
    shotCount: totalShots,
    shotIds: new Uint32Array(totalShots),
    shotLineIds: new Uint32Array(totalShots),
    shotAzimuthIn: new Float32Array(totalShots),
    shotAzimuthOut: new Float32Array(totalShots),
    shotLength: new Float32Array(totalShots),
    shotDepthIn: new Float32Array(totalShots),
    shotDepthOut: new Float32Array(totalShots),
    shotPitchIn: new Float32Array(totalShots),
    shotPitchOut: new Float32Array(totalShots),
    shotLeft: new Float32Array(totalShots),
    shotRight: new Float32Array(totalShots),
    shotUp: new Float32Array(totalShots),
    shotDown: new Float32Array(totalShots),
    shotTemperature: new Float32Array(totalShots),
    shotFlags: new Uint8Array(totalShots),
    shotMarkerIndex: new Int32Array(totalShots),
    shotComments: new Map(),
    stationCount: stations.length,
    stationLineIds: new Uint32Array(stations.length),
    stationIndices: new Uint32Array(stations.length),
    stationCoords: new Float64Array(stations.length * 3),
    stationFlags: new Uint8Array(stations.length),
    stationGps: new Map(),
    stationMergedWith: new Map(),
    stationClosuresWith: new Map(),
    stationComments: new Map(),
    stationNames: new Map(),
    stationIds: new Uint32Array(stations.length),
    stationArchived: new Map(),
    stationShown: new Map(),
  };

  const nullToNaN = (v: number | null | undefined): number => (v == null ? NaN : v);

  let cursor = 0;
  for (const line of lines) {
    data.lines.push({
      id: line.id,
      name: line.name,
      color: line.color,
      direction: line.direction,
      quality: line.quality,
      next_shot_id: line.next_shot_id,
      shotOffset: cursor,
      shotCount: line.shots.length,
    });
    for (const shot of line.shots) {
      data.shotIds[cursor] = shot.id;
      data.shotLineIds[cursor] = line.id;
      data.shotAzimuthIn[cursor] = shot.azimuth_in;
      data.shotAzimuthOut[cursor] = shot.azimuth_out;
      data.shotLength[cursor] = shot.length;
      data.shotDepthIn[cursor] = shot.depth_in;
      data.shotDepthOut[cursor] = shot.depth_out;
      data.shotPitchIn[cursor] = nullToNaN(shot.pitch_in);
      data.shotPitchOut[cursor] = nullToNaN(shot.pitch_out);
      data.shotLeft[cursor] = nullToNaN(shot.left);
      data.shotRight[cursor] = nullToNaN(shot.right);
      data.shotUp[cursor] = nullToNaN(shot.up);
      data.shotDown[cursor] = nullToNaN(shot.down);
      data.shotTemperature[cursor] = nullToNaN(shot.temperature);
      data.shotFlags[cursor] = shotKindToFlags(shot.kind);
      data.shotMarkerIndex[cursor] = shot.marker_index ?? SHOT_MARKER_NULL;
      if (shot.comment) data.shotComments.set(cursor, shot.comment);
      cursor++;
    }
  }

  stations.forEach((s, i) => {
    data.stationLineIds[i] = s.station_ref.line_id;
    data.stationIndices[i] = s.station_ref.station_index;
    data.stationCoords[i * 3] = s.coordinates.x;
    data.stationCoords[i * 3 + 1] = s.coordinates.y;
    data.stationCoords[i * 3 + 2] = s.coordinates.z;
    data.stationFlags[i] = s.is_zero_datum ? STATION_FLAG_IS_ZERO_DATUM : 0;
    if (s.gps_coordinates) data.stationGps.set(i, s.gps_coordinates);
    // Rust's `Station` serializer skips `closures_with` when it is empty
    // (`skip_serializing_if = "Option::is_none"` in
    // src-tauri/crates/models/src/station.rs), so the JSON IPC path
    // (`get_project_state`) hands back stations with that field *missing* - not
    // an empty array. The generated type says so too (`closures_with?:`, #441).
    // `merged_with` is NOT skipped and is always present; the guard below is
    // kept anyway because it costs nothing and the two read alike. The binary
    // IPC path sets both via the sparse pair maps.
    const mergedWith = s.merged_with;
    if (mergedWith && mergedWith.length > 0) {
      data.stationMergedWith.set(i, mergedWith);
    }
    const closuresWith = s.closures_with;
    if (closuresWith && closuresWith.length > 0) {
      data.stationClosuresWith.set(i, closuresWith);
    }
    if (s.comment) data.stationComments.set(i, s.comment);
    if (s.name) data.stationNames.set(i, s.name);
    data.stationIds[i] = s.id ?? 0;
    if (s.archived && s.archived.length > 0) data.stationArchived.set(i, s.archived);
    if (s.shown) data.stationShown.set(i, s.shown);
  });

  return data;
}

/**
 * Build a `SurveyData` for the closure-adjusted geometry view by reusing the
 * measured `base`'s shot columns + line metadata verbatim and rebuilding
 * only the station columns from `adjustedStations`.
 *
 * Closure adjustment moves station *coordinates* only; shot ids, angles,
 * lengths, line shape and offsets are identical to the measured set. So the
 * adjusted view can share the base's (large) shot typed-arrays and just swap the
 * station arrays - an O(stations) pass that never touches the lazy
 * `line.shots` getters. The previous `surveyDataFromLegacy(project.lines,
 * adjusted)` walked every line's shots to rebuild shot columns it already had,
 * force-materializing ~75k `Shot` objects the moment the closure-adjusted mode
 * was entered (or restored from persisted UI state) on load.
 */
export function surveyDataWithAdjustedStations(
  base: SurveyData,
  adjustedStations: import('./ipc/Station').Station[],
): SurveyData {
  const SN = adjustedStations.length;
  const stationLineIds = new Uint32Array(SN);
  const stationIndices = new Uint32Array(SN);
  const stationCoords = new Float64Array(SN * 3);
  const stationFlags = new Uint8Array(SN);
  const stationGps = new Map<number, GpsCoordinates>();
  const stationMergedWith = new Map<number, StationRef[]>();
  const stationClosuresWith = new Map<number, ClosureRef[]>();
  const stationComments = new Map<number, string>();
  const stationNames = new Map<number, string>();
  const stationIds = new Uint32Array(SN);
  const stationArchived = new Map<number, ArchivedStation[]>();
  const stationShown = new Map<number, ShownSlot>();

  adjustedStations.forEach((s, i) => {
    stationLineIds[i] = s.station_ref.line_id;
    stationIndices[i] = s.station_ref.station_index;
    stationCoords[i * 3] = s.coordinates.x;
    stationCoords[i * 3 + 1] = s.coordinates.y;
    stationCoords[i * 3 + 2] = s.coordinates.z;
    stationFlags[i] = s.is_zero_datum ? STATION_FLAG_IS_ZERO_DATUM : 0;
    if (s.gps_coordinates) stationGps.set(i, s.gps_coordinates);
    const mergedWith = s.merged_with;
    if (mergedWith && mergedWith.length > 0) stationMergedWith.set(i, mergedWith);
    const closuresWith = s.closures_with;
    if (closuresWith && closuresWith.length > 0) stationClosuresWith.set(i, closuresWith);
    if (s.comment) stationComments.set(i, s.comment);
    if (s.name) stationNames.set(i, s.name);
    stationIds[i] = s.id ?? 0;
    if (s.archived && s.archived.length > 0) stationArchived.set(i, s.archived);
    if (s.shown) stationShown.set(i, s.shown);
  });

  return {
    ...base,
    stationCount: SN,
    stationLineIds,
    stationIndices,
    stationCoords,
    stationFlags,
    stationGps,
    stationMergedWith,
    stationClosuresWith,
    stationComments,
    stationNames,
    stationIds,
    stationArchived,
    stationShown,
  };
}

/**
 * Build a `SurveyData` for the closure-adjusted geometry view from the binary
 * `get_adjusted_stations_binary` coordinate buffer (`Float64Array` of
 * `[x0, y0, z0, ...]`).
 *
 * Closure adjustment moves station coordinates only - shot columns, station
 * topology, names, comments, merges, closures, GPS coordinates and flags
 * (including `STATION_FLAG_IS_GPS_FIX`) are identical to `base`, so every
 * buffer except `stationCoords` is shared verbatim with zero `Station` object
 * allocations.
 */
export function surveyDataWithAdjustedCoords(
  base: SurveyData,
  adjustedCoords: Float64Array,
): SurveyData {
  if (adjustedCoords.length !== base.stationCount * 3) {
    throw new RangeError(
      `adjustedCoords length ${adjustedCoords.length} does not match stationCount * 3 (${base.stationCount * 3})`,
    );
  }
  return {
    ...base,
    stationCoords: adjustedCoords,
  };
}

/**
 * Build an empty `SurveyData` (zero shots, zero stations, zero
 * lines). Useful as the initial store value and for tests.
 */
export function emptySurveyData(): SurveyData {
  return {
    lines: [],
    shotCount: 0,
    shotIds: new Uint32Array(0),
    shotLineIds: new Uint32Array(0),
    shotAzimuthIn: new Float32Array(0),
    shotAzimuthOut: new Float32Array(0),
    shotLength: new Float32Array(0),
    shotDepthIn: new Float32Array(0),
    shotDepthOut: new Float32Array(0),
    shotPitchIn: new Float32Array(0),
    shotPitchOut: new Float32Array(0),
    shotLeft: new Float32Array(0),
    shotRight: new Float32Array(0),
    shotUp: new Float32Array(0),
    shotDown: new Float32Array(0),
    shotTemperature: new Float32Array(0),
    shotFlags: new Uint8Array(0),
    shotMarkerIndex: new Int32Array(0),
    shotComments: new Map(),
    stationCount: 0,
    stationLineIds: new Uint32Array(0),
    stationIndices: new Uint32Array(0),
    stationCoords: new Float64Array(0),
    stationFlags: new Uint8Array(0),
    stationGps: new Map(),
    stationMergedWith: new Map(),
    stationClosuresWith: new Map(),
    stationComments: new Map(),
    stationNames: new Map(),
    stationIds: new Uint32Array(0),
    stationArchived: new Map(),
    stationShown: new Map(),
  };
}

/**
 * One station label / station comment per merge group.
 *
 * Merged stations are one physical point, so Station IDs, Station names, and
 * Station comments draw ONE label there, for the group's representative: a
 * station that is not its line's first station if any (a branch's start is
 * merged onto the main line; the main line's station is the junction's name),
 * then one that is not its line's last station, ties broken by the line's
 * order in the project and then by station index. A station that is not merged
 * is its own representative. For Station IDs and Station names, image export
 * picks by the same rule (`point_representatives` in `image_labels.rs`; keep
 * the two in step); image export deduplicates station comments once per station
 * node when building its sketch (`export/survey/image.rs`).
 *
 * A merge group is the slots that share one Station ID: on the station graph a
 * junction is ONE station, so every slot of it carries the same `stationIds`
 * entry, name, and comment. Hidden Sections remain in the shared SoA and are
 * skipped via `hiddenLines`, so the visible part of a group still elects its
 * representative and gets its label and comment.
 *
 * PURE: no DOM, no GL.
 */
import type { SurveyData } from '../../../../types/survey-data';
import { getLineStationLookup } from '../../../../types/survey-index';

/** Where each station's label goes when stations are merged. */
export interface MergedStationLabels {
  /** Per global station: the global index of its group's representative (the
   *  station itself when it is not merged, or represents its group). */
  representative: Int32Array;
  /** Per representative of a merged group (two or more members in the SoA):
   *  every member's global index, the representative included. */
  members: Map<number, number[]>;
}

/**
 * The junctions of one SoA: the global indices of the slots of every Station
 * ID two or more slots carry, slot order. Built once per `stationIds` array
 * (the SoA is rebuilt, never written in place, as `stationIdentity` relies on
 * too), so a label rebuild on pan or zoom does no per-station work here and a
 * survey with no junction costs nothing (H-frontend-wire-10).
 */
const junctionCache = new WeakMap<Uint32Array, number[][]>();

function junctionsOf(data: SurveyData): number[][] {
  const cached = junctionCache.get(data.stationIds);
  if (cached) return cached;
  // The first slot of each id; a group array only for an id seen twice.
  const firstSlot = new Map<number, number>();
  const byId = new Map<number, number[]>();
  for (let g = 0; g < data.stationCount; g++) {
    const id = data.stationIds[g];
    if (id === undefined) continue;
    const first = firstSlot.get(id);
    if (first === undefined) {
      firstSlot.set(id, g);
      continue;
    }
    const slots = byId.get(id);
    if (slots) slots.push(g);
    else byId.set(id, [first, g]);
  }
  const junctions = [...byId.values()];
  junctionCache.set(data.stationIds, junctions);
  return junctions;
}

const junctionSlotCache = new WeakMap<Uint32Array, ReadonlySet<number>>();

/**
 * The global index of every slot that is part of a junction (its Station ID
 * on two or more slots of the SoA), built once per `stationIds` array like
 * {@link junctionsOf}. A line name avoids anchoring on one: there the
 * junction's station label sits, and the name would take its spot (RS-FX8,
 * N1).
 */
export function junctionSlots(
  data: SurveyData,
  hiddenLines?: ReadonlySet<number>,
): ReadonlySet<number> {
  if (!hiddenLines || hiddenLines.size === 0) {
    const cached = junctionSlotCache.get(data.stationIds);
    if (cached) return cached;
    const slots = new Set<number>();
    for (const group of junctionsOf(data)) for (const g of group) slots.add(g);
    junctionSlotCache.set(data.stationIds, slots);
    return slots;
  }
  const slots = new Set<number>();
  for (const group of junctionsOf(data)) {
    let visibleCount = 0;
    for (const g of group) {
      if (!hiddenLines.has(data.stationLineIds[g]!)) visibleCount++;
    }
    if (visibleCount < 2) continue;
    for (const g of group) {
      if (!hiddenLines.has(data.stationLineIds[g]!)) slots.add(g);
    }
  }
  return slots;
}

/**
 * The representative of every merge group. `lineFirst` / `lineLast` give each
 * line's first and last station index in the SoA (the FIRST_IN_LINE predicate
 * and its counterpart); `hasLabel(g)` says whether a station has text to draw
 * (a station whose name shows as nothing cannot represent its group, as in the
 * export). `null` when no station of the SoA is merged.
 */
export function mergedStationLabels(
  data: SurveyData,
  lineFirst: ReadonlyMap<number, number>,
  lineLast: ReadonlyMap<number, number>,
  hasLabel: (g: number) => boolean,
  hiddenLines?: ReadonlySet<number>,
): MergedStationLabels | null {
  const junctions = junctionsOf(data);
  if (junctions.length === 0) return null;
  const n = data.stationCount;
  const hasHidden = hiddenLines !== undefined && hiddenLines.size > 0;
  const lineOrder = new Map<number, number>();
  data.lines.forEach((line, order) => lineOrder.set(line.id, order));
  const representative = new Int32Array(n);
  for (let g = 0; g < n; g++) representative[g] = g;
  const members = new Map<number, number[]>();
  // Lower is better: not first, then not last, then line order, then index.
  const rank = (g: number): [number, number, number, number] => {
    const line = data.stationLineIds[g]!;
    const index = data.stationIndices[g]!;
    return [
      index === lineFirst.get(line) ? 1 : 0,
      index === lineLast.get(line) ? 1 : 0,
      lineOrder.get(line) ?? Number.MAX_SAFE_INTEGER,
      index,
    ];
  };
  const better = (a: number, b: number): boolean => {
    const ra = rank(a);
    const rb = rank(b);
    for (let k = 0; k < ra.length; k++) {
      if (ra[k] !== rb[k]) return ra[k]! < rb[k]!;
    }
    return false;
  };
  for (const group of junctions) {
    const visibleGroup = hasHidden
      ? group.filter((m) => !hiddenLines.has(data.stationLineIds[m]!))
      : group;
    if (visibleGroup.length < 2) continue;
    let best = -1;
    for (const m of visibleGroup) {
      if (hasLabel(m) && (best < 0 || better(m, best))) best = m;
    }
    if (best < 0) continue;
    for (const m of visibleGroup) representative[m] = best;
    members.set(best, visibleGroup);
  }
  return { representative, members };
}

/**
 * The Station ID a slot displays: `stationShown.get(g).id` for a loop end or
 * foreign slot, else `stationIds[g]` when populated. `undefined` when the SoA
 * carries no `stationIds` (minimal unit-test fixtures).
 */
export function shownStationIdAt(data: SurveyData, g: number): number | undefined {
  const shown = data.stationShown?.get(g);
  if (shown !== undefined) return shown.id;
  return g < data.stationIds.length ? data.stationIds[g] : undefined;
}

interface CanonicalCommentRepsCacheEntry {
  stationIds: Uint32Array;
  stationShown: SurveyData['stationShown'];
  stationCount: number;
  commentSize: number;
  reps: Int32Array | null;
}

/** Per-SoA cache for {@link canonicalStationCommentReps}, keyed on
 *  `data.stationComments` and verified against `stationIds` / `stationShown` /
 *  `stationCount` / `commentSize` so hover/selection overlays and pan/zoom
 *  rebuilds stay O(1) while synthetic tests that mutate a map in place never
 *  observe stale entries. */
const canonicalCommentRepsCache = new WeakMap<
  Map<number, string>,
  CanonicalCommentRepsCacheEntry
>();

/**
 * Per-station canonical representative for `move_comment` palette tinting
 * (`commentColorForKey`). Computed over ALL lines (ignoring `hiddenLines`) so:
 *  - Every slot of a junction shares ONE deterministic tint colour with the
 *    junction's single emitted comment label, regardless of line draw order,
 *    selection raising, or Section visibility toggles.
 *  - A `loop_end` slot resolves to its kept station's canonical representative,
 *    so its dot matches the kept station's dot and comment label.
 *  - Non-merged stations stay on their own `${lineId}:st${stationIndex}` key.
 * Returns `null` when no junction or commented loop end exists (fast path).
 */
export function canonicalStationCommentReps(
  data: SurveyData,
  lineFirst?: ReadonlyMap<number, number>,
  lineLast?: ReadonlyMap<number, number>,
): Int32Array | null {
  const cached = canonicalCommentRepsCache.get(data.stationComments);
  if (
    cached &&
    cached.stationIds === data.stationIds &&
    cached.stationShown === data.stationShown &&
    cached.stationCount === data.stationCount &&
    cached.commentSize === data.stationComments.size
  ) {
    return cached.reps;
  }

  const junctions = junctionsOf(data);
  const shownMap = data.stationShown;
  let hasCommentedLoopEnd = false;
  if (shownMap && shownMap.size > 0) {
    for (const [g, shown] of shownMap) {
      if (shown.loop_end && data.stationComments.has(g)) {
        hasCommentedLoopEnd = true;
        break;
      }
    }
  }
  if (junctions.length === 0 && !hasCommentedLoopEnd) {
    canonicalCommentRepsCache.set(data.stationComments, {
      stationIds: data.stationIds,
      stationShown: data.stationShown,
      stationCount: data.stationCount,
      commentSize: data.stationComments.size,
      reps: null,
    });
    return null;
  }

  let rep: Int32Array;
  if (junctions.length > 0) {
    const first = new Map<number, number>(lineFirst);
    const last = new Map<number, number>(lineLast);
    const ensureExtrema = (lineId: number): void => {
      if (first.has(lineId)) return;
      const entry = getLineStationLookup(data, lineId);
      if (!entry) return;
      if (entry.kind === 'range') {
        if (entry.count > 0) {
          first.set(lineId, 0);
          last.set(lineId, entry.count - 1);
        }
        return;
      }
      let min = Infinity;
      let max = -Infinity;
      for (const idx of entry.byIndex.keys()) {
        if (idx < min) min = idx;
        if (idx > max) max = idx;
      }
      if (min <= max) {
        first.set(lineId, min);
        last.set(lineId, max);
      }
    };
    for (const group of junctions) {
      for (const g of group) ensureExtrema(data.stationLineIds[g]!);
    }
    const merged = mergedStationLabels(
      data,
      first,
      last,
      (m) => shownMap?.get(m)?.loop_end !== true && data.stationComments.has(m),
    );
    rep = merged ? merged.representative : Int32Array.from({ length: data.stationCount }, (_, g) => g);
  } else {
    rep = Int32Array.from({ length: data.stationCount }, (_, g) => g);
  }

  if (hasCommentedLoopEnd && shownMap) {
    const targetIds = new Set<number>();
    for (const [g, shown] of shownMap) {
      if (shown.loop_end && data.stationComments.has(g)) targetIds.add(shown.id);
    }
    const keptById = new Map<number, number>();
    for (let g = 0; g < data.stationCount; g++) {
      if (shownMap.get(g)?.loop_end === true) continue;
      const id = data.stationIds[g];
      if (id !== undefined && targetIds.has(id) && !keptById.has(id)) {
        keptById.set(id, rep[g]!);
      }
    }
    for (const [g, shown] of shownMap) {
      if (!shown.loop_end) continue;
      const keptRep = keptById.get(shown.id);
      if (keptRep !== undefined) rep[g] = keptRep;
    }
  }

  canonicalCommentRepsCache.set(data.stationComments, {
    stationIds: data.stationIds,
    stationShown: data.stationShown,
    stationCount: data.stationCount,
    commentSize: data.stationComments.size,
    reps: rep,
  });
  return rep;
}

/** Deterministic `commentColorForKey` owner key for station slot `g`. */
export function commentOwnerKeyForStation(
  data: SurveyData,
  g: number,
  reps: Int32Array | null,
): string {
  const owner = reps ? reps[g]! : g;
  return `${data.stationLineIds[owner]!}:st${data.stationIndices[owner]!}`;
}

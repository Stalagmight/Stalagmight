/**
 * Visibility-mask helpers for hidden Sections.
 *
 * Instead of compacting and caching filtered copies of `SurveyData` per hidden
 * line set, the map renderer keeps one shared uncompacted `SurveyData` and
 * evaluates `hiddenLineIds` as a mask:
 *  - Custom geometry: flips only the changed lines' `a_hide` vertex ranges in
 *    place and sub-uploads them via `gl.bufferSubData`.
 *  - Custom labels: skips hidden lines when building descriptors and skips
 *    rebuilding altogether when no changed line intersects the built viewport.
 *
 * PURE (no DOM, no GL): unit-testable in `node`.
 */
import type { LoopClosure } from '../../../../types/project';
import type { SurveyData } from '../../../../types/survey-data';
import { coalesceVertexRuns } from './incremental';
import type { CircleBuffers, LineBuffers, StationRel } from './tessellate';
import type { ViewportRel } from './labelTessellate';

/** Shared empty set so callers with nothing hidden avoid allocations. */
export const EMPTY_HIDDEN_LINES: ReadonlySet<number> = new Set();

/** Max discrete `bufferSubData` ranges before a single full-buffer upload is
 *  cheaper than many small GL calls. */
export const MAX_HIDE_SUB_UPLOADS = 64;

/**
 * Symmetric difference of two hidden-line sets: every line whose visibility
 * flipped between `prev` and `next`. Returns an empty array when the two sets
 * have identical membership (including reference equality).
 */
export function diffHiddenLineIds(
  prev: ReadonlySet<number>,
  next: ReadonlySet<number>,
): number[] {
  if (prev === next) return [];
  if (prev.size === 0 && next.size === 0) return [];
  const changed: number[] = [];
  for (const id of prev) {
    if (!next.has(id)) changed.push(id);
  }
  for (const id of next) {
    if (!prev.has(id)) changed.push(id);
  }
  return changed;
}

/**
 * Sort and merge contiguous `[vStart, vCount]` vertex spans so adjacent hidden
 * lines upload in one `gl.bufferSubData` call instead of one per line.
 */
export function coalesceVertexSpans(
  spans: Array<[number, number]>,
): Array<[number, number]> {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  let [curStart, curCount] = spans[0]!;
  for (let i = 1; i < spans.length; i++) {
    const [nextStart, nextCount] = spans[i]!;
    if (nextStart <= curStart + curCount) {
      const end = Math.max(curStart + curCount, nextStart + nextCount);
      curCount = end - curStart;
    } else {
      merged.push([curStart, curCount]);
      curStart = nextStart;
      curCount = nextCount;
    }
  }
  merged.push([curStart, curCount]);
  return merged;
}

export interface HideDeltaResult {
  /** Coalesced `[vStart, vCount]` runs for `uploadLineHideRange`, or `null` to
   *  signal that a single full `updateHide` upload is cheaper. */
  lineRuns: Array<[number, number]> | null;
  /** Coalesced `[vStart, vCount]` runs for `uploadCircleHideRange`, or `null`
   *  to signal a full upload. */
  circleRuns: Array<[number, number]> | null;
  /** True if at least one vertex in either buffer was touched. */
  anyChanged: boolean;
}

/**
 * Patch ONLY the changed lines' `hide` vertices in `lineBufs.hide` and
 * `circleBufs.hide` in place, returning the coalesced vertex spans to upload
 * via `gl.bufferSubData`.
 *
 * Precondition: live (unexcluded) buffers where each line's segments live at
 * `lineRanges[si * 2 .. +1]` and each station `g` lives at `[4g, 4g + 4)`.
 *
 * When `hasDragHide` is false (the common case outside an active drag), each
 * changed line's shot slice is filled with a single `Float32Array.prototype.fill`
 * call; when a drag is active simultaneously, per-item predicates are evaluated
 * so drag-hidden features stay hidden even if their section is revealed.
 */
export function applyHiddenLinesToBuffers(
  changedLineIds: readonly number[],
  nextHidden: ReadonlySet<number>,
  surveyData: SurveyData,
  lineIdxById: ReadonlyMap<number, number>,
  lookup: ReadonlyMap<number, ReadonlyMap<number, number>>,
  lineBufs: LineBuffers,
  circleBufs: CircleBuffers,
  hasDragHide: boolean,
  hideForShot: (globalShotIdx: number, lineId: number) => boolean,
  hideForStation: (g: number) => boolean,
): HideDeltaResult {
  const lineSpans: Array<[number, number]> = [];
  const circleSlots: number[] = [];
  const lineHide = lineBufs.hide;
  const circleHide = circleBufs.hide;

  for (let i = 0; i < changedLineIds.length; i++) {
    const lineId = changedLineIds[i]!;
    const si = lineIdxById.get(lineId);
    if (si === undefined) continue;

    // 1. Line (shot) hide vertices for this line's contiguous segment range.
    const segStart = lineBufs.lineRanges[si * 2]!;
    const segCount = lineBufs.lineRanges[si * 2 + 1]!;
    if (segCount > 0) {
      const vStart = segStart * 4;
      const vCount = segCount * 4;
      if (!hasDragHide) {
        lineHide.fill(nextHidden.has(lineId) ? 1 : 0, vStart, vStart + vCount);
      } else {
        const line = surveyData.lines[si]!;
        const inner = lookup.get(lineId);
        if (inner) {
          let seg = segStart;
          for (let s = 0; s < line.shotCount; s++) {
            if (inner.get(s) === undefined || inner.get(s + 1) === undefined) continue;
            const val = hideForShot(line.shotOffset + s, lineId) ? 1 : 0;
            const base = seg * 4;
            lineHide[base] = val;
            lineHide[base + 1] = val;
            lineHide[base + 2] = val;
            lineHide[base + 3] = val;
            seg++;
          }
        }
      }
      lineSpans.push([vStart, vCount]);
    }

    // 2. Circle (station) hide vertices for every station on this line.
    const inner = lookup.get(lineId);
    if (inner) {
      const sectionHidden = nextHidden.has(lineId);
      for (const g of inner.values()) {
        const val = !hasDragHide ? (sectionHidden ? 1 : 0) : hideForStation(g) ? 1 : 0;
        const base = g * 4;
        circleHide[base] = val;
        circleHide[base + 1] = val;
        circleHide[base + 2] = val;
        circleHide[base + 3] = val;
        circleSlots.push(g);
      }
    }
  }

  if (lineSpans.length === 0 && circleSlots.length === 0) {
    return { lineRuns: [], circleRuns: [], anyChanged: false };
  }

  const coalescedLines = coalesceVertexSpans(lineSpans);
  circleSlots.sort((a, b) => a - b);
  const coalescedCircles = circleSlots.length > 0 ? coalesceVertexRuns(circleSlots, 4) : [];

  const lineRuns = coalescedLines.length > MAX_HIDE_SUB_UPLOADS ? null : coalescedLines;
  const circleRuns = coalescedCircles.length > MAX_HIDE_SUB_UPLOADS ? null : coalescedCircles;
  return { lineRuns, circleRuns, anyChanged: true };
}

/**
 * Whether any line in `changedLineIds` (or any loop closure touching one, when
 * closure error labels are active) has geometry whose anchor-relative mercator
 * AABB overlaps `viewport`. Used by `SurveyLabelController` to skip label
 * rebuilds completely when a visibility toggle affects only off-screen lines.
 *
 * Returns `true` conservatively if `lookup` / `stationRel` are unavailable.
 */
export function changedLinesIntersectViewport(
  changedLineIds: readonly number[],
  viewport: ViewportRel,
  stationRel: StationRel | null,
  lookup: ReadonlyMap<number, ReadonlyMap<number, number>> | null,
  closures?: readonly LoopClosure[] | null,
  lineBounds?: Float32Array | null,
  lineIdxById?: ReadonlyMap<number, number> | null,
): boolean {
  if (changedLineIds.length === 0) return false;
  if (!stationRel || !lookup) return true;

  // Check each changed line's station AABB against the padded viewport. A shot
  // midpoint or line-name anchor always lies inside its line's station AABB,
  // so AABB overlap is a conservative superset of all per-line labels.
  for (let i = 0; i < changedLineIds.length; i++) {
    const lineId = changedLineIds[i]!;
    const li = lineBounds && lineIdxById ? lineIdxById.get(lineId) : undefined;
    if (li !== undefined && lineBounds) {
      const base = li * 4;
      const minX = lineBounds[base]!;
      const minY = lineBounds[base + 1]!;
      const maxX = lineBounds[base + 2]!;
      const maxY = lineBounds[base + 3]!;
      if (minX <= maxX) {
        if (
          maxX >= viewport.minX &&
          minX <= viewport.maxX &&
          maxY >= viewport.minY &&
          minY <= viewport.maxY
        ) {
          return true;
        }
      }
      continue;
    }
    const inner = lookup.get(lineId);
    if (!inner || inner.size === 0) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const g of inner.values()) {
      const x = stationRel[g * 2]!;
      const y = stationRel[g * 2 + 1]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (
      maxX >= viewport.minX &&
      minX <= viewport.maxX &&
      maxY >= viewport.minY &&
      minY <= viewport.maxY
    ) {
      return true;
    }
  }

  // Closure error labels sit at the midpoint of their two stations; a closure
  // joining a far-away hidden line and a visible line could place its midpoint
  // inside the viewport even when the hidden line's own AABB is outside.
  if (closures && closures.length > 0) {
    const changedSet = new Set(changedLineIds);
    for (const c of closures) {
      if (!changedSet.has(c.station_a.line_id) && !changedSet.has(c.station_b.line_id)) continue;
      const gA = lookup.get(c.station_a.line_id)?.get(c.station_a.station_index);
      const gB = lookup.get(c.station_b.line_id)?.get(c.station_b.station_index);
      if (gA === undefined || gB === undefined) continue;
      const mx = (stationRel[gA * 2]! + stationRel[gB * 2]!) / 2;
      const my = (stationRel[gA * 2 + 1]! + stationRel[gB * 2 + 1]!) / 2;
      if (mx >= viewport.minX && mx <= viewport.maxX && my >= viewport.minY && my <= viewport.maxY) {
        return true;
      }
    }
  }

  return false;
}

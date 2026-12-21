/**
 * Stations of hidden Sections that a station / shot drag must still move
 * (#327).
 *
 * `SurveyLayer.beginStationDragPreview` finds the stations that move with the
 * dragged one (merged, or tied by an aligned loop closure) in the data the MAP
 * holds - which leaves out hidden lines. A visible station merged with one on a
 * hidden line would then move alone and tear the merge apart. This walks the
 * same links through the WHOLE survey and adds what the map could not see. The
 * hidden stations get no preview (they are hidden), only the move.
 */
import type { GpsOrigin } from '../../types/config';
import type { LoopClosure, StationRef } from '../../types/project';
import type { SurveyData } from '../../types/survey-data';
import { metersToMapCoords } from '../../utils/coordinates';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { selectActiveSurveyData } from '../../store/geometrySelectors';
import { mapHiddenLines } from '../../store/sectionVisibility';
import { alignedClosureTargets } from '../../utils/closureTies';

const keyOf = (r: StationRef) => `${r.line_id}:${r.station_index}`;

/**
 * `seeds` plus every station reachable from them through `stationMergedWith`
 * and through the closures in `alignedClosureIds` that tie them (a
 * closure-chain entry is not a tie: plan D15, `closureTies.ts`), over all of
 * `data`. The seeds keep their order and come first.
 */
export function expandColocated(
  seeds: readonly StationRef[],
  data: SurveyData,
  alignedClosureIds: ReadonlySet<bigint>,
): StationRef[] {
  const globalByKey = new Map<string, number>();
  for (let g = 0; g < data.stationCount; g++) {
    globalByKey.set(`${data.stationLineIds[g]}:${data.stationIndices[g]}`, g);
  }
  const out: StationRef[] = [...seeds];
  const seen = new Set(seeds.map(keyOf));
  const queue = [...seeds];
  while (queue.length > 0) {
    const holder = queue.pop()!;
    const g = globalByKey.get(keyOf(holder));
    if (g === undefined) continue;
    const merged = data.stationMergedWith.get(g);
    const linked = [
      ...(merged ?? []),
      ...alignedClosureTargets(holder, merged, data.stationClosuresWith.get(g), alignedClosureIds),
    ];
    for (const ref of linked) {
      const key = keyOf(ref);
      if (seen.has(key) || !globalByKey.has(key)) continue;
      seen.add(key);
      const copy = { line_id: ref.line_id, station_index: ref.station_index };
      out.push(copy);
      queue.push(copy);
    }
  }
  return out;
}

/** A visible station participating in a station/shot drag preview. */
export interface VisibleDragStation {
  station_ref: StationRef;
  lngLat: [number, number];
  globalIdx: number;
}

/**
 * Collect the clicked station and its visible co-located stations (via
 * `stationMergedWith` and aligned `stationClosuresWith`) from the shared
 * uncompacted `SurveyData`, skipping any line in `hiddenLines` (#327, #844 P7)
 * so hidden Sections never leak into the drag preview ghost. (`withHiddenColocated`
 * adds hidden co-located partners to the backend move payload separately.)
 */
export function collectVisibleColocatedDragStations(
  data: SurveyData,
  loopClosures: readonly LoopClosure[] | undefined,
  hiddenLines: ReadonlySet<number>,
  gpsOrigin: GpsOrigin | null,
  lineId: number,
  stationIndex: number,
  additionalSeeds?: readonly StationRef[],
): { movingRefKeys: Set<string>; movingStations: VisibleDragStation[] } {
  const globalByKey = new Map<string, number>();
  for (let g = 0; g < data.stationCount; g++) {
    const sid = data.stationLineIds[g]!;
    if (hiddenLines.has(sid)) continue;
    globalByKey.set(`${sid}:${data.stationIndices[g]}`, g);
  }
  const clickedKey = `${lineId}:${stationIndex}`;
  if (!globalByKey.has(clickedKey)) {
    return { movingRefKeys: new Set(), movingStations: [] };
  }
  const alignedClosureIds = new Set<bigint>(
    (loopClosures ?? []).filter((c) => c.is_aligned).map((c) => c.id),
  );
  const queue: string[] = [clickedKey];
  if (additionalSeeds) {
    for (const seed of additionalSeeds) {
      const key = `${seed.line_id}:${seed.station_index}`;
      if (globalByKey.has(key)) queue.push(key);
    }
  }
  const movingRefKeys = new Set<string>();
  const movingStations: VisibleDragStation[] = [];
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (movingRefKeys.has(key)) continue;
    const g = globalByKey.get(key);
    if (g === undefined) continue;
    movingRefKeys.add(key);
    const sid = data.stationLineIds[g]!;
    const idx = data.stationIndices[g]!;
    const base = g * 3;
    movingStations.push({
      station_ref: { line_id: sid, station_index: idx },
      lngLat: metersToMapCoords(
        data.stationCoords[base]!,
        data.stationCoords[base + 1]!,
        gpsOrigin,
      ) as [number, number],
      globalIdx: g,
    });
    const merged = data.stationMergedWith.get(g);
    for (const ref of merged ?? []) {
      const mk = `${ref.line_id}:${ref.station_index}`;
      if (globalByKey.has(mk)) queue.push(mk);
    }
    const tied = alignedClosureTargets(
      { line_id: sid, station_index: idx },
      merged,
      data.stationClosuresWith.get(g),
      alignedClosureIds,
    );
    for (const ref of tied) {
      const tk = `${ref.line_id}:${ref.station_index}`;
      if (globalByKey.has(tk)) queue.push(tk);
    }
  }
  return { movingRefKeys, movingStations };
}

/** The drag's co-located stations, completed with any on hidden lines. A
 *  no-op (the same array) while no line is hidden. */
export function withHiddenColocated(colocated: StationRef[]): StationRef[] {
  if (colocated.length === 0) return colocated;
  const projectState = useProjectStore.getState();
  const ui = useUIStore.getState();
  if (mapHiddenLines(projectState.project?.lines, ui).ids.size === 0) return colocated;
  const data = selectActiveSurveyData(projectState, ui.geometryMode);
  if (!data) return colocated;
  const aligned = new Set(
    (projectState.project?.loop_closures ?? []).filter((c) => c.is_aligned).map((c) => c.id),
  );
  return expandColocated(colocated, data, aligned);
}

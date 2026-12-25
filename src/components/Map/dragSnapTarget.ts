/**
 * Snap-to-station for the map's move drags (station and segment). While a
 * drag's origin station passes near another station, the preview snaps onto
 * it and the drop offers a merge or a loop closure with it.
 *
 * Only stations the map DRAWS may be snapped to: the lines of hidden Sections
 * (#327, `mapHiddenLines`) are left out, so a drop never offers a merge or a
 * closure with a station the user cannot see.
 */
import type { Coordinates, StationRef } from '../../types/project';
import { surveyDataOfStationArray } from '../../types/survey-index';
import { findStation } from '../../utils/findStation';

export interface ScreenPoint {
  x: number;
  y: number;
}

export interface SnapCandidate {
  station_ref: StationRef;
  coordinates: Coordinates;
}

/**
 * The station nearest `point` (screen pixels) within `threshold`, or null.
 * Skips the stations of `hiddenLines` and those `skip` names (the dragged
 * feature's own stations). `toScreen` projects a station onto the screen.
 *
 * Callbacks receive a read-only `SnapCandidate` view (station_ref + coordinates)
 * that is only valid during the synchronous callback invocation.
 */
export function nearestSnapStation<S extends SnapCandidate>(
  stations: Iterable<S>,
  toScreen: (station: SnapCandidate) => ScreenPoint,
  point: ScreenPoint,
  threshold: number,
  hiddenLines: ReadonlySet<number>,
  skip: (station: SnapCandidate) => boolean,
): StationRef | null {
  let nearest: StationRef | null = null;
  let nearestDist = Infinity;
  const data = Array.isArray(stations)
    ? surveyDataOfStationArray(stations as readonly SnapCandidate[])
    : null;
  if (data) {
    const lineIds = data.stationLineIds;
    const indices = data.stationIndices;
    const coords = data.stationCoords;
    const count = Math.min(
      data.stationCount,
      lineIds.length,
      indices.length,
      Math.floor(coords.length / 3),
    );
    const scratchRef: StationRef = { line_id: 0, station_index: 0 };
    const scratchCoords: Coordinates = { x: 0, y: 0, z: 0 };
    const scratch: SnapCandidate = { station_ref: scratchRef, coordinates: scratchCoords };
    for (let g = 0; g < count; g++) {
      const lineId = lineIds[g]!;
      if (hiddenLines.has(lineId)) continue;
      scratchRef.line_id = lineId;
      scratchRef.station_index = indices[g]!;
      const base = g * 3;
      scratchCoords.x = coords[base]!;
      scratchCoords.y = coords[base + 1]!;
      scratchCoords.z = coords[base + 2]!;
      if (skip(scratch)) continue;
      const sp = toScreen(scratch);
      const dx = sp.x - point.x;
      const dy = sp.y - point.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist < threshold && dist < nearestDist) {
        nearestDist = dist;
        nearest = { line_id: lineId, station_index: scratchRef.station_index };
      }
    }
    return nearest;
  }
  for (const st of stations) {
    if (hiddenLines.has(st.station_ref.line_id) || skip(st)) continue;
    const sp = toScreen(st);
    const dx = sp.x - point.x;
    const dy = sp.y - point.y;
    const dist = Math.sqrt(dx * dx + dy * dy);
    if (dist < threshold && dist < nearestDist) {
      nearestDist = dist;
      nearest = st.station_ref;
    }
  }
  return nearest;
}

/**
 * The station a held snap target names, if the map still draws it: a target
 * whose line became hidden (its Section was hidden mid-drag, or the selection
 * that revealed it moved) is no target any more.
 */
export function heldSnapStation<S extends SnapCandidate>(
  stations: readonly S[],
  target: StationRef,
  hiddenLines: ReadonlySet<number>,
): S | undefined {
  if (hiddenLines.has(target.line_id)) return undefined;
  return findStation(stations, target.line_id, target.station_index);
}

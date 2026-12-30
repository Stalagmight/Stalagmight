/**
 * Where a hand-entered line starts (#920): the answer to the New Line form's
 * "Starts at" field, and what the form works out from it before the line
 * exists.
 */
import type { SurveyData } from '../types/survey-data';

/**
 * - `station`: its station 0 joins this station (by Station ID, so it still
 *   means the same station after an undo or a rename while the form is open);
 * - `point`: joined to nothing, at a specific spot picked on the map;
 * - `center`: joined to nothing, at the middle of the map;
 * - `map`: the user places the finished line on the map after entering shots.
 *
 * No answer is `null`: only a project with stations asks, and nothing is
 * chosen for the user there.
 */
export type LineStart =
  | { kind: 'station'; stationId: number }
  | { kind: 'point'; position: PlanPoint }
  | { kind: 'center' }
  | { kind: 'map' };

/** Value equality for two `LineStart` answers (including `null`). */
export function lineStartEqual(a: LineStart | null, b: LineStart | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'station' && b.kind === 'station') return a.stationId === b.stationId;
  if (a.kind === 'point' && b.kind === 'point') {
    return a.position.x === b.position.x && a.position.y === b.position.y;
  }
  return true;
}

/**
 * How far apart (metres) the depths may be before the form asks to check the
 * station: the backend's `JUNCTION_DEPTH_SPREAD_M`, past which the Warnings
 * tab lists the junction. Readings of two dives at one tie-off commonly differ
 * by a few decimetres.
 */
export const START_DEPTH_SPREAD_M = 0.5;

export type DepthAgreement = 'same' | 'close' | 'apart';

/** How a station's depth compares with the new line's first Depth In, at the
 *  precision depths are shown with ("11.0 m" and "11.0 m" agree). */
export function compareStartDepth(stationDepth: number, depthIn: number, decimals: number): DepthAgreement {
  if (stationDepth.toFixed(decimals) === depthIn.toFixed(decimals)) return 'same';
  return Math.abs(stationDepth - depthIn) > START_DEPTH_SPREAD_M ? 'apart' : 'close';
}

export interface PlanPoint {
  x: number;
  y: number;
}

/** An unjoined line starts at least this far (metres) from every shot. */
const CLEARANCE_M = 5;
/** The spots tried around the center: circles of these radii (metres). */
const RADII_M = [10, 20, 40, 80, 160];
const DIRECTIONS = 8;

/** Whether every drawn shot and station is `CLEARANCE_M` or more from `p`. */
function isClear(data: SurveyData, p: PlanPoint): boolean {
  const { stationCoords, stationLineIds, stationIndices, stationCount } = data;
  for (let g = 0; g < stationCount; g++) {
    const ax = stationCoords[g * 3]! - p.x;
    const ay = stationCoords[g * 3 + 1]! - p.y;
    // The shot to the line's next station, stored right after it; a line's
    // last station stands for itself.
    const onLine =
      g + 1 < stationCount &&
      stationLineIds[g + 1] === stationLineIds[g] &&
      stationIndices[g + 1] === stationIndices[g]! + 1;
    const dx = onLine ? stationCoords[g * 3 + 3]! - p.x - ax : 0;
    const dy = onLine ? stationCoords[g * 3 + 4]! - p.y - ay : 0;
    const length2 = dx * dx + dy * dy;
    const t = length2 === 0 ? 0 : Math.min(1, Math.max(0, -(ax * dx + ay * dy) / length2));
    if (Math.hypot(ax + t * dx, ay + t * dy) < CLEARANCE_M) return false;
  }
  return true;
}

/**
 * `center`, or the nearest spot around it that is clear of the survey: a line
 * joined to nothing whose first station sat on another line would look joined
 * to it. The map is usually centered ON a line (Follow keeps the active row
 * there). Rounded to the centimetre: the camera's own digits mean nothing.
 */
export function unjoinedStart(center: PlanPoint, data: SurveyData | null | undefined): PlanPoint {
  const round = (p: PlanPoint): PlanPoint => ({ x: Math.round(p.x * 100) / 100 + 0, y: Math.round(p.y * 100) / 100 + 0 });
  if (!data || data.stationCount === 0 || isClear(data, center)) return round(center);
  for (const radius of RADII_M) {
    for (let i = 0; i < DIRECTIONS; i++) {
      const angle = (i * 2 * Math.PI) / DIRECTIONS;
      const spot = { x: center.x + radius * Math.cos(angle), y: center.y + radius * Math.sin(angle) };
      if (isClear(data, spot)) return round(spot);
    }
  }
  return round(center);
}

import type { PathShot, StationRef } from '../../../types/project';
import type { MeasurePoint, MeasureSegment } from './customRender/measurePathTessellate';
import type { SurveyGeometryIndex, VisibleKinds } from './geometryIndex';

/** The ruler's path as the backend reports it, from its first point on. */
export interface RulerPath {
  shots: PathShot[];
  stations: StationRef[];
}

/** A stretch of the path, drawn from `a` to `b` in the direction of travel. */
export interface RulerSegment extends MeasureSegment {
  /** Along-line distance from the start of the measurement at `a` and `b`. */
  fromA: [number, number];
}

const lerp = (a: [number, number], b: [number, number], t: number): [number, number] => [
  a[0] + t * (b[0] - a[0]),
  a[1] + t * (b[1] - a[1]),
];

/**
 * What to draw of a ruler path: its visible stretches, and a ring at either end
 * whose stretch is drawn. A hidden stretch leaves a gap but keeps its length, so
 * the bands after it still count from the start. With no stretch on screen
 * (shots hidden, or a path of no length) its visible stations are ringed.
 */
export function rulerGeometry(
  index: SurveyGeometryIndex,
  path: RulerPath,
  show: { shots: boolean; stations: boolean; kinds: VisibleKinds },
): { segments: RulerSegment[]; rings: MeasurePoint[] } {
  const drawn = show.shots ? index.pathShotEnds(path.shots, show.kinds) : [];
  const segments: RulerSegment[] = [];
  const rings: MeasurePoint[] = [];
  drawn.forEach((ends, i) => {
    if (!ends) return;
    const shot = path.shots[i]!;
    const a = lerp(ends.from, ends.to, shot.t_start);
    const b = lerp(ends.from, ends.to, shot.t_end);
    segments.push({ a, b, fromA: [shot.from_a_start, shot.from_a_end] });
    if (i === 0) rings.push({ center: a });
    if (i === drawn.length - 1) rings.push({ center: b });
  });
  if (segments.length === 0 && show.stations) {
    for (const ref of path.stations) {
      if (!index.isStationDrawn(ref, show.kinds)) continue;
      const center = index.stationCoords(ref);
      if (center) rings.push({ center });
    }
  }
  return { segments, rings };
}

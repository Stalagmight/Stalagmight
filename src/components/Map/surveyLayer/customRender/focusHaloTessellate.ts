/**
 * Focus-halo targets -> vertex buffers. Pure (no GL, no DOM). The geometry
 * comes from `buildMeasurePathBuffers`; this adds the per-vertex drag flags and
 * packs every group into one buffer pair, each group a range of the index
 * buffers. Groups draw in order, so a later one paints over an earlier one.
 */
import {
  buildMeasurePathBuffers,
  type MeasureCircleBuffers,
  type MeasureLineBuffers,
  type MeasurePoint,
  type MeasureSegment,
} from './measurePathTessellate';

/** A shot of a halo; `moveA` / `moveB` = that end follows the drag offset. */
export interface HaloSegment extends MeasureSegment {
  /** Radius (CSS px) of the gap around the stroke. */
  inner: number;
  /** Radius of the gap around the station marker at either end; the outline
   *  swells smoothly from `inner` to it. 0 = no marker is drawn there. */
  innerA: number;
  innerB: number;
  moveA?: boolean;
  moveB?: boolean;
}

/** A station of a halo; `move` = it follows the drag offset. */
export interface HaloPoint extends MeasurePoint {
  /** Radius (CSS px) of the gap around the marker. */
  inner: number;
  move?: boolean;
}

/** RGB, each channel 0..1. */
export type HaloRgb = readonly [number, number, number];

/** How one group is drawn, from the inside out. Sizes are CSS px. */
export interface HaloStyle {
  /** Width of the opaque casing around the gap. */
  casingPx: number;
  /** Width of the opaque accent rim around the casing. */
  rimPx: number;
  /** Steady reach and strength of the glow beyond the rim. */
  glowPx: number;
  glowAlpha: number;
  gap: HaloRgb;
  casing: HaloRgb;
  /** The rim and the glow. */
  accent: HaloRgb;
  /** The arrival pulse animates this group (the selection, not the hover). */
  pulses: boolean;
}

export interface HaloGroup {
  segments: HaloSegment[];
  points: HaloPoint[];
  style: HaloStyle;
}

/** One group's slice of the shared index buffers, counted in indices. */
export interface HaloRange {
  lineStart: number;
  lineCount: number;
  circleStart: number;
  circleCount: number;
  style: HaloStyle;
}

export interface FocusHaloBuffers {
  anchorX: number;
  anchorY: number;
  line: MeasureLineBuffers;
  circle: MeasureCircleBuffers;
  /** Per-vertex gap radii: (stroke, end A, end B) of a shot, one of a station. */
  lineInner: Float32Array;
  circleInner: Float32Array;
  /** Per-vertex drag flags (0 / 1), parallel to `line` / `circle`. */
  moveA: Float32Array;
  moveB: Float32Array;
  move: Float32Array;
  ranges: HaloRange[];
}

const VERTS = 4;
const INDICES = 6;

/** `size` floats per item, repeated for each of its vertices. */
function perVertex<T>(items: readonly T[], size: number, read: (item: T) => readonly number[]): Float32Array {
  const out = new Float32Array(items.length * VERTS * size);
  items.forEach((item, i) => {
    const values = read(item);
    for (let v = 0; v < VERTS; v++) out.set(values, (i * VERTS + v) * size);
  });
  return out;
}

export function buildFocusHaloBuffers(groups: readonly HaloGroup[]): FocusHaloBuffers {
  const segments = groups.flatMap((g) => g.segments);
  const points = groups.flatMap((g) => g.points);
  let lineStart = 0;
  let circleStart = 0;
  const ranges = groups.map((g): HaloRange => {
    const lineCount = g.segments.length * INDICES;
    const circleCount = g.points.length * INDICES;
    const range = { lineStart, lineCount, circleStart, circleCount, style: g.style };
    lineStart += lineCount;
    circleStart += circleCount;
    return range;
  });
  return {
    ...buildMeasurePathBuffers(segments, points),
    lineInner: perVertex(segments, 3, (s) => [s.inner, s.innerA, s.innerB]),
    circleInner: perVertex(points, 1, (p) => [p.inner]),
    moveA: perVertex(segments, 1, (s) => [s.moveA ? 1 : 0]),
    moveB: perVertex(segments, 1, (s) => [s.moveB ? 1 : 0]),
    move: perVertex(points, 1, (p) => [p.move ? 1 : 0]),
    ranges,
  };
}

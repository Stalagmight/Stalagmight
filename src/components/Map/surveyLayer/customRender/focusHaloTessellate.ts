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
  moveA?: boolean;
  moveB?: boolean;
}

/** A station of a halo; `move` = it follows the drag offset. */
export interface HaloPoint extends MeasurePoint {
  move?: boolean;
}

/** RGB, each channel 0..1. */
export type HaloRgb = readonly [number, number, number];

/** How one group is drawn, from the inside out. Sizes are CSS px. */
export interface HaloStyle {
  /** Radius of the background-colored gap the feature sits in. */
  innerPx: number;
  /** Width of the opaque casing around the gap. */
  casingPx: number;
  /** Steady reach and strength of the glow beyond the casing. */
  glowPx: number;
  glowAlpha: number;
  gap: HaloRgb;
  casing: HaloRgb;
  glow: HaloRgb;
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
  /** Per-vertex drag flags (0 / 1), parallel to `line` / `circle`. */
  moveA: Float32Array;
  moveB: Float32Array;
  move: Float32Array;
  ranges: HaloRange[];
}

const VERTS = 4;
const INDICES = 6;

function flags<T>(items: readonly T[], moves: (item: T) => boolean | undefined): Float32Array {
  const out = new Float32Array(items.length * VERTS);
  items.forEach((item, i) => {
    if (moves(item)) out.fill(1, i * VERTS, (i + 1) * VERTS);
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
    moveA: flags(segments, (s) => s.moveA),
    moveB: flags(segments, (s) => s.moveB),
    move: flags(points, (p) => p.move),
    ranges,
  };
}

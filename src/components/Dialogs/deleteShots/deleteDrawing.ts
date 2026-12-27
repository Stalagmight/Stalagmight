/**
 * The plan sketch of one choice of the Delete Shot(s) dialog: the same piece
 * of cave after the delete, with where things were dashed. Pure geometry:
 * positions in, SVG coordinates out.
 *
 * It shows the shots and a few stations either side (a long line would shrink
 * the change to nothing), and the start of each line that branches off there.
 * Both choices share one scale and one frame, so they compare at a glance.
 * North is up. A change too small to see is left to the rows below it, which
 * say everything the sketch shows.
 */
import type { DeleteOutcome } from '../../../types/commands';
import type { StationRef } from '../../../types/project';
import { moveOf, type DeleteChoice, type DeleteOutcomes, type DeleteTarget } from './deleteOutcome';

export const DRAWING_WIDTH = 384;
export const DRAWING_HEIGHT = 176;

/** Stations drawn either side of the shots, and along a branch. */
const REACH = 4;
const BRANCH_REACH = 2;
const MAX_BRANCHES = 4;
/** Stations inside a deleted range are drawn up to this many. */
const MAX_INSIDE = 24;
/** Below this extent (metres) a piece has no plan view to draw: a shaft. */
const MIN_EXTENT_M = 0.01;
const PAD_X = 34;
const PAD_Y = 26;
/** The shortest move drawn with an arrow (px). */
const MIN_ARROW = 12;
/** How far an arrow keeps from a line it runs along, and from its ends. */
const ARROW_OFFSET = 7;
const ARROW_TRIM = 5;
const ARROW_CLEAR = 5;
const STUB = 16;
const MAX_LABEL = 14;
const CHAR_WIDTH = 6;
const LABEL_HEIGHT = 11;

export type Point = readonly [number, number];

export interface DrawnPath {
  color: string;
  points: Point[];
}

export interface DrawnLabel {
  text: string;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
  /** A line's own colour for its name; null for the text colour. */
  color: string | null;
  /** Not a name: the width of the gap. */
  muted?: boolean;
}

export interface DeleteDrawing {
  /** The lines as the choice leaves them. */
  paths: DrawnPath[];
  /** Where the line goes on past the sketch. */
  stubs: DrawnPath[];
  /** Stretches of line that moved or went, where they were. */
  ghosts: DrawnPath[];
  stations: { at: Point; color: string }[];
  /** Where moved and removed stations were. */
  ghostStations: { at: Point; color: string }[];
  /** From where a station was to where it is. */
  arrows: { from: Point; to: Point }[];
  labels: DrawnLabel[];
}

export interface DrawingInput {
  target: DeleteTarget;
  outcomes: DeleteOutcomes;
  /** A station's position now, metres east and north. */
  at: (ref: StationRef) => Point | null;
  name: (ref: StationRef) => string;
  /** The other slots of the station at `ref`. */
  others: (ref: StationRef) => readonly StationRef[];
  /** How many shots a line has. */
  shotsOf: (lineId: number) => number;
  lineName: (lineId: number) => string;
  colorOf: (lineId: number) => string;
  /** The colour a split's second half gets. */
  secondColor: string;
  /** The label of the gap a split leaves, from its width in metres. */
  gapText: (metres: number) => string;
  /** The depth difference across the gap, which its width includes. */
  gapDepth: number;
}

interface Branch {
  lineId: number;
  /** Station indices, in line order. */
  indices: number[];
  /** Whether the end drawn last is the far one (else the first is). */
  farLast: boolean;
}

const range = (from: number, to: number) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const shorten = (text: string) => (text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text);
const distance = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);

function branchesAlong({ target, others, shotsOf }: DrawingInput, indices: readonly number[]): Branch[] {
  // Those at the shots first: they are what the choice is about.
  const near = (i: number) => (i >= target.start && i <= target.end + 1 ? 0 : 1);
  const seen = new Set([target.lineId]);
  const branches: Branch[] = [];
  for (const index of [...indices].sort((a, b) => near(b) === near(a) ? a - b : near(a) - near(b))) {
    for (const slot of others({ line_id: target.lineId, station_index: index })) {
      if (seen.has(slot.line_id) || branches.length === MAX_BRANCHES) continue;
      seen.add(slot.line_id);
      const from = Math.max(0, slot.station_index - BRANCH_REACH);
      const to = Math.min(shotsOf(slot.line_id), slot.station_index + BRANCH_REACH);
      branches.push({ lineId: slot.line_id, indices: range(from, to), farLast: to > slot.station_index });
    }
  }
  return branches;
}

/** Collects label boxes and finds each new one the spot that hides least. */
class LabelPlacer {
  private readonly taken: [number, number, number, number][] = [];
  readonly labels: DrawnLabel[] = [];

  constructor(private readonly dots: readonly Point[], private readonly paths: readonly DrawnPath[]) {}

  private cost([x0, y0, x1, y1]: [number, number, number, number]): number {
    if (x0 < 2 || y0 < 1 || x1 > DRAWING_WIDTH - 2 || y1 > DRAWING_HEIGHT - 2) return Infinity;
    if (this.taken.some(([a0, b0, a1, b1]) => x0 < a1 && a0 < x1 && y0 < b1 && b0 < y1)) return Infinity;
    const inside = ([x, y]: Point) => x > x0 - 2 && x < x1 + 2 && y > y0 - 2 && y < y1 + 2;
    let cost = this.dots.filter(inside).length * 4;
    for (const { points } of this.paths) {
      for (let i = 1; i < points.length; i++) {
        const [a, b] = [points[i - 1]!, points[i]!];
        const steps = Math.min(200, Math.ceil(distance(a, b) / 4));
        for (let k = 0; k <= steps; k++) {
          const f = steps === 0 ? 0 : k / steps;
          if (inside([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f])) cost += 1;
        }
      }
    }
    return cost;
  }

  /** Label the point; dropped when every spot is taken or outside. */
  place(at: Point, raw: string, look: { color?: string; muted?: boolean } = {}): void {
    const text = shorten(raw);
    const width = text.length * CHAR_WIDTH;
    const [x, y] = at;
    const spots = [
      { x, y: y - 8, anchor: 'middle' },
      { x, y: y + 8 + LABEL_HEIGHT, anchor: 'middle' },
      { x: x + 8, y: y + 4, anchor: 'start' },
      { x: x - 8, y: y + 4, anchor: 'end' },
      { x: x + 6, y: y - 6, anchor: 'start' },
      { x: x + 6, y: y + 6 + LABEL_HEIGHT, anchor: 'start' },
      { x: x - 6, y: y - 6, anchor: 'end' },
      { x: x - 6, y: y + 6 + LABEL_HEIGHT, anchor: 'end' },
    ] as const;
    let best: { spot: (typeof spots)[number]; box: [number, number, number, number]; cost: number } | null = null;
    for (const [i, spot] of spots.entries()) {
      const left = spot.anchor === 'start' ? spot.x : spot.anchor === 'end' ? spot.x - width : spot.x - width / 2;
      const box: [number, number, number, number] = [left, spot.y - LABEL_HEIGHT + 2, left + width, spot.y + 1];
      const cost = this.cost(box) + i * 0.5;
      if (cost < (best?.cost ?? Infinity)) best = { spot, box, cost };
    }
    if (!best) return;
    this.taken.push(best.box);
    this.labels.push({ text, x: best.spot.x, y: best.spot.y, anchor: best.spot.anchor, color: null, ...look });
  }
}

/** Consecutive indices for which `keep(i, i + 1)` holds, as runs of stations. */
function runsOf(indices: readonly number[], keep: (a: number, b: number) => boolean): number[][] {
  const runs: number[][] = [];
  for (let k = 1; k < indices.length; k++) {
    const [a, b] = [indices[k - 1]!, indices[k]!];
    if (!keep(a, b)) continue;
    const run = runs[runs.length - 1];
    if (run && run[run.length - 1] === a) run.push(b);
    else runs.push([a, b]);
  }
  return runs;
}

/**
 * The sketch of `choice`, or null when there is nothing to draw from above:
 * the stations are not placed, or lie straight over one another.
 */
export function deleteDrawing(input: DrawingInput, choice: DeleteChoice): DeleteDrawing | null {
  const { target, outcomes, at, name, colorOf } = input;
  const { lineId, start, end, total } = target;
  const outcome = outcomes[choice];
  if (!outcome) return null;
  const slot = (index: number, line = lineId): StationRef => ({ line_id: line, station_index: index });

  const first = Math.max(0, start - REACH);
  const last = Math.min(total, end + 1 + REACH);
  const shown = range(first, last).filter((i) => i <= start + MAX_INSIDE || i > end);
  const branches = branchesAlong(input, shown);
  const drawn = [...shown.map((i) => slot(i)), ...branches.flatMap((b) => b.indices.map((i) => slot(i, b.lineId)))];
  if (drawn.some((ref) => at(ref) === null)) return null;

  const before = (ref: StationRef) => at(ref)!;
  const after = (ref: StationRef, of: DeleteOutcome = outcome): Point => {
    const [x, y] = before(ref);
    const move = moveOf(of, ref);
    return move ? [x + move.east_m, y + move.north_m] : [x, y];
  };

  // One frame for both choices.
  const points = drawn.flatMap((ref) => [before(ref), ...Object.values(outcomes).map((o) => after(ref, o))]);
  const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
  const [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  if (Math.max(maxX - minX, maxY - minY) < MIN_EXTENT_M) return null;
  const scale = Math.min(
    (DRAWING_WIDTH - 2 * PAD_X) / Math.max(maxX - minX, MIN_EXTENT_M),
    (DRAWING_HEIGHT - 2 * PAD_Y) / Math.max(maxY - minY, MIN_EXTENT_M),
  );
  const px = ([x, y]: Point): Point => [
    DRAWING_WIDTH / 2 + (x - (minX + maxX) / 2) * scale,
    DRAWING_HEIGHT / 2 - (y - (minY + maxY) / 2) * scale,
  ];

  const removed = new Set(outcome.removed_stations.map((r) => r.station_index));
  const moved = (ref: StationRef) => moveOf(outcome, ref) !== undefined;
  const lineColor = colorOf(lineId);
  const isTail = (index: number) => choice === 'split' && index > end;
  const colorAt = (index: number) => (isTail(index) ? input.secondColor : lineColor);

  const paths: DrawnPath[] = [];
  const stubs: DrawnPath[] = [];
  const ghosts: DrawnPath[] = [];
  const stations: DeleteDrawing['stations'] = [];
  const ghostStations: DeleteDrawing['ghostStations'] = [];
  const arrows: DeleteDrawing['arrows'] = [];

  // The branches under the line itself, as the map draws a junction.
  for (const branch of branches) {
    const color = colorOf(branch.lineId);
    const refs = branch.indices.map((i) => slot(i, branch.lineId));
    paths.push({ color, points: refs.map((r) => px(after(r))) });
    const gone = runsOf(branch.indices, (a, b) => moved(slot(a, branch.lineId)) || moved(slot(b, branch.lineId)));
    for (const run of gone) ghosts.push({ color, points: run.map((i) => px(before(slot(i, branch.lineId)))) });
    for (const ref of refs) stations.push({ at: px(after(ref)), color });
  }

  const kept = shown.filter((i) => !removed.has(i));
  const pieces = choice === 'split' ? [kept.filter((i) => !isTail(i)), kept.filter(isTail)] : [kept];
  for (const piece of pieces) {
    if (piece.length === 0) continue;
    const color = colorAt(piece[0]!);
    paths.push({ color, points: piece.map((i) => px(after(slot(i)))) });
  }
  for (const i of kept) stations.push({ at: px(after(slot(i))), color: colorAt(i) });

  // Where the line was: every stretch whose shot or whose ends changed. The
  // shots a split takes leave a gap, not a dashed line across it.
  const wasHere = (a: number, b: number) => {
    const deleted = a >= start && a <= end;
    if (choice === 'split') return !deleted && (moved(slot(a)) || moved(slot(b)));
    return deleted || removed.has(a) || removed.has(b) || moved(slot(a)) || moved(slot(b));
  };
  for (const run of runsOf(shown, wasHere)) {
    ghosts.push({ color: lineColor, points: run.map((i) => px(before(slot(i)))) });
  }
  const onBranch = new Set(branches.flatMap((b) => outcome.removed_merges
    .filter((m) => m.station_b.line_id === b.lineId)
    .map((m) => m.station_a.station_index)));
  for (const i of shown) {
    const gone = removed.has(i) && choice === 'shift' && !onBranch.has(i);
    if (gone || (!removed.has(i) && moved(slot(i)))) {
      ghostStations.push({ at: px(before(slot(i))), color: lineColor });
    }
    if (removed.has(i) || !moved(slot(i))) continue;
    const arrow = arrowOf(px(before(slot(i))), px(after(slot(i))), paths);
    if (arrow) arrows.push(arrow);
  }

  // The line goes on past the sketch.
  for (const [edge, next] of [[first, first - 1], [last, last + 1]] as const) {
    if (next < 0 || next > total || at(slot(next)) === null) continue;
    const [from, to] = [px(after(slot(edge))), px(after(slot(next)))];
    const length = distance(from, to);
    const f = length > STUB ? STUB / length : 1;
    const tip: Point = [from[0] + (to[0] - from[0]) * f, from[1] + (to[1] - from[1]) * f];
    if (length > 1) stubs.push({ color: colorAt(edge), points: [from, tip] });
  }

  // The stations at the shots first, then the ends of the sketch, so those
  // keep their names when there is not room for all.
  const placer = new LabelPlacer([...stations, ...ghostStations].map((s) => s.at), [...paths, ...ghosts]);
  const rank = (i: number) => Math.min(Math.abs(i - start), Math.abs(i - (end + 1)), i === first || i === last ? 1.5 : Infinity);
  if (choice === 'split') {
    const [a, b] = [after(slot(start)), after(slot(end + 1))];
    const width = Math.hypot(distance(a, b), input.gapDepth);
    const [pa, pb] = [px(a), px(b)];
    if (width > 0) placer.place([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2], input.gapText(width), { muted: true });
  }
  for (const i of [...shown].sort((a, b) => rank(a) - rank(b))) {
    if (!removed.has(i)) placer.place(px(after(slot(i))), name(slot(i)));
    else if (onBranch.has(i)) placer.place(px(before(slot(i))), name(slot(i)));
  }
  for (const { lineId: line, indices, farLast } of branches) {
    const tip = farLast ? indices[indices.length - 1]! : indices[0]!;
    placer.place(px(after(slot(tip, line))), input.lineName(line), { color: colorOf(line) });
  }
  return { paths, stubs, ghosts, stations, ghostStations, arrows, labels: placer.labels };
}

/** The distance from `p` to the segment `a`-`b`. */
function distanceTo(p: Point, a: Point, b: Point): number {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const square = dx * dx + dy * dy;
  const f = square === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / square));
  return distance(p, [a[0] + dx * f, a[1] + dy * f]);
}

/** The arrow of a move, from where the station was to where it is; beside
 *  that when a line runs the same way, so it does not lie on the line. Null
 *  when it would be too short to read. */
function arrowOf(from: Point, to: Point, paths: readonly DrawnPath[]): { from: Point; to: Point } | null {
  const length = distance(from, to);
  if (length < MIN_ARROW) return null;
  const middle: Point = [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2];
  const onLine = paths.some(({ points }) => points.some((p, i) => i > 0 && distanceTo(middle, points[i - 1]!, p) < ARROW_CLEAR));
  const offset = onLine ? ARROW_OFFSET : 0;
  const [ux, uy] = [(to[0] - from[0]) / length, (to[1] - from[1]) / length];
  // Below a sideways move, right of an upright one: names go above.
  const side = ux > 0 || (ux === 0 && uy < 0) ? 1 : -1;
  const [ox, oy] = [-uy * side * offset, ux * side * offset];
  return {
    from: [from[0] + ux * ARROW_TRIM + ox, from[1] + uy * ARROW_TRIM + oy],
    to: [to[0] - ux * ARROW_TRIM + ox, to[1] - uy * ARROW_TRIM + oy],
  };
}

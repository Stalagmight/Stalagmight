/** The sketches: what each choice leaves, on one scale, with where things were. */
import { describe, expect, it } from 'vitest';
import { identityLabels } from '../../../../utils/stationIdentity';
import { DRAWING_HEIGHT, DRAWING_WIDTH, deleteDrawing, type DeleteDrawing, type DrawingInput, type Point } from '../deleteDrawingGeometry';
import { FAR, LINES, MAIN, NORTH, SHIFT, SPLIT, STATIONS, outcome, ref } from './fixtures';

const labels = identityLabels({ stations: STATIONS as never, lines: LINES });
const colorOf = (id: number) => LINES.find((l) => l.id === id)!.color;
const SECOND = '#abcdef';

const input = (over: Partial<DrawingInput> = {}): DrawingInput => ({
  target: { lineId: MAIN, start: 2, end: 2, total: 6 },
  outcomes: { shift: SHIFT, split: SPLIT },
  at: (r) => {
    const s = STATIONS.find((x) => x.station_ref.line_id === r.line_id && x.station_ref.station_index === r.station_index);
    return s ? [s.coordinates.x, s.coordinates.y] : null;
  },
  name: labels.stationPill,
  others: (r) => labels.stationSlots(r).filter((s) => s.line_id !== r.line_id),
  shotsOf: (id) => LINES.find((l) => l.id === id)!.shots.length,
  lineName: labels.lineName,
  colorOf,
  secondColor: SECOND,
  gapText: (width) => `gap ${width.toFixed(1)}`,
  gapDepth: 0,
  ...over,
});

const pathsIn = (drawing: DeleteDrawing, color: string) => drawing.paths.filter((p) => p.color === color).map((p) => p.points);
const label = (drawing: DeleteDrawing, text: string) => drawing.labels.find((l) => l.text === text);
const everyPoint = (d: DeleteDrawing): Point[] => [
  ...d.paths, ...d.stubs, ...d.ghosts].flatMap((p) => p.points).concat(d.stations.map((s) => s.at), d.ghostStations.map((s) => s.at), d.arrows.flatMap((a) => [a.from, a.to]));

describe('deleteDrawing', () => {
  const split = deleteDrawing(input(), 'split')!;
  const shift = deleteDrawing(input(), 'shift')!;

  it('splits the line into its two halves, in their colours, with the gap named', () => {
    const [main] = pathsIn(split, colorOf(MAIN));
    const [second] = pathsIn(split, SECOND);
    expect(main).toHaveLength(3);
    expect(second).toHaveLength(4);
    expect(label(split, 'gap 10.0')).toBeDefined();
    // Nothing moved, so nothing is dashed and no arrow is drawn.
    expect(split.ghosts).toEqual([]);
    expect(split.arrows).toEqual([]);
  });

  it('closes the gap: one line without the station, the rest moved, where it was dashed', () => {
    const [main] = pathsIn(shift, colorOf(MAIN));
    expect(main).toHaveLength(6);
    expect(pathsIn(shift, SECOND)).toEqual([]);
    // M2 is where it was in the other sketch: one scale for both.
    expect(main![2]).toEqual(pathsIn(split, colorOf(MAIN))[0]![2]);
    // M4 is one shot further west than in the split.
    const m4 = pathsIn(split, SECOND)[0]![1]!;
    expect(main![3]![0]).toBeLessThan(m4[0]);
    const mainGhost = shift.ghosts.find((g) => g.color === colorOf(MAIN))!;
    expect(mainGhost.points).toHaveLength(5);
    expect(shift.ghostStations).toHaveLength(3);
    expect(shift.arrows).toHaveLength(3);
    for (const { from, to } of shift.arrows) expect(to[0]).toBeLessThan(from[0]);
  });

  it('draws the lines that branch off: one that stays, one that comes along', () => {
    expect(pathsIn(shift, colorOf(NORTH))).toEqual(pathsIn(split, colorOf(NORTH)));
    expect(pathsIn(shift, colorOf(FAR))).not.toEqual(pathsIn(split, colorOf(FAR)));
    expect(label(shift, 'North branch')?.color).toBe(colorOf(NORTH));
    // The station it kept is still named, though it left the line.
    expect(label(shift, 'M3')).toBeDefined();
  });

  it('keeps everything inside the frame, and no two labels on each other', () => {
    for (const drawing of [split, shift]) {
      for (const [x, y] of everyPoint(drawing)) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(DRAWING_WIDTH);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(DRAWING_HEIGHT);
      }
      const spots = drawing.labels.map((l) => `${Math.round(l.x)},${Math.round(l.y)}`);
      expect(new Set(spots).size).toBe(spots.length);
    }
  });

  it('crops a long line to a few stations either side and says it goes on', () => {
    const long = input({
      target: { lineId: MAIN, start: 50, end: 50, total: 100 },
      outcomes: { shift: outcome({ removed_stations: [ref(MAIN, 51)] }), split: SPLIT },
      at: (r) => [r.station_index * 10, r.station_index % 3],
      others: () => [],
      shotsOf: () => 100,
      name: (r) => String(r.station_index),
    });
    const drawing = deleteDrawing(long, 'split')!;
    expect(drawing.stations).toHaveLength(10);
    expect(drawing.stubs).toHaveLength(2);
    for (const { points } of drawing.stubs) expect(points[1]![0]).toBeGreaterThanOrEqual(0);
  });

  it('draws a deleted range as one gap, and its stations as gone when it closes', () => {
    const range = input({
      target: { lineId: MAIN, start: 1, end: 3, total: 6 },
      outcomes: {
        shift: outcome({
          removed_stations: [2, 3, 4].map((i) => ref(MAIN, i)),
          moves: [{ east_m: -30, north_m: 0, stations: [{ line_id: MAIN, first: 5, last: 6 }] }],
        }),
        split: outcome({ removed_stations: [2, 3].map((i) => ref(MAIN, i)) }),
      },
      others: () => [],
    });
    const cut = deleteDrawing(range, 'split')!;
    expect(cut.stations).toHaveLength(5);
    expect(label(cut, 'gap 30.0')).toBeDefined();
    const closed = deleteDrawing(range, 'shift')!;
    expect(pathsIn(closed, colorOf(MAIN))[0]).toHaveLength(4);
    // Three stations gone and two moved.
    expect(closed.ghostStations).toHaveLength(5);
  });

  it('counts the depth across the gap: a vertical shot leaves one too', () => {
    const at = (r: { line_id: number; station_index: number }): Point =>
      [r.station_index > 2 ? (r.station_index - 1) * 10 : r.station_index * 10, 0];
    const drawing = deleteDrawing(input({ at, others: () => [], gapDepth: 12 }), 'split')!;
    expect(label(drawing, 'gap 12.0')).toBeDefined();
  });

  it('has nothing to draw for a shaft, an unplaced station or an unanswered choice', () => {
    expect(deleteDrawing(input({ at: () => [5, 5], outcomes: { split: SPLIT } }), 'split')).toBeNull();
    expect(deleteDrawing(input({ at: () => null }), 'split')).toBeNull();
    expect(deleteDrawing(input({ outcomes: { split: SPLIT } }), 'shift')).toBeNull();
  });
});

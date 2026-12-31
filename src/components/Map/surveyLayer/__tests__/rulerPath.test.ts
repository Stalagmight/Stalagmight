import { describe, expect, it } from 'vitest';
import type { PathShot } from '../../../../types/project';
import type { SurveyGeometryIndex } from '../geometryIndex';
import { rulerGeometry } from '../rulerPath';

/** Shot `n` runs from (n, 0) to (n + 1, 0); station `n` sits at (n, 0). */
function index(hidden: number[] = []): SurveyGeometryIndex {
  return {
    pathShotEnds: (shots: PathShot[]) =>
      shots.map((s) => (hidden.includes(s.shot_id) ? null : { from: [s.shot_id, 0], to: [s.shot_id + 1, 0] })),
    isStationDrawn: () => true,
    stationCoords: (ref: { station_index: number }) => [ref.station_index, 0],
  } as unknown as SurveyGeometryIndex;
}

const shot = (shot_id: number, t_start: number, t_end: number, from: number, to: number): PathShot => ({
  line_id: 1, shot_id, t_start, t_end, from_a_start: from, from_a_end: to,
});
const kinds = { jump: true, reference: true };
const all = { shots: true, stations: true, kinds };
const stations = [2, 1].map((station_index) => ({ line_id: 1, station_index }));

/** From three quarters along shot 2 back to a quarter along shot 0. */
const path = {
  shots: [shot(2, 0.75, 0, 0, 7.5), shot(1, 1, 0, 7.5, 17.5), shot(0, 1, 0.25, 17.5, 25)],
  stations,
};

describe('rulerGeometry', () => {
  it('draws only the part of a shot the path covers, in the direction of travel', () => {
    const { segments, rings } = rulerGeometry(index(), path, all);
    expect(segments).toEqual([
      { a: [2.75, 0], b: [2, 0], fromA: [0, 7.5] },
      { a: [2, 0], b: [1, 0], fromA: [7.5, 17.5] },
      { a: [1, 0], b: [0.25, 0], fromA: [17.5, 25] },
    ]);
    expect(rings).toEqual([{ center: [2.75, 0] }, { center: [0.25, 0] }]);
  });

  it('keeps counting across a hidden shot', () => {
    const { segments, rings } = rulerGeometry(index([1]), path, all);
    expect(segments.map((s) => s.fromA)).toEqual([[0, 7.5], [17.5, 25]]);
    expect(rings).toHaveLength(2);
  });

  it('rings no end whose shot is hidden', () => {
    const { rings } = rulerGeometry(index([2]), path, all);
    expect(rings).toEqual([{ center: [0.25, 0] }]);
  });

  it('rings the stations when no shots are drawn, and nothing when they are off too', () => {
    const noShots = { ...all, shots: false };
    expect(rulerGeometry(index(), path, noShots)).toEqual({
      segments: [],
      rings: [{ center: [2, 0] }, { center: [1, 0] }],
    });
    expect(rulerGeometry(index(), path, { ...noShots, stations: false }).rings).toEqual([]);
  });
});

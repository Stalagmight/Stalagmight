import { describe, expect, it } from 'vitest';
import { buildFocusHaloBuffers, type HaloGroup, type HaloStyle } from '../focusHaloTessellate';
import { buildMeasurePathBuffers } from '../measurePathTessellate';

const style = { innerPx: 1 } as HaloStyle;
const other = { innerPx: 2 } as HaloStyle;

describe('buildFocusHaloBuffers', () => {
  const groups: HaloGroup[] = [
    { segments: [{ a: [0, 0], b: [1, 0] }, { a: [1, 0], b: [2, 0], moveA: true }], points: [], style },
    { segments: [{ a: [5, 5], b: [6, 5], moveA: true, moveB: true }], points: [{ center: [5, 5], move: true }], style: other },
    { segments: [], points: [{ center: [7, 7] }], style },
  ];
  const built = buildFocusHaloBuffers(groups);

  it('packs every group into the shared measure-path geometry', () => {
    const flat = buildMeasurePathBuffers(groups.flatMap((g) => g.segments), groups.flatMap((g) => g.points));
    expect(built.line).toEqual(flat.line);
    expect(built.circle).toEqual(flat.circle);
    expect([built.anchorX, built.anchorY]).toEqual([flat.anchorX, flat.anchorY]);
  });

  it('gives each group a contiguous slice, in draw order', () => {
    expect(built.ranges).toEqual([
      { lineStart: 0, lineCount: 12, circleStart: 0, circleCount: 0, style },
      { lineStart: 12, lineCount: 6, circleStart: 0, circleCount: 6, style: other },
      { lineStart: 18, lineCount: 0, circleStart: 6, circleCount: 6, style },
    ]);
  });

  it('flags all four vertices of an end that moves', () => {
    expect([...built.moveA]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1]);
    expect([...built.moveB]).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1]);
    expect([...built.move]).toEqual([1, 1, 1, 1, 0, 0, 0, 0]);
  });
});

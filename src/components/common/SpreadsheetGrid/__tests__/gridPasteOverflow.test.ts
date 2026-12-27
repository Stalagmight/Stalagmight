import { describe, expect, it, vi } from 'vitest';
import { placePaste, type Rect } from '../gridGeometry';
import { lineRules, splitPaste, type OverflowInput } from '../gridPasteOverflow';
import { shiftRow } from '../useGridStaging';
import { NOT_APPLICABLE } from '../gridApplicable';

/**
 * Two groups of interleaved rows, as the Data workspace lists two lines:
 * station and shot rows, a header (H) opening the second group. Column 0 is a
 * shot reading, column 1 (a comment) is on both kinds.
 */
const ROWS = ['a.st', 'a.sh', 'a.st', 'a.sh', 'a.st', 'b.H', 'b.st', 'b.sh', 'b.st', 'b.sh', 'b.st'];
const kindOf = (r: number) => ROWS[r]!.slice(2);
const has = (r: number, c: number) => (c === 0 ? kindOf(r) === 'sh' : kindOf(r) !== 'H');
const rowTakes = (r: number, c0: number, c1: number) => (c0 <= 0 && has(r, 0)) || (c1 >= 1 && has(r, 1));
const at = (r: number, c: number): Rect => ({ r0: r, r1: r, c0: c, c1: c });

function split(clip: string[][], rect: Rect, over: Partial<OverflowInput> = {}) {
  const c1 = rect.c0 + (clip[0]?.length ?? 1) - 1;
  const own = !!over.stash;
  const { lineFits, needs } = lineRules({ clip, from: rect.r0, c0: rect.c0, rowCount: ROWS.length, takes: (r) => rowTakes(r, rect.c0, c1), has, own });
  const placed = placePaste(clip, rect, ROWS.length, 2, false, own ? undefined : rowTakes, own ? undefined : lineFits);
  return splitPaste({
    clip, placed, rect, colKeys: ['length', 'comment'], rowCount: ROWS.length, stash: null, cutRect: null,
    groupOf: (r) => ROWS[r]!.charCodeAt(0), rowTakes, lineFits, needs, ...over,
  });
}
const texts = (o: ReturnType<typeof split>['overflow']) => o?.lines.map((cells) => cells.map((c) => c && c.text));

describe('placePaste: lineFits', () => {
  it('puts whole shots on the shots although station rows take a comment too', () => {
    const { inside, overflow } = split([['3', 'mud'], ['4', '']], at(1, 0));
    expect([...inside]).toEqual([1, 3]);
    expect(overflow).toBeNull();
  });

  it('keeps a comment column positional, and a line that fits no row where it is', () => {
    expect([...split([['a'], ['b'], ['c']], at(1, 1)).inside]).toEqual([1, 2, 3]);
    const { lines } = placePaste([['x']], { ...at(0, 0), c1: 0 }, 3, 1, false, () => true, () => false);
    expect(lines).toEqual([{ r: 0, i: 0 }]);
  });
});

describe('lineRules: a blank line, or one with only a comment', () => {
  const land = (clip: string[][]) => {
    const { overflow, inside } = split(clip, at(1, 0));
    return { rows: [...inside], out: overflow?.outside.map((p) => p.row) ?? [], needs: overflow?.needs };
  };

  it('among whole shots is a shot without readings: it takes a shot row, and the shots after it stay in place', () => {
    // 5 a / 6 b / blank / 7 c: the blank is the third shot, not the station after the second.
    expect(land([['5', 'a'], ['6', 'b'], ['', ''], ['7', 'c']])).toEqual({ rows: [1, 3], out: [7, 9], needs: [0, 1] });
    expect(land([['5', 'a'], ['6', ''], ['', 'note']])).toEqual({ rows: [1, 3], out: [7], needs: [0, 1] });
  });

  it('between every two full lines is the station row it was copied from', () => {
    expect(land([['5', 'a'], ['', 'knot'], ['6', 'b'], ['', '']])).toMatchObject({ rows: [1, 2, 3, 4], out: [] });
  });

  it('stays the station row when the shot after it is blank too: a copy of this table with a gap in it', () => {
    expect(land([['5', 'a'], ['', ''], ['', ''], ['', 'knot'], ['6', 'b']])).toEqual({ rows: [1, 2, 3, 4], out: [7], needs: null });
  });

  it('in the grid\'s own copy is always the row it was copied from', () => {
    // Two lines without a station row between them: the copy spans a header.
    const clip = [['5', 'a'], ['6', 'b'], ['', 'knot'], ['7', 'c']];
    const stash = { values: clip, colKeys: ['length', 'comment'] };
    const from = { clip, from: 1, c0: 0, rowCount: ROWS.length, takes: () => true, has };
    expect(lineRules({ ...from, own: true }).needs).toBeNull();
    expect(lineRules({ ...from, own: false }).needs).toEqual([0, 1]);
    expect(split(clip, at(4, 0), { stash }).overflow?.outside.map((p) => p.row)).toEqual([7, 8, 9]);
  });

  it('a comment column alone has no full lines: it stays one line per row', () => {
    expect([...split([['a'], [''], ['c']], at(1, 1)).inside]).toEqual([1, 2, 3]);
  });
});

describe('splitPaste', () => {
  it('an exact fit has no overflow', () => {
    const { inside, overflow } = split([['1'], ['2']], at(1, 0));
    expect([...inside]).toEqual([1, 3]);
    expect(overflow).toBeNull();
  });

  it('one row too many: it goes to the next group, past the header and station', () => {
    const { overflow } = split([['1'], ['2'], ['3']], at(1, 0));
    expect(overflow).toMatchObject({
      startRow: 1,
      colKeys: ['length'],
      inside: [{ line: 0, row: 1 }, { line: 1, row: 3 }],
      outside: [{ line: 2, row: 7 }],
      fills: false,
    });
    expect(texts(overflow)).toEqual([['1'], ['2'], ['3']]);
  });

  it('lines past the last row have no place, and are still counted', () => {
    const { overflow } = split([['1'], ['2'], ['3'], ['4'], ['5'], ['6']], at(1, 0));
    expect(overflow!.lines).toHaveLength(6);
    expect(overflow!.outside).toEqual([{ line: 2, row: 7 }, { line: 3, row: 9 }]);
  });

  it('starting below the last reading of a group, nothing is inside', () => {
    const { inside, overflow } = split([['1'], ['2']], at(4, 0));
    expect(inside.size).toBe(0);
    expect(overflow!.inside).toEqual([]);
    expect(overflow!.outside).toEqual([{ line: 0, row: 7 }, { line: 1, row: 9 }]);
  });

  it('blank lines after the end are no overflow; a blank between two values is', () => {
    expect(split([['1'], ['2'], [''], ['']], at(1, 0)).overflow).toBeNull();
    expect(texts(split([['1'], ['2'], [''], ['4']], at(1, 0)).overflow)).toEqual([['1'], ['2'], [''], ['4']]);
  });

  it('a value filling a selection over two groups is split by row', () => {
    const { overflow } = split([['9']], { r0: 1, r1: 9, c0: 0, c1: 0 });
    expect(overflow).toMatchObject({
      fills: true,
      inside: [{ line: 0, row: 1 }, { line: 1, row: 3 }],
      outside: [{ line: 2, row: 7 }, { line: 3, row: 9 }],
    });
    expect(texts(overflow)).toEqual([['9'], ['9'], ['9'], ['9']]);
  });

  describe("the grid's own copy", () => {
    // Shot, station, shot, station: the station cells held nothing.
    const values = [[1.25], [NOT_APPLICABLE], [2.5], [NOT_APPLICABLE]];
    const stash = { values, colKeys: ['length'] };
    const clip = [['1.3'], [''], ['2.5'], ['']];

    it('drops its gaps past the end instead of asking about them', () => {
      expect(split(clip.slice(0, 2), at(3, 0), { stash: { ...stash, values: values.slice(0, 2) } }).overflow).toBeNull();
    });

    it('lays the rest on the rows that can hold it, with its raw values and cut cells', () => {
      const { overflow } = split(clip, at(3, 0), { stash, cutRect: { r0: 6, r1: 9, c0: 0, c1: 0 } });
      // The first shot fits; its station gap keeps its place; the second goes on to group b.
      expect(overflow!.inside).toEqual([{ line: 0, row: 3 }, { line: 1, row: 4 }]);
      expect(overflow!.outside).toEqual([{ line: 2, row: 7 }]);
      expect(overflow!.lines[0]).toEqual([{ text: '1.3', source: { value: 1.25, colKey: 'length' }, cut: { row: 6, colKey: 'length' } }]);
      expect(overflow!.lines[1]).toEqual([null]);
      expect(overflow!.lines[2]![0]!.cut).toEqual({ row: 8, colKey: 'length' });
    });
  });
});

describe('shiftRow', () => {
  const drafts = { at: 5, count: 2, home: 1 };
  it('rows after inserted ones move with them', () => {
    expect([4, 5, 9].map((r) => shiftRow(r, null, drafts))).toEqual([4, 7, 11]);
    expect([4, 7, 11].map((r) => shiftRow(r, drafts, null))).toEqual([4, 5, 9]);
  });
  it('a row that was inserted goes home when they go, and stays while they stay', () => {
    expect(shiftRow(6, drafts, null)).toBe(1);
    expect(shiftRow(6, drafts, { ...drafts, count: 3 })).toBe(6);
  });
});

// A paste into its own group never asks the host for a row past the end.
it('groupOf is asked about existing rows only', () => {
  const groupOf = vi.fn((r: number) => ROWS[r]!.charCodeAt(0));
  split([['1'], ['2'], ['3'], ['4'], ['5']], at(1, 0), { groupOf });
  expect(groupOf.mock.calls.every(([r]) => r >= 0 && r < ROWS.length)).toBe(true);
});

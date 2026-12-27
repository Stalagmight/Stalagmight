/** The verdict on one pasted value, and the plan of a paste. */
import { describe, expect, it } from 'vitest';
import type { GridColumn } from '../types';
import { DEFAULT_GRID_LABELS } from '../gridLabels';
import { NOT_APPLICABLE } from '../gridApplicable';
import { cutSourceEdits, editsOf, judgeCell, planPaste, quoted, refusalOf, type JudgeDeps } from '../gridPastePlan';

interface Shot {
  len: number;
  left: number | null;
  note: string;
  frozen?: boolean;
  station?: boolean;
}

const COLS: GridColumn<Shot>[] = [
  {
    key: 'len',
    header: 'Len (m)',
    kind: 'number',
    editable: true,
    isApplicable: (r) => !r.station,
    isEditable: (r) => !r.frozen,
    getValue: (r) => r.len,
    format: (v) => (v as number).toFixed(1),
    validate: (v) => (typeof v === 'number' && v <= 0 ? 'Length must be greater than 0' : null),
    fixHint: (v) => (v === 0 ? 'For a tie, type 0.001.' : null),
    lockedReason: () => 'Frozen',
  },
  { key: 'left', header: 'L', kind: 'number-nullable', editable: true, isApplicable: (r) => !r.station, getValue: (r) => r.left },
  { key: 'note', header: 'Note', kind: 'text', editable: true, getValue: (r) => r.note, parse: (raw) => (raw.trim() === '' ? undefined : raw) },
  { key: 'z', header: 'Z', getValue: () => 12.3 },
];
const col = (key: string) => COLS.find((c) => c.key === key)!;

const ROWS: Shot[] = [
  { len: 5.25, left: 1, note: 'a' },
  { len: 0, left: null, note: '' },
  { len: 7.04, left: 2, note: 'c', frozen: true },
  { len: NaN, left: null, note: 'S', station: true },
];

const deps: JudgeDeps<Shot> = {
  rowAt: (r) => ROWS[r],
  applicable: (r, c) => c.isApplicable?.(ROWS[r]!, r) ?? true,
  editable: (r, c) => (c.isApplicable?.(ROWS[r]!, r) ?? true) && (c.isEditable?.(ROWS[r]!, r) ?? !!c.editable),
  locale: 'en-US',
  labels: DEFAULT_GRID_LABELS,
};
const judge = (key: string, row: number, text: string) => judgeCell(deps, col(key), row, { text });

describe('judgeCell', () => {
  it('takes a value, refuses one with its reason and hint', () => {
    expect(judge('len', 0, '3.2')).toEqual({ state: 'ok', value: 3.2 });
    expect(judge('len', 0, '0')).toEqual({ state: 'invalid', reason: 'Length must be greater than 0', hint: 'For a tie, type 0.001.', blank: false });
    expect(judge('len', 0, '-3')).toMatchObject({ state: 'invalid', hint: null });
    expect(judge('len', 0, '7.9?')).toMatchObject({ state: 'invalid', reason: 'This is not a number.', blank: false });
  });

  it('an empty required reading is a problem, an empty optional one clears', () => {
    expect(judge('len', 0, ' ')).toMatchObject({ state: 'invalid', reason: 'A reading is required here.', blank: true });
    expect(judge('left', 0, '')).toEqual({ state: 'ok', value: null });
    // A text column that takes no blank (a station's name) keeps what it has.
    expect(judge('note', 0, '')).toEqual({ state: 'same' });
  });

  it('what the cell already holds is no change, even when it would be refused', () => {
    expect(judge('len', 0, '5.25')).toEqual({ state: 'same' });
    expect(judge('len', 1, '0.0')).toEqual({ state: 'same' }); // an old zero length
    expect(judge('len', 1, '0')).toEqual({ state: 'same' });
    expect(judge('left', 1, '')).toEqual({ state: 'same' });
  });

  it('a pasted text the cell already shows costs no digits; a typed one is meant', () => {
    // A row that went through a spreadsheet: 5.25 reads "5.3" in the table.
    expect(judge('len', 0, '5.3')).toEqual({ state: 'same' });
    expect(judgeCell(deps, col('len'), 0, { text: '5.3', typed: true })).toEqual({ state: 'ok', value: 5.3 });
    // The grid's own copy of another cell is that cell's value, not its text.
    expect(judgeCell(deps, col('len'), 0, { text: '5.3', source: { value: 5.31, colKey: 'len' } })).toEqual({ state: 'ok', value: 5.31 });
  });

  it('a locked cell is a problem only when the value differs from what it shows', () => {
    expect(judge('len', 2, '7.0')).toEqual({ state: 'same' });
    expect(judge('len', 2, '7.5')).toEqual({ state: 'locked', reason: 'Frozen' });
    expect(judge('len', 2, '0')).toEqual({ state: 'locked', reason: 'Frozen' });
    expect(judge('z', 0, '9')).toEqual({ state: 'locked', reason: 'This cell is read-only.' });
    expect(judge('z', 0, '')).toEqual({ state: 'same' }); // an empty cell over a calculated one
    expect(judge('left', 0, '')).toEqual({ state: 'ok', value: null });
  });

  it('tells a column without a value on the row from a locked one', () => {
    expect(judge('len', 3, '4')).toEqual({ state: 'locked', reason: 'This column has no value on this row.' });
    expect(judge('len', 3, '')).toEqual({ state: 'same' });
  });

  it('refusalOf words it as a sentence', () => {
    expect(refusalOf(col('len'), ROWS[0]!, '0', 'en-US', DEFAULT_GRID_LABELS)).toBe('Length must be greater than 0.');
    expect(refusalOf(col('len'), ROWS[0]!, '4', 'en-US', DEFAULT_GRID_LABELS)).toBe('');
  });
});

describe('quoted', () => {
  it('puts any text on one short line', () => {
    expect(quoted(' 7.9\n m ')).toBe('7.9 m');
    expect(quoted('x'.repeat(60))).toBe('x'.repeat(60));
    expect(quoted('x\n'.repeat(20) + 'y'.repeat(5000))).toHaveLength(61);
    expect(quoted(`${' '.repeat(300)}7`)).toBe('…'); // never the blank text of an empty cell
  });
});

describe('planPaste', () => {
  const plan = (over: Partial<Parameters<typeof planPaste<Shot>>[0]>) =>
    planPaste<Shot>({
      targets: [],
      colAt: (c) => COLS[c],
      judge: deps,
      rect: { r0: 0, r1: 0, c0: 0, c1: 0 },
      clip: { h: 1, w: 1 },
      stash: null,
      cutRect: null,
      ...over,
    });

  it('keeps every value with its verdict; only the good ones are writes', () => {
    const cells = plan({
      targets: [
        { row: 0, colIdx: 0, raw: '3.2' },
        { row: 0, colIdx: 1, raw: 'x' },
        { row: 1, colIdx: 0, raw: '0' },
        { row: 3, colIdx: 0, raw: '' },
      ],
    });
    expect(cells.map((c) => [c.row, c.colKey, c.verdict.state])).toEqual([
      [0, 'len', 'ok'],
      [0, 'left', 'invalid'],
      [1, 'len', 'same'],
    ]);
    expect(editsOf(cells)).toEqual([{ row: 0, colKey: 'len', value: 3.2 }]);
  });

  it("the grid's own copy keeps full precision, its gaps and calculated columns say nothing", () => {
    const cells = plan({
      targets: [
        { row: 0, colIdx: 0, raw: '3.1' },
        { row: 0, colIdx: 1, raw: '' },
        { row: 0, colIdx: 3, raw: '99' },
      ],
      rect: { r0: 0, r1: 0, c0: 0, c1: 0 },
      clip: { h: 1, w: 4 },
      stash: { values: [[3.14159, NOT_APPLICABLE, 'n', 99]], colKeys: ['len', 'left', 'note', 'z'] },
    });
    expect(editsOf(cells)).toEqual([{ row: 0, colKey: 'len', value: 3.14159 }]);
    expect(cells).toHaveLength(1);
  });

  it('a finished cut empties the cells it came from, never one it covered', () => {
    const columnByKey = new Map(COLS.map((c) => [c.key, c]));
    const landed = [
      { row: 1, colKey: 'left', cut: { row: 0, colKey: 'left' } },
      { row: 0, colKey: 'len', cut: { row: 1, colKey: 'len' } },
      { row: 0, colKey: 'note', cut: { row: 0, colKey: 'note' } },
    ];
    expect(cutSourceEdits(landed, { ...deps, columnByKey })).toEqual({
      edits: [{ row: 0, colKey: 'left', value: null }],
      missing: [{ row: 1, colKey: 'len' }], // a required reading has no empty value
    });
  });
});

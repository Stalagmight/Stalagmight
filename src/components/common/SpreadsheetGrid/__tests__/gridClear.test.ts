/**
 * A Delete that would write back what the cell already holds must emit nothing.
 *
 * Every OPTIONAL column parses '' to a real value - a comment to null, LRUD and
 * pitch to null, the shot-kind badge to 'Normal' - so the plan used to emit an
 * edit for each of them regardless of what was there. On a host's trailing blank
 * row (rendered, never stored, materialized by the first edit to land in it)
 * that turned a Delete keystroke, or a column-wide clear that swept the blank,
 * into a brand-new empty shot. On a real row it put a no-op on the undo stack.
 */
import { describe, expect, it } from 'vitest';
import { clearMenuEntry, planClear } from '../gridClear';
import { DEFAULT_GRID_LABELS } from '../gridLabels';
import type { GridColumn } from '../types';

interface Row {
  comment: string | null;
  left: number | null;
  length: number;
  kind: string;
}

const columns: GridColumn<Row>[] = [
  // Text, but nullable in the model: '' parses to null, so the parsed empty and
  // the displayed empty are two different spellings of the same nothing.
  {
    key: 'comment',
    header: 'Comment',
    kind: 'text',
    getValue: (r) => r.comment ?? '',
    editable: true,
    parse: (raw) => (raw.trim() === '' ? null : raw),
  },
  { key: 'left', header: 'L', kind: 'number-nullable', getValue: (r) => r.left, editable: true },
  // Required: '' parses to undefined, so a stored row keeps it.
  { key: 'length', header: 'Len (m)', fieldName: 'Length', kind: 'number', getValue: (r) => r.length, editable: true },
  // A click-only badge whose empty parse is a real value, not a blank.
  {
    key: 'kind',
    header: 'J/R',
    kind: 'text',
    getValue: (r) => r.kind,
    editable: true,
    noInlineEdit: true,
    keepInRangeClear: true,
    parse: (raw) => (raw.trim() === '' ? 'Normal' : raw),
  },
];

/** Row 0 is filled; row 1 is the host's phantom (blank, unset numbers as NaN). */
const rows: Row[] = [
  { comment: 'sump', left: 2, length: 10, kind: 'Jump' },
  { comment: null, left: null, length: NaN, kind: 'Normal' },
];

interface Host {
  /** Rows that are no stored record (default: none). */
  isDraft?: (row: number) => boolean;
  cellEditable?: (row: number, col: GridColumn<Row>) => boolean;
}

const run = (rect: { r0: number; r1: number; c0: number; c1: number }, host: Host = {}) =>
  planClear<Row>({
    rect,
    colAt: (c) => columns[c],
    cellEditable: host.cellEditable ?? (() => true),
    cellApplicable: () => true,
    isDraft: host.isDraft ?? (() => false),
    isRequired: (_row, col) => col.kind === 'number',
    parseForColumn: (col, raw, row) => {
      if (col.parse) return col.parse(raw, rows[row]!);
      if (col.kind === 'number' || col.kind === 'number-nullable') {
        return col.kind === 'number-nullable' ? null : undefined;
      }
      return raw;
    },
    valueAt: (row, col) => {
      const data = rows[row];
      return data === undefined ? undefined : col.getValue(data, row);
    },
  });

const cols = (plan: { edits: { colKey: string }[] }) => plan.edits.map((e) => e.colKey);

describe('planClear no-op suppression', () => {
  it('emits nothing for any cell of an already-blank row', () => {
    const plan = run({ r0: 1, r1: 1, c0: 0, c1: 3 });
    expect(plan.edits).toEqual([]);
  });

  it('emits nothing for a single blank comment cell (the Delete that grew a row)', () => {
    expect(run({ r0: 1, r1: 1, c0: 0, c1: 0 }).edits).toEqual([]);
  });

  it('emits nothing for a kind cell that is already the parsed empty', () => {
    expect(run({ r0: 1, r1: 1, c0: 3, c1: 3 }).edits).toEqual([]);
  });

  it('still clears every filled optional cell on a real row', () => {
    const plan = run({ r0: 0, r1: 0, c0: 0, c1: 3 });
    expect(cols(plan)).toEqual(['comment', 'left']);
    expect(plan.edits.map((e) => e.value)).toEqual([null, null]);
  });

  it('a column-wide clear that includes the blank row clears only the real one', () => {
    const plan = run({ r0: 0, r1: 1, c0: 0, c1: 0 });
    expect(plan.edits).toEqual([{ row: 0, colKey: 'comment', value: null }]);
  });

});

/**
 * #918: a required reading of a stored row is never blanked. Injection: emit
 * `dropped` for a stored row and the host would lose a saved measurement;
 * drop the `keepInRangeClear` test and Clear row turns a Jump into a normal shot.
 */
describe('planClear on required cells', () => {
  it('keeps the reading of a stored row, and says which', () => {
    const plan = run({ r0: 0, r1: 0, c0: 2, c1: 2 });
    expect(plan).toEqual({ edits: [], dropped: [], kept: [{ row: 0, colKey: 'length' }], passedOver: [], locked: [] });
  });

  it('drops the field of a draft row, once: a blank one has nothing to drop', () => {
    const plan = run({ r0: 0, r1: 1, c0: 2, c1: 2 }, { isDraft: () => true });
    expect(plan.dropped).toEqual([{ row: 0, colKey: 'length' }]);
    expect(plan.kept).toEqual([]);
  });

  it('decides per row on a table that mixes stored and draft rows', () => {
    const plan = run({ r0: 0, r1: 1, c0: 1, c1: 2 }, { isDraft: (r) => r === 1 });
    expect(plan.kept).toEqual([{ row: 0, colKey: 'length' }]);
    expect(plan.dropped).toEqual([]); // row 1 is blank already
    expect(cols(plan)).toEqual(['left']);
  });

  it('counts a locked required cell as kept, but reports nothing for a read-only table', () => {
    const frozen = run({ r0: 0, r1: 0, c0: 0, c1: 3 }, { cellEditable: (_r, col) => col.key !== 'length' });
    expect(frozen.kept).toEqual([{ row: 0, colKey: 'length' }]);
    const readOnly = run({ r0: 0, r1: 0, c0: 0, c1: 3 }, { cellEditable: () => false });
    expect(readOnly).toEqual({ edits: [], dropped: [], kept: [], passedOver: [], locked: [] });
  });
});

describe('planClear on a locked optional cell', () => {
  it('names it as staying, on a row where others can be cleared', () => {
    const cellEditable = (_r: number, col: GridColumn<Row>) => col.key !== 'left';
    const rect = { r0: 0, r1: 0, c0: 0, c1: 2 };
    expect(run(rect, { cellEditable }).locked).toEqual([{ row: 0, colKey: 'left' }]);
    expect(clearMenuEntry(run(rect, { cellEditable }), rect, columns, 'Clear row', DEFAULT_GRID_LABELS)).toEqual({
      label: 'Clear Comment',
      detail: 'Keeps L, Length',
      disabled: false,
    });
  });
});

describe('planClear on a column that is not cleared along with others', () => {
  it('passes over the shot kind in a row clear', () => {
    const plan = run({ r0: 0, r1: 0, c0: 0, c1: 3 });
    expect(cols(plan)).not.toContain('kind');
    expect(plan.passedOver).toEqual([{ row: 0, colKey: 'kind' }]);
  });

  it('clears it when it is all that is selected, and on a draft row', () => {
    expect(run({ r0: 0, r1: 1, c0: 3, c1: 3 }).edits).toEqual([{ row: 0, colKey: 'kind', value: 'Normal' }]);
    expect(cols(run({ r0: 0, r1: 0, c0: 0, c1: 3 }, { isDraft: () => true }))).toContain('kind');
  });
});

describe('clearMenuEntry', () => {
  const entry = (rect: Parameters<typeof run>[0], host?: Host, suffix = '') =>
    clearMenuEntry(run(rect, host), rect, columns, `Clear${suffix}`, DEFAULT_GRID_LABELS);

  it('names what a row clear takes and what it leaves', () => {
    expect(entry({ r0: 0, r1: 0, c0: 0, c1: 3 }, {}, ' row')).toEqual({
      label: 'Clear Comment, L',
      detail: 'Keeps Length, J/R',
      disabled: false,
    });
  });

  it('counts the cells of several rows', () => {
    expect(entry({ r0: 0, r1: 1, c0: 0, c1: 3 }, {}, ' 2 rows')).toMatchObject({ label: 'Clear 2 cells', disabled: false });
  });

  it('offers to replace a single required reading', () => {
    expect(entry({ r0: 0, r1: 0, c0: 2, c1: 2 })).toEqual({ label: 'Replace Length', disabled: false });
  });

  it('keeps the plain label when everything selected is cleared', () => {
    expect(entry({ r0: 0, r1: 0, c0: 0, c1: 1 })).toEqual({ label: 'Clear', disabled: false });
    expect(entry({ r0: 0, r1: 0, c0: 0, c1: 3 }, { isDraft: () => true }, ' row')).toEqual({ label: 'Clear row', disabled: false });
  });

  it('is off, with the reason, when nothing would change', () => {
    const lengths = entry({ r0: 0, r1: 1, c0: 2, c1: 2 }, {}, ' column');
    expect(lengths).toEqual({ label: 'Clear column', detail: 'Keeps Length', disabled: true });
    expect(entry({ r0: 1, r1: 1, c0: 0, c1: 0 })).toEqual({ label: 'Clear', detail: 'Nothing to clear', disabled: true });
  });
});

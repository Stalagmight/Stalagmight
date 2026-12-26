/**
 * Where a key takes the active cell when the answer depends on the cells
 * themselves (data, applicability, the host's groups). Plain moves are in
 * `gridGeometry`. Pure, so off-screen (unrendered) rows count like any other.
 */
import { clamp, type Rect } from './gridGeometry';

export interface GridCell {
  row: number;
  colIdx: number;
}

/**
 * Enter / Shift+Enter: the next row in direction `step` where the column
 * applies. null when the host's run of rows ends first (`continues`) or there
 * is no such row, and the active cell then stays.
 */
export function enterTarget(
  from: GridCell,
  step: 1 | -1,
  rowCount: number,
  applies: (row: number, colIdx: number) => boolean,
  continues: (row: number) => boolean,
): GridCell | null {
  for (let row = from.row + step; row >= 0 && row < rowCount; row += step) {
    if (!continues(row)) return null;
    if (applies(row, from.colIdx)) return { row, colIdx: from.colIdx };
  }
  return null;
}

/**
 * A run of Tab presses along one row: where it began, and the cell it has
 * reached. Any other move ends it; a change of the active cell from outside does
 * too, as the run then no longer ends at that cell.
 */
export interface TabRun {
  startKey: string;
  row: number;
  atKey: string;
}

/** The run after a Tab from (`row`, `fromKey`) to (`to`, `toKey`). Wrapping onto
 *  another row starts a new run at the cell it lands on. */
export function nextTabRun(
  run: TabRun | null,
  row: number,
  fromKey: string,
  to: number,
  toKey: string,
  back: boolean,
): TabRun | null {
  if (to !== row) return back ? null : { startKey: toKey, row: to, atKey: toKey };
  const live = run !== null && run.row === row && run.atKey === fromKey;
  if (!live && back) return null;
  return { startKey: live ? run.startKey : fromKey, row, atKey: toKey };
}

/** The column Enter returns to: the start of the Tab run that ends at this cell. */
export function tabRunStart(run: TabRun | null, row: number, atKey: string | undefined): string | null {
  return run !== null && run.row === row && run.atKey === atKey ? run.startKey : null;
}

/** Tab inside one row, wrapping at its ends (a row the host keeps Tab in). */
export function tabWithinRow(
  from: GridCell,
  dir: 1 | -1,
  writableCols: readonly number[],
  applies: (row: number, colIdx: number) => boolean,
): GridCell | null {
  const cols = writableCols.filter((c) => applies(from.row, c));
  const next =
    dir === 1
      ? (cols.find((c) => c > from.colIdx) ?? cols[0])
      : (cols.filter((c) => c < from.colIdx).pop() ?? cols[cols.length - 1]);
  return next === undefined ? null : { row: from.row, colIdx: next };
}

/**
 * Google-Sheets Ctrl+Arrow: jump to the edge of the contiguous data block in a
 * direction - skip a gap to the next non-empty cell, or run to the last
 * non-empty cell before a gap / the grid boundary. `state` is -1 for a cell
 * that does not apply, 0 for an empty one, 1 for data. N/A cells are passed over
 * (neither data nor a gap), so on interleaved row kinds a block is the run of
 * cells the column applies to.
 */
export function dataEdge(
  start: number,
  step: number,
  count: number,
  state: (i: number) => -1 | 0 | 1,
): number {
  const inRange = (j: number) => j >= 0 && j < count;
  const advance = (j: number): number => {
    let k = j + step;
    while (inRange(k) && state(k) === -1) k += step;
    return k;
  };
  const next = advance(start);
  if (!inRange(next)) return start; // already at the boundary
  if (state(start) !== 1 || state(next) === 0) {
    let j = next;
    while (inRange(j) && state(j) === 0) j = advance(j);
    return inRange(j) ? j : clamp(j, 0, count - 1);
  }
  let edge = start;
  for (let k = advance(edge); inRange(k) && state(k) === 1; k = advance(k)) edge = k;
  return edge;
}

/** The data block around a cell (the first Ctrl+A). */
export function dataRegion(row: number, colIdx: number, edge: (row: number, colIdx: number, dRow: number, dCol: number) => GridCell): Rect {
  return {
    r0: edge(row, colIdx, -1, 0).row,
    r1: edge(row, colIdx, 1, 0).row,
    c0: edge(row, colIdx, 0, -1).colIdx,
    c1: edge(row, colIdx, 0, 1).colIdx,
  };
}

/** Which side of the active row a key asks for a new row on, if it does. */
export function insertKey(e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): 'before' | 'after' | null {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return null;
  if (e.key === 'Insert' || (e.altKey && e.key === 'ArrowDown')) return 'after';
  return e.altKey && e.key === 'ArrowUp' ? 'before' : null;
}

/** Where each row of `before` sits in `after`, by key; -1 when it is gone. */
export function rowFollower<Row>(
  before: readonly Row[],
  after: readonly Row[],
  rowKey: (row: Row, index: number) => string | number,
): (index: number) => number {
  return (index) => {
    const row = before[index];
    if (row === undefined) return -1;
    const key = rowKey(row, index);
    const same = after[index];
    if (same !== undefined && rowKey(same, index) === key) return index;
    return after.findIndex((r, i) => rowKey(r, i) === key);
  };
}

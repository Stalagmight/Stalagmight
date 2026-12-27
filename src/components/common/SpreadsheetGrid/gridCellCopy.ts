/**
 * Copying cells inside the grid without the clipboard: the fill handle and its
 * keys, and dragging a selection by its edge (cut-and-drop). Pure planners: the
 * grid applies the edits they return as one batch.
 *
 * Values travel RAW, never through a display string: into the same column as
 * they are (checked against the new row, an empty one through the column's own
 * clear), across columns through the new column's parser from full-precision
 * text. A cell that cannot take its value is skipped, and a cell with no value
 * (`isApplicable`) neither gives nor takes one.
 */
import type { CellEdit, GridColumn } from './types';
import { fillTargets, isInRect, type Rect } from './gridGeometry';
import { cutSourceEdits, formatEditValue, isBlankValue, parseCell, type JudgeDeps } from './gridPastePlan';

export interface CopyDeps<Row> {
  judge: JudgeDeps<Row>;
  rows: readonly Row[];
  colAt: (colIdx: number) => GridColumn<Row> | undefined;
  columnByKey: ReadonlyMap<string, GridColumn<Row>>;
}

/** The value `dstCol` takes from another cell, or `undefined` to skip it. */
function transferValue<Row>(d: CopyDeps<Row>, value: unknown, srcColKey: string, dstCol: GridColumn<Row>, dstRow: number): unknown {
  const { rowAt, locale } = d.judge;
  const row = rowAt(dstRow);
  if (srcColKey === dstCol.key && isBlankValue(value)) return parseCell(dstCol, '', row, locale);
  const next = srcColKey === dstCol.key ? value : parseCell(dstCol, formatEditValue(value, locale), row, locale);
  return next === undefined || (row !== undefined && dstCol.validate?.(next, row)) ? undefined : next;
}

function copyEdit<Row>(d: CopyDeps<Row>, srcRow: number, srcCol: GridColumn<Row> | undefined, dstRow: number, dstCol: GridColumn<Row> | undefined): CellEdit[] {
  const data = d.rows[srcRow];
  if (!srcCol || !dstCol || data === undefined || !d.judge.editable(dstRow, dstCol)) return [];
  // An N/A source has no value to copy - never fill its blank over data.
  if (!d.judge.applicable(srcRow, srcCol)) return [];
  const value = transferValue(d, srcCol.getValue(data, srcRow), srcCol.key, dstCol, dstRow);
  return value === undefined ? [] : [{ row: dstRow, colKey: dstCol.key, value }];
}

/** Ctrl+D / Ctrl+R: the selection's leading edge copied across the rest. */
export const planFillKeys = <Row>(d: CopyDeps<Row>, rect: Rect, down: boolean): CellEdit[] =>
  fillTargets(rect, down).flatMap((f) => copyEdit(d, f.srcRow, d.colAt(f.srcColIdx), f.row, d.colAt(f.colIdx)));

/** The fill handle: the selection tiled across `preview`'s extension (modular
 *  repeat, fill order away from the source). NO series extrapolation -
 *  deliberate for survey data. */
export function planFillDrag<Row>(d: CopyDeps<Row>, rect: Rect, preview: Rect): CellEdit[] {
  const edits: CellEdit[] = [];
  const srcH = rect.r1 - rect.r0 + 1;
  const srcW = rect.c1 - rect.c0 + 1;
  if (preview.r1 > rect.r1 || preview.r0 < rect.r0) {
    const below = preview.r1 > rect.r1;
    const count = below ? preview.r1 - rect.r1 : rect.r0 - preview.r0;
    for (let c = rect.c0; c <= rect.c1; c++) {
      for (let i = 0; i < count; i++) {
        const dstRow = below ? rect.r1 + 1 + i : rect.r0 - 1 - i;
        const srcRow = below ? rect.r0 + (i % srcH) : rect.r1 - (i % srcH);
        edits.push(...copyEdit(d, srcRow, d.colAt(c), dstRow, d.colAt(c)));
      }
    }
    return edits;
  }
  const right = preview.c1 > rect.c1;
  const count = right ? preview.c1 - rect.c1 : rect.c0 - preview.c0;
  for (let r = rect.r0; r <= rect.r1; r++) {
    for (let i = 0; i < count; i++) {
      const dstCol = d.colAt(right ? rect.c1 + 1 + i : rect.c0 - 1 - i);
      const srcCol = d.colAt(right ? rect.c0 + (i % srcW) : rect.c1 - (i % srcW));
      edits.push(...copyEdit(d, r, srcCol, r, dstCol));
    }
  }
  return edits;
}

/**
 * Cut-and-drop: `src`'s values at `dst` (same size, moved), the cells they left
 * emptied. Null when a value would land on a cell that takes none: the source
 * would be emptied with nowhere for it to go. `missing`: required cells that
 * have no empty value to write (see `cutSourceEdits`).
 */
export function planMove<Row>(d: CopyDeps<Row>, src: Rect, dst: Rect): ReturnType<typeof cutSourceEdits> | null {
  const h = src.r1 - src.r0;
  const w = src.c1 - src.c0;
  const edits: CellEdit[] = [];
  // Landed values whose own cell the drop does not cover: that cell empties.
  const left: { row: number; colKey: string; cut: { row: number; colKey: string } }[] = [];
  for (let dr = 0; dr <= h; dr++) {
    for (let dc = 0; dc <= w; dc++) {
      const srcCol = d.colAt(src.c0 + dc);
      const srcRow = src.r0 + dr;
      // An N/A source cell has nothing to move: it neither needs a writable
      // destination nor writes one.
      if (srcCol && !d.judge.applicable(srcRow, srcCol)) continue;
      const col = d.colAt(dst.c0 + dc);
      const row = dst.r0 + dr;
      if (!col || !d.judge.editable(row, col)) return null;
      const data = d.rows[srcRow];
      if (!srcCol || data === undefined) continue;
      const value = transferValue(d, srcCol.getValue(data, srcRow), srcCol.key, col, row);
      if (value === undefined) continue; // refused there: it stays where it was
      edits.push({ row, colKey: col.key, value });
      if (!isInRect(dst, srcRow, src.c0 + dc)) left.push({ row, colKey: col.key, cut: { row: srcRow, colKey: srcCol.key } });
    }
  }
  const emptied = cutSourceEdits(left, { ...d.judge, columnByKey: d.columnByKey });
  return { edits: [...edits, ...emptied.edits], missing: emptied.missing };
}

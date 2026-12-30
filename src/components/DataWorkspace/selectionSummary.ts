/**
 * The status bar's selection summary: cell count, and for a selection inside
 * one numeric column its sum / average / min / max with the column's unit.
 */
import type { GridSelectionInfo } from '../common/SpreadsheetGrid/gridProps';
import type { DataColumnDef, DataColumnKey, DataModelCtx, DataRow } from './types';
import { isEntityRow } from './model/rows';

export type SelectionRect = GridSelectionInfo['rect'];

/** Enter and Tab move the active cell and give us a fresh slice of the same keys. */
export function sameSelectionRect(a: SelectionRect | null, b: SelectionRect): boolean {
  return a !== null && a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1 &&
    a.colKeys.length === b.colKeys.length && a.colKeys.every((key, i) => key === b.colKeys[i]);
}

export interface SelectionSummary {
  cells: number;
  /** Present when the numeric cells all sit in one column. */
  numeric: { colKey: DataColumnKey; count: number; sum: number; avg: number; min: number; max: number } | null;
}

/** Selections bigger than this report only their size (no per-cell reads). */
const MAX_SUMMARY_CELLS = 250_000;

export function summarizeSelection(
  rows: readonly DataRow[],
  rect: SelectionRect,
  columnByKey: ReadonlyMap<DataColumnKey, DataColumnDef>,
  ctx: DataModelCtx,
  cells: number,
): SelectionSummary {
  // A Station ID is a number but no quantity: a sum of IDs means nothing.
  const numericCols = rect.colKeys.filter(
    (k) => k !== 'stationId' && columnByKey.get(k as DataColumnKey)?.valueType === 'number',
  );
  if (numericCols.length !== 1 || cells > MAX_SUMMARY_CELLS) return { cells, numeric: null };
  const colKey = numericCols[0] as DataColumnKey;
  const def = columnByKey.get(colKey)!;
  let count = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  const from = Math.max(0, rect.r0);
  const to = Math.min(rows.length - 1, rect.r1);
  for (let i = from; i <= to; i++) {
    const row = rows[i];
    if (!isEntityRow(row)) continue;
    const v = def.value(row, ctx);
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    count++;
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  if (count === 0) return { cells, numeric: null };
  return { cells, numeric: { colKey, count, sum, avg: sum / count, min, max } };
}

/** Display unit of a numeric column ('' for none). */
export function columnUnit(key: DataColumnKey): string {
  switch (key) {
    case 'azimuth':
    case 'azimuth_in':
    case 'azimuth_out':
    case 'inclination':
    case 'pitch_in':
    case 'pitch_out':
    case 'lat':
    case 'long':
      return '°';
    case 'temperature':
      return '';
    default:
      return 'm';
  }
}

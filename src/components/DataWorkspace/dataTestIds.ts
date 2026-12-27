/**
 * Semantic test ids for the Data workspace grid, by the positional handles the
 * user never sees. A row is keyed by what it is, not by its place in the
 * (filtered, sorted) view:
 *   station  `st-<lineId>-<stationIndex>`  (0-based)
 *   shot     `sh-<lineId>-<position>`      (1-based)
 *   header   `sec-<lineId>`
 *   unsaved  `new-<n>`
 */
import type { DataRow } from './types';

/** The grid's own test-id namespace, and the id of the element around it. */
export const DATA_GRID_PREFIX = 'data-grid';

export function dataRowPart(row: DataRow): string {
  if (row.kind === 'station') return `st-${row.lineId}-${row.stationIndex}`;
  if (row.kind === 'shot') return `sh-${row.lineId}-${row.position}`;
  if (row.kind === 'draft') return row.key.replace(':', '-');
  return `sec-${row.lineId}`;
}

/** The gutter label of a row (`rowTestId`). */
export const dataRowTestId = (row: DataRow) => `data-row-${dataRowPart(row)}`;
/** A cell's content (`cellTestId`). */
export const dataCellTestId = (row: DataRow, colKey: string) => `data-cell-${dataRowPart(row)}-${colKey}`;

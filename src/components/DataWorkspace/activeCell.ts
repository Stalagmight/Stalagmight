/**
 * Where the Data grid's active cell goes when the list around it changes:
 * the helpers DataGrid's one focus effect chooses from.
 */
import type { DataColumnDef, DataColumnKey, DataGridRow, DataRow } from './types';
import { isEntityRow, lineRowKey, parseRowKey } from './model/rows';

type ColumnKind = Pick<DataColumnDef, 'key' | 'appliesTo'>;

export const columnFits = (col: ColumnKind, row: DataGridRow): boolean =>
  isEntityRow(row) && (col.appliesTo === 'both' || col.appliesTo === row.kind);

/** The wanted column while it is shown (even on a row it has no value for: the
 *  user was there), else the first shown one the row has a value for. */
export function columnOn(
  row: DataGridRow,
  wanted: DataColumnKey | null | undefined,
  shown: readonly ColumnKind[],
): DataColumnKey | undefined {
  if (wanted && shown.some((c) => c.key === wanted)) return wanted;
  return (shown.find((c) => columnFits(c, row)) ?? shown[0])?.key;
}

/**
 * The row to go on from when the active one left the list without the user
 * narrowing it (Reapply, a deleted shot, a collapsed line): the header of its
 * collapsed line, else the next row that is still listed and has a value in
 * the active column, else the closest one before it. null when none is left.
 */
export function nextListedRow(
  activeKey: string,
  colKey: DataColumnKey | undefined,
  columns: ReadonlyMap<DataColumnKey, ColumnKind>,
  /** The list the active row was in, in its order. */
  before: readonly DataRow[],
  /** The row is in the new list, and in its old place. */
  stays: (row: DataRow) => boolean,
  collapsed: ReadonlySet<number>,
): string | null {
  const lineId = parseRowKey(activeKey)?.lineId;
  const header = lineId !== undefined && collapsed.has(lineId) ? before.find((r) => r.key === lineRowKey(lineId)) : undefined;
  if (header && stays(header)) return header.key;
  const at = before.findIndex((r) => r.key === activeKey);
  if (at < 0) return null;
  const onwards = [...before.slice(at), ...before.slice(0, at).reverse()].filter((r) => isEntityRow(r) && stays(r));
  const col = colKey && columns.get(colKey);
  return (onwards.find((r) => !col || columnFits(col, r)) ?? onwards[0])?.key ?? null;
}

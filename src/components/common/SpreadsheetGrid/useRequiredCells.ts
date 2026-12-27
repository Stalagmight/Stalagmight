import { useCallback } from 'react';
import { isBlank } from './gridClear';
import { judgeDraft } from './gridDraft';
import type { CellEditorState as EditState } from './GridCellEditor';
import type { GridColumn } from './types';
import type { SpreadsheetGridProps } from './gridProps';

type Options<Row> = {
  rows: Row[];
  isDraftRow: SpreadsheetGridProps<Row>['isDraftRow'];
  onClearMissing: SpreadsheetGridProps<Row>['onClearMissing'];
  entry: SpreadsheetGridProps<Row>['entry'];
} & {
  columnByKey: ReadonlyMap<string, GridColumn<Row>>;
  cellApplicable: (row: number, col: GridColumn<Row>) => boolean;
  cellEditable: (row: number, col: GridColumn<Row>) => boolean;
  parseForColumn: (col: GridColumn<Row>, text: string, row: number) => unknown;
};

/** Required readings on stored rows can be replaced. Only drafts can lose them. */
export function useRequiredCells<Row>(props: Options<Row>) {
  const { rows, isDraftRow, onClearMissing, entry, columnByKey, cellApplicable, cellEditable, parseForColumn } = props;
  // Rows past the end (a growing paste creates them) are drafts by nature.
  const isDraft = useCallback(
    (rowIdx: number): boolean => {
      const row = rows[rowIdx];
      return row === undefined || (isDraftRow ? isDraftRow(row) : entry?.isUnsaved?.(row) ?? onClearMissing !== undefined);
    },
    [rows, isDraftRow, onClearMissing, entry],
  );
  // A cell that must hold a value: unless the column says so itself, its parser
  // has none for "empty".
  const isRequired = useCallback(
    (rowIdx: number, col: GridColumn<Row>): boolean =>
      !col.openEditor && cellApplicable(rowIdx, col) && (col.required ?? parseForColumn(col, '', rowIdx) === undefined),
    [cellApplicable, parseForColumn],
  );
  const isRequiredStored = useCallback(
    (rowIdx: number, col: GridColumn<Row>): boolean => !isDraft(rowIdx) && isRequired(rowIdx, col),
    [isDraft, isRequired],
  );
  // ...and holds none (a value the file never had): drawn red. Nothing the user
  // does here can bring it about, so there is no mark to keep or to undo.
  const isMissing = useCallback(
    (rowIdx: number, colKey: string): boolean => {
      const row = rows[rowIdx];
      const col = columnByKey.get(colKey);
      return row !== undefined && !!col && isBlank(col.getValue(row, rowIdx))
        && cellEditable(rowIdx, col) && isRequiredStored(rowIdx, col);
    },
    [rows, columnByKey, cellEditable, isRequiredStored],
  );

  const judgeEditing = useCallback(
    (cur: EditState, col: GridColumn<Row>) =>
      judgeDraft({
        col, row: rows[cur.row], draft: cur.draft, initial: cur.initial,
        parsed: () => parseForColumn(col, cur.draft, cur.row), required: isRequired(cur.row, col), stored: !isDraft(cur.row),
      }),
    [rows, parseForColumn, isRequired, isDraft],
  );

  return { isDraft, isRequired, isRequiredStored, isMissing, judgeEditing };
}

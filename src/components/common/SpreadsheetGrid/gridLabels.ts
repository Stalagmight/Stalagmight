/**
 * User-facing chrome strings for SpreadsheetGrid (context menu, shortcut hints,
 * editor aria-label). The grid itself stays i18next-free: hosts localize by
 * passing a (partial) `labels` prop backed by their own `t()`; anything not
 * provided falls back to these English defaults.
 */
export interface GridLabels {
  /** Context-menu entries taking the selection-shape suffix the grid computes:
   *  '' for a plain range, ' 3 shots' for full rows, ' 2 columns' for full
   *  columns (leading space included). */
  copy: (suffix: string) => string;
  cut: (suffix: string) => string;
  clear: (suffix: string) => string;
  paste: string;
  fillDown: string;
  /** Row entries taking the counted-rows label ('shot', '3 shots'). */
  insertAbove: (rowsLabel: string) => string;
  insertBelow: (rowsLabel: string) => string;
  deleteRows: (rowsLabel: string) => string;
  /** Domain noun for a row, used in context-menu labels ("Delete shot",
   *  "Copy 3 shots"). */
  rowNoun: (count: number) => string;
  columnNoun: (count: number) => string;
  /** Cell-editor textarea aria-label ("Edit Length row 3"; 1-based row). */
  editCellAria: (columnHeader: string, rowNumber: number) => string;
  /** Shortcut hints rendered beside the context-menu entries. */
  shortcutCopy: string;
  shortcutCut: string;
  shortcutPaste: string;
  shortcutClear: string;
  shortcutFillDown: string;
  /** Header sort button aria-label / tooltip, naming the NEXT action of the
   *  asc -> desc -> none cycle for a column. */
  sortAscending: (columnHeader: string) => string;
  sortDescending: (columnHeader: string) => string;
  sortClear: (columnHeader: string) => string;
  /** Context-menu Clear entry when some of the selection stays (see
   *  `clearMenuEntry`): one required cell, the cleared columns by name, or
   *  their number of cells; then what stays, and "nothing to clear". */
  replaceValue: (field: string) => string;
  clearFields: (fields: string[]) => string;
  clearCount: (count: number) => string;
  clearKeeps: (fields: string[]) => string;
  clearNothing: string;
  /** The note under the open cell editor; `<k>` marks a key, `<b>` a value.
   *  `value` is the stored value with its unit, '' when the cell has none. */
  editorRequired: (field: string, value: string) => string;
  editorInvalid: (reason: string, value: string) => string;
  /** `ready`: Enter would save the draft as it stands. */
  editorReplaces: (value: string, ready: boolean) => string;
  /** The `reason` for text the column cannot read at all. */
  editorUnreadable: (numeric: boolean) => string;
}

export const DEFAULT_GRID_LABELS: GridLabels = {
  copy: (suffix) => `Copy${suffix}`,
  cut: (suffix) => `Cut${suffix}`,
  clear: (suffix) => `Clear${suffix}`,
  paste: 'Paste',
  fillDown: 'Fill down',
  insertAbove: (rowsLabel) => `Insert ${rowsLabel} above`,
  insertBelow: (rowsLabel) => `Insert ${rowsLabel} below`,
  deleteRows: (rowsLabel) => `Delete ${rowsLabel}`,
  rowNoun: (count) => (count === 1 ? 'row' : 'rows'),
  columnNoun: (count) => (count === 1 ? 'column' : 'columns'),
  editCellAria: (columnHeader, rowNumber) => `Edit ${columnHeader} row ${rowNumber}`,
  shortcutCopy: 'Ctrl+C',
  shortcutCut: 'Ctrl+X',
  shortcutPaste: 'Ctrl+V',
  shortcutClear: 'Del',
  shortcutFillDown: 'Ctrl+D',
  sortAscending: (columnHeader) => `Sort by ${columnHeader}, ascending`,
  sortDescending: (columnHeader) => `Sort by ${columnHeader}, descending`,
  sortClear: (columnHeader) => `Clear sort by ${columnHeader}`,
  replaceValue: (field) => `Replace ${field}`,
  clearFields: (fields) => `Clear ${fields.join(', ')}`,
  clearCount: (count) => (count === 1 ? 'Clear 1 cell' : `Clear ${count} cells`),
  clearKeeps: (fields) => `Keeps ${fields.join(', ')}`,
  clearNothing: 'Nothing to clear',
  editorRequired: (field, value) =>
    value === ''
      ? `${field} is required. Type a value.`
      : `${field} is required. Type a new value, or <k>Enter</k> / <k>Esc</k> keeps <b>${value}</b>.`,
  editorInvalid: (reason, value) =>
    value === '' ? `${reason}.` : `${reason}. <k>Esc</k> keeps <b>${value}</b>.`,
  editorReplaces: (value, ready) =>
    `was <b>${value}</b>${ready ? ' · <k>Enter</k> replaces it' : ''} · <k>Esc</k> keeps ${value}`,
  editorUnreadable: (numeric) => (numeric ? 'This is not a number' : 'This is not a valid value'),
};

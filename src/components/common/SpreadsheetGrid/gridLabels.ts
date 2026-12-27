/**
 * User-facing chrome strings for SpreadsheetGrid (context menu, shortcut hints,
 * editor aria-label). The grid itself stays i18next-free: hosts localize by
 * passing a (partial) `labels` prop backed by their own `t()`; anything not
 * provided falls back to these English defaults.
 */
import type { PasteHabit } from './pasteHabits';

export interface GridLabels {
  /** Context-menu entries taking the selection-shape suffix the grid computes:
   *  '' for a plain range, ' 3 shots' for full rows, ' 2 columns' for full
   *  columns (leading space included). */
  copy: (suffix: string) => string;
  cut: (suffix: string) => string;
  /** Clearing values: of the selected cells, or of the cells in whole rows. */
  clearCells: (count: number) => string;
  clearInRows: (count: number) => string;
  /** Why Clear is off: nothing to clear, or only values that must stay. */
  nothingToClear: string;
  requiredStay: string;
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
  /** Why a cell takes no value, in the words beside it. */
  problem: {
    locked: string;
    notApplicable: string;
    /** An empty cell where a reading is required. */
    missing: string;
    notANumber: string;
    unreadable: string;
    /** After it, for a reading that is optional. */
    mayBeEmpty: string;
  };
  /** Beside a refused edit / pasted cell: how to keep what is stored. */
  escKeeps: (stored: string) => string;
  keep: (stored: string) => string;
  keepEmpty: string;
  /** The strip over a held paste (`pastePreview`). */
  held: {
    title: string;
    /** Shown for a moment when the user does something else first. */
    finishFirst: string;
    values: (count: number) => string;
    toFix: (count: number) => string;
    ready: string;
    /** Values whose row was deleted meanwhile. */
    gone: (count: number) => string;
    next: string;
    apply: (count: number) => string;
    nothingLeft: string;
    cancel: string;
    fixFirst: (count: number) => string;
    /** "The same change for the others": what was changed, how many are alike,
     *  and the button that changes them. */
    changed: (from: string, to: string) => string;
    alike: (habit: PasteHabit, count: number, column: string) => string;
    changeAll: (habit: PasteHabit, count: number) => string;
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The words around a number that a habit writes: `m`, or `~ ... m` for both. */
export const habitAffix = (h: PasteHabit): string =>
  h.kind === 'number' ? [h.before, h.after].filter((s) => s !== '').join(' ... ') : '';

export const DEFAULT_GRID_LABELS: GridLabels = {
  copy: (suffix) => `Copy${suffix}`,
  cut: (suffix) => `Cut${suffix}`,
  clearCells: (count) => (count === 1 ? 'Clear cell' : 'Clear cells'),
  clearInRows: (count) => (count === 1 ? 'Clear cells in row' : 'Clear cells in rows'),
  nothingToClear: 'Nothing to clear',
  requiredStay: 'Required values cannot be cleared',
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
  problem: {
    locked: 'This cell is read-only.',
    notApplicable: 'This column has no value on this row.',
    missing: 'A reading is required here.',
    notANumber: 'This is not a number.',
    unreadable: 'This cannot be used here.',
    mayBeEmpty: 'Leave it empty if it was not measured.',
  },
  escKeeps: (stored) => `Esc keeps ${stored}.`,
  keep: (stored) => `Keep ${stored}`,
  keepEmpty: 'Leave it empty',
  held: {
    title: 'Paste preview, nothing saved yet.',
    finishFirst: 'Finish this paste first: Paste or Cancel.',
    values: (n) => plural(n, 'value'),
    toFix: (n) => `${n} to fix`,
    ready: 'ready to paste',
    gone: (n) => `${plural(n, 'value')} left out: the row is gone.`,
    next: 'Next problem',
    apply: (n) => `Paste ${plural(n, 'value')}`,
    nothingLeft: 'Close, nothing to paste',
    cancel: 'Cancel',
    fixFirst: (n) => `Fix the ${plural(n, 'marked cell')} first`,
    changed: (from, to) => (to === '' ? `You cleared "${from}".` : `You changed "${from}" to ${to}.`),
    alike: (h, n, column) =>
      h.kind === 'keep' && h.what === 'locked'
        ? `${plural(n, 'more locked cell')}.`
        : h.kind === 'keep' && h.what === 'blank'
          ? `${plural(n, `more empty ${column} cell`)}.`
          : `${plural(n, `more ${column} value`)} written the same way.`,
    changeAll: (h, n) =>
      h.kind === 'keep'
        ? `Keep the stored value in all ${n}`
        : habitAffix(h) !== ''
          ? `Remove "${habitAffix(h)}" from all ${n}`
          : `Change all ${n} the same way`,
  },
};

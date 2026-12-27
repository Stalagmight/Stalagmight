import type { ReactNode } from 'react';

/**
 * SpreadsheetGrid - a self-contained, library-free, Excel-like editing grid.
 *
 * Clean-room note: implemented from observable spreadsheet behaviour and
 * commodity algorithms only; no third-party grid library source was referenced.
 *
 * The grid is **controlled**: it renders the `rows` you pass and emits edits via
 * callbacks. It never mutates your data. Selection/active-cell/edit-mode are
 * owned internally (transient, high-frequency state); persisted concerns
 * (hidden/ordered columns, column widths) are lifted to props so the host can
 * store them.
 *
 * Survey-specific behaviour (frozen rows, computed columns, azimuth deltas,
 * locale parsing) plugs in through `GridColumn` predicates and `parse`, so the
 * grid itself stays domain-agnostic and reusable.
 */
export interface GridColumn<Row> {
  /** Stable identity for the column. Selection/copy/paste are keyed by this,
   *  never by position, so hiding/reordering never desyncs a selection. */
  key: string;
  header: string;
  /** The column's name inside a sentence ("Length is required"), where the
   *  short {@link header} ("Len (m)") would not read. Defaults to the header. */
  fieldName?: string;
  /** What a value of this column carries after it in a sentence (" m", "°"). */
  unitSuffix?: string;
  /** Width in px (default {@link DEFAULT_COL_WIDTH}). Fixed widths keep the
   *  selection-overlay geometry exact. */
  width?: number;
  /** Let this column absorb leftover horizontal space so the grid fills its
   *  container instead of leaving an empty gutter on the right (e.g. a comment
   *  column). {@link width} is its minimum; extra space is split across all grow
   *  columns. A manual resize PINS the column: it keeps the dragged width and stops
   *  absorbing leftover, so the grid may then sit narrower than its container.
   *
   *  A pinned width is NOT capped to the current container. A per-window cap was
   *  tried and reverted - see the rationale on `applyWidthOverrides` in
   *  `useColumnWidths.ts`, which is the authority here: capping froze the handle
   *  on a widening drag while the raw dragged value still reached config.toml.
   *  So a wide drag on a big monitor can leave a horizontal scrollbar on a
   *  smaller one; that is bounded by MAX_COL_WIDTH and is recoverable by dragging
   *  back, which the frozen handle was not. */
  grow?: boolean;
  align?: 'left' | 'center' | 'right';

  /** Read the cell's logical value from a row. */
  getValue: (row: Row, rowIndex: number) => unknown;
  /** Format the value for display AND for the clipboard (so a copy round-trips
   *  into a same-locale spreadsheet). Defaults to `String(value ?? '')`. */
  format?: (value: unknown, row: Row) => string;
  /** Custom cell content (badges, dropdowns, icons). Defaults to formatted text. */
  render?: (row: Row, rowIndex: number) => ReactNode;

  /** Whether the column accepts edits at all (default false → read-only). */
  editable?: boolean;
  /** Per-cell override; if present it wins over {@link editable}. Use for frozen
   *  rows / closure-adjusted mode at integration time. */
  isEditable?: (row: Row, rowIndex: number) => boolean;

  /** Coercion hint used by the default parser and for type-to-edit gating. */
  kind?: 'text' | 'number' | 'number-nullable';
  /** Open a larger multi-line editor (comments etc.) instead of the
   *  cell-sized one. The one-line cell shows the value's lines joined by
   *  " / " (`oneLineCellText`); the tooltip, the editor and the clipboard
   *  keep its line breaks. */
  multiline?: boolean;
  /** Suppress the inline cell editor - no double-click, F2 or type-to-edit -
   *  while leaving the column WRITABLE by paste, fill and clear.
   *
   *  For a column whose {@link render} is itself the control (a cycling badge, a
   *  toggle): typing a value into it is a second, worse way to do what a click
   *  already does, and opening a text box over a one-glyph cell reads as a bug.
   *  Distinct from clearing {@link editable}, which would also cut off the bulk
   *  paths - stamping one value down a run with the fill handle stays the point
   *  of having the column in the grid at all. */
  noInlineEdit?: boolean;
  /** Keyboard equivalent of the click that {@link render}'s own control handles,
   *  for a {@link noInlineEdit} column. Without it that flag removes EVERY
   *  keyboard path - F2, Space and type-to-edit all route through the cell
   *  editor - leaving a cell a keyboard-only user can focus but never change,
   *  while every other column in the grid stays editable. `dir` mirrors the
   *  click's Shift modifier, so Shift+Space cycles backwards. */
  activate?: (row: Row, rowIdx: number, dir: 1 | -1) => void;
  /** The cell's editor is the host's own popover (a people list, a date): every
   *  way into an edit - Enter, F2, Space, a double click anywhere in the cell,
   *  a typed character - calls this instead, with the typed character as
   *  `seed` ('' for the others). The grid then never opens its text editor over
   *  the cell and never commits a typed character through {@link parse}, which
   *  stays for paste, fill and clear. Implies {@link noInlineEdit}. */
  openEditor?: (row: Row, rowIdx: number, seed: string) => void;
  /** Parse a raw typed/pasted string into the value to commit. Return
   *  `undefined` to SKIP the write (e.g. a non-finite number, or an empty string
   *  into a non-nullable numeric - never silently write 0). Defaults to a
   *  locale-aware parser based on {@link kind}. */
  parse?: (raw: string, row: Row) => unknown;
  /** Hint drawn in an empty cell ("req"). Never copied or edited as a value. */
  placeholder?: (row: Row, rowIndex: number) => string | undefined;
  /** Validate a parsed value before it is committed. Return an error message to
   *  REJECT it, or `null` to accept. An interactive edit shows the message beside
   *  the editor, which stays open; a paste holds or keeps the text (see
   *  `pastePreview` / `refusedText` on the grid), fill and move skip the cell.
   *  Clears are never validated, and a value the cell already holds is no edit,
   *  so an existing bad value can be copied and pasted back with its row. */
  validate?: (value: unknown, row: Row) => string | null;
  /** What to say of text {@link parse} cannot read ("Use J, R or leave it
   *  empty."). Default: a generic "not a number" / "cannot be used here". */
  unreadable?: string;
  /** A second line under a refusal: how to write what was probably meant (a tie
   *  is 0.001, not 0). Gets the parsed value; `null` adds nothing. */
  fixHint?: (value: unknown) => string | null;
  /** Why this cell is locked, for a paste that would change it. Default: a
   *  generic "read-only". */
  lockedReason?: (row: Row, rowIndex: number) => string | null;
  /** Text of a value that is not on the row yet (a paste preview). Needed only
   *  when {@link format} reads the row instead of the value it is given. */
  formatPasted?: (value: unknown) => string;
  /** Does this column apply to this row at all? `false` renders a blank
   *  "not applicable" cell (lighter than the locked look, no not-allowed
   *  cursor), never takes an edit (type/paste/fill/clear/move skip it), copies
   *  as '' and is skipped by Tab. Defaults to applicable. For grids that mix
   *  row kinds (the Data workspace's station / shot rows). */
  isApplicable?: (row: Row, rowIdx: number) => boolean;
  /** The cell must have a value: on a stored row it is never emptied (README
   *  "Required cells"). Defaults to whether {@link parse} has no value for an
   *  empty string, as `kind: 'number'` has none. */
  required?: boolean;
  /** Leave this column alone when a clear covers other columns too ("Clear
   *  row"): emptying it is a decision of its own, not the absence of a value -
   *  a shot kind parses '' to "Normal", so clearing a row's readings turned a
   *  Jump into a normal shot. A clear of this column alone still works, and so
   *  does a clear of a draft row. */
  keepInRangeClear?: boolean;
  /** Can the header be clicked to sort (the grid shows the sort affordance;
   *  the host owns the order through `sort` / `onSortChange`). */
  sortable?: boolean;
  /** Extra class on this column's header cell (e.g. "revealed by search"). */
  headerClassName?: string;
  /** Tooltip on this column's header cell. */
  headerTitle?: string;
}

/** Substring highlights for one cell's formatted text (`format(getValue())`),
 *  e.g. find matches. `current` is the focused match, drawn stronger. */
export interface CellMarks {
  ranges: readonly (readonly [number, number])[];
  current?: readonly [number, number];
}

export type GridScrollAlign = 'auto' | 'center' | 'top';

/** Host request to bring a cell into view and make it active. A new `nonce`
 *  re-fires the same target. */
export interface GridScrollRequest {
  row: number;
  colKey?: string;
  /** 'auto' = minimum scroll (default); 'center' = centre the row; 'none' =
   *  leave the scroll position alone (columns too), the cell in view or not. */
  align?: GridScrollAlign | 'none';
  /** Scroll here first (the browser clamps it), e.g. to where the user left the
   *  grid; `align` then brings the cell into view from there. */
  position?: { left: number; top?: number };
  nonce: number;
  /** Move DOM focus to the grid: `true` always, `false` never. Default: only
   *  when focus is already inside the grid or on <body>, so a host input the
   *  user is typing in (a find box) keeps it. */
  focus?: boolean;
  /** Open the cell's editor too. */
  edit?: boolean;
}

/** A host entry appended to the grid's right-click menu. */
export interface GridExtraMenuItem {
  label: string;
  onClick: () => void;
  testId?: string;
  disabled?: boolean;
  /** Draw a divider above this item. */
  separatorBefore?: boolean;
  /** Above the built-in entries instead of below them. */
  first?: boolean;
  /** Key hint at the entry's right. */
  shortcut?: string;
  /** Destructive: the entry reads in the error colour. */
  danger?: boolean;
}

/** An Enter that is about to move the active cell (see {@link GridEntryFlow}). */
export interface GridEnter {
  rowIndex: number;
  colKey: string;
  /** It just committed a changed value into this cell. */
  edited: boolean;
  /** Shift+Enter. */
  back: boolean;
  /** No further row of this run takes the column, so the cell would stay. */
  end: boolean;
}

/**
 * How typing runs through a host's rows. The grid knows cells; the host knows
 * where one record list ends and which rows it has not stored yet.
 */
export interface GridEntryFlow<Row> {
  /** May Enter pass from one row to the other? Default: always. */
  continues?: (from: Row, to: Row) => boolean;
  /** A row the host holds but has not stored. Tab stays inside it, its required
   *  cells can be emptied (reported through `onClearMissing`), and a paste begun
   *  on stored rows passes over it. */
  isUnsaved?: (row: Row) => boolean;
  /** Called before Enter moves the active cell; true = the host took the key. */
  onEnter?: (at: GridEnter) => boolean;
  /** Insert or Alt+Down (after), Alt+Up (before). An open editor commits first. */
  onInsert?: (rowIndex: number, where: 'before' | 'after') => void;
}

/** Cells of stored rows that a clear, or the source side of a cut or a drag,
 *  left as they were although the user could have edited them. Columns are named
 *  by {@link GridColumn.fieldName}. */
export interface KeptCells {
  how: 'clear' | 'move';
  /** How many other cells the same gesture did clear. */
  cleared: number;
  /** Columns whose cells must have a value. */
  required: string[];
  /** {@link GridColumn.keepInRangeClear} columns. */
  passedOver: string[];
}

/** A cell identified by data-row index + column key (never DOM/position). */
export interface CellCoord {
  row: number;
  colKey: string;
}

/** A selection rectangle plus the active cell.
 *  - `anchor` / `focus` are the rectangle corners (`focus` is the moving corner
 *    while extending).
 *  - `active` is where typing/editing happens and the unfilled "white" cell.
 *    During a range extension it stays put (Google-Sheets behaviour); Tab/Enter
 *    cycle it within the rectangle. For a single-cell selection all three are
 *    equal. */
export interface GridSelection {
  anchor: CellCoord;
  focus: CellCoord;
  active: CellCoord;
}

/**
 * What a host's `onEdit` returns when it holds a typed edit for an answer
 * (the stations grid asks whose station a dotted cell shows first): the grid
 * then keeps the active cell on the edited one instead of moving on with
 * Enter, so the cursor is where the prompt is about (RS-FX8, N6).
 */
export const EDIT_HELD = 'held' as const;

/** A single resolved edit emitted to the host. `value` is already coerced. */
export interface CellEdit {
  row: number;
  colKey: string;
  value: unknown;
  /** Text the column refused, kept by a host that passes `refusedText` (its rows
   *  are a form, not the survey). `value` is then `undefined`: the cell holds no
   *  value, only this text to fix. An edit without it clears any kept text. */
  refused?: string;
}

/** What a paste did, for the host's notice. Cells of rows the paste passed over
 *  on purpose (a station row under shot-only columns) are in none of these. */
export interface PasteReport {
  written: number;
  /** Fell past the grid's last row or column. */
  clipped: number;
  /** Text the column refused, left out. */
  invalid: number;
  /** Locked cells whose value the paste would have changed, left alone. */
  locked: number;
}

/** What a cell would hold if a {@link GridStaging} were applied. */
export interface StagedCell {
  /** What it holds now, struck through before the new text. Left out for a row
   *  that does not exist yet, or when nothing changes. */
  from?: string;
  to: string;
  /** `change`: an ordinary edit. `warning`: one outside the rows the paste
   *  started on. `new`: a cell of a new row. `missing`: a reading it still
   *  needs. `error`: a pasted value the cell cannot take. */
  tone: 'change' | 'warning' | 'new' | 'missing' | 'error';
  title?: string;
}

/** Rows the host put among `rows` for a staging only. */
export interface InsertedRows {
  at: number;
  count: number;
  /** Where the selection goes when it was on one of them and they are gone. */
  home: number;
}

/**
 * Edits the host holds back for a decision (a paste that runs past the rows it
 * started on). The grid draws them in place and stays navigable; the host says
 * which cells may be corrected (`isEditable`) and takes the keys that decide.
 */
export interface GridStaging<Row> {
  /** Finish an open correction before the host acts on the staged values. */
  commitEditor?: { current: (() => boolean) | null };
  cell: (row: Row, rowIndex: number, colKey: string) => StagedCell | undefined;
  /** Draw a fence under this row: the end of the rows the paste started on. */
  fenceAfterRow: number;
  inserted: InsertedRows | null;
  /** Scroll this row into view, once per `nonce`. */
  reveal: { row: number; nonce: number };
  /** Drop the staging: a paste elsewhere starts over. */
  release: () => void;
  /** Enter on a cell, or closing its editor (`corrected`): the host acts, and
   *  returns the cell to open next, if any. The grid opens it within the same
   *  key press, so nothing typed right after it is lost. */
  enter: (cell: CellCoord, corrected: boolean) => CellCoord | null;
}

export const DEFAULT_COL_WIDTH = 120;
export const ROW_HEIGHT = 33;
/** The sticky column header, above the rows in the same scroller. */
export const HEADER_HEIGHT = 33;

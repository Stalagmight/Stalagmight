import type { CellCoord, KeptCells } from './types';
import type { GridStaging } from './types';
import type { PasteOverflow } from './gridPasteOverflow';
import type { PastePreviewConfig } from './usePastePreview';
import type { PasteReport } from './types';
import type { CSSProperties, ReactNode } from 'react';
import type { GridColumn, CellEdit, CellMarks, GridEntryFlow, GridExtraMenuItem, GridScrollRequest, EDIT_HELD } from './types';
import type { GridLabels } from './gridLabels';
import type { RowDelete } from './gridDelete';
import type { Rect } from './gridGeometry';

export interface GridSelectionInfo {
  rows: number;
  cols: number;
  activeRow: number;
  activeColKey: string;
  /** Inclusive bounds, plus the selected column keys in visible order. */
  rect: Rect & { colKeys: string[] };
}

export interface SpreadsheetGridProps<Row> {
  columns: GridColumn<Row>[];
  rows: Row[];
  /** Stable key per row (used for React keys only). */
  rowKey: (row: Row, index: number) => string | number; rowTestId?: (row: Row, index: number) => string | undefined; cellTestId?: (row: Row, index: number, colKey: string) => string | undefined;
  /** Commit a single coerced cell value. Returning {@link EDIT_HELD} keeps
   *  the active cell where it is (the host asks something first). */
  onEdit: (rowIndex: number, colKey: string, value: unknown) => void | typeof EDIT_HELD;
  /** Commit many coerced edits as ONE undo unit (paste / fill / clear). */
  onBatchEdit?: (edits: CellEdit[]) => unknown;
  /** Offer moving the selected cells by dragging the selection's edge (needs
   *  `onBatchEdit`; default true). A host whose batch is not a move target
   *  (the stations grid) turns it off. */
  allowCellMove?: boolean;
  /** A REQUIRED cell of a DRAFT row was emptied: drop the field, so a later
   *  commit cannot resurrect the value the user cleared (no value goes through
   *  {@link onEdit}: there is none to write). Never called for a stored row,
   *  whose required cells always hold a reading - see {@link isDraftRow}. */
  onClearMissing?: (rowIndex: number, colKey: string) => void;
  /** Which rows are drafts, i.e. no stored record yet. Default: all of them
   *  with {@link onClearMissing}, none without it; a host that mixes the two
   *  says which. On a stored row a required cell is never shown empty while the
   *  record holds its value (#918): Delete on it opens the editor to replace
   *  the reading, and a range clear leaves it and reports {@link onCellsKept}.
   *  Keep the function's identity stable. */
  isDraftRow?: (row: Row) => boolean;
  /** A clear left cells of stored rows as they were, or a cut or a drag could
   *  only copy them. Let the host say so. */
  onCellsKept?: (info: KeptCells) => void;

  /** Locale for number parsing/formatting (default: 'en-US'). At integration
   *  pass the app's active locale so comma-decimals parse correctly. */
  locale?: string;
  /** Visible height in px (default 400). */
  height?: number;

  /** Column keys hidden from view (controlled). `id`-style columns can be kept
   *  always-on by the host simply by never hiding them. The grid never writes
   *  this back: hiding is offered by host chrome (a Columns menu next to the
   *  table), so the host is the only thing that changes it. */
  hiddenColumns?: string[];
  /** Visible column order as a list of keys (controlled). Unknown/missing keys
   *  fall back to declaration order. */
  columnOrder?: string[];
  onColumnOrderChange?: (order: string[]) => void;
  /** Manual column-width overrides in px, keyed by column key. A missing key
   *  means "no override", so the column keeps its declared `width`. Seeds the
   *  grid; live resizing is tracked internally for responsiveness. */
  columnWidths?: Record<string, number>;
  /** Fired when a resize COMMITS (mouse-up or double-click autofit), not on every
   *  mousemove - so a host that persists this doesn't write once per pixel. A
   *  resize abandoned via window blur is not committed. */
  onColumnWidthsChange?: (widths: Record<string, number>) => void;
  /** Reorder rows by dragging the row-number gutter. Move the contiguous block
   *  of data-row indices [fromStart..fromEnd] so it starts before `toIndex` (an
   *  insertion boundary in the ORIGINAL indexing). Omit to disable row moving
   *  (the gutter then only selects). The host owns row order, so it must apply. */
  onMoveRows?: (fromStart: number, fromEnd: number, toIndex: number) => void;
  /** Insert `count` blank rows before `beforeIndex` (host owns the row set).
   *  Enables "Insert N rows above/below" in the context menu. */
  onInsertRows?: (beforeIndex: number, count: number) => void;
  /** Let a paste run PAST the last row instead of clipping there, emitting
   *  edits for rows that do not exist yet. Only for a host whose row set is
   *  provisional and grows to fit (it must extend `rows` when an edit lands
   *  beyond the end); the default clips, because a host backing committed rows
   *  has nowhere to put them. Columns are clipped either way.
   *
   *  Requires {@link growRowTemplate}: a column's `parse` and `validate` both
   *  take the row they are writing to, so without a stand-in they would be
   *  skipped for every row the paste creates - and the same block would then
   *  land under DIFFERENT rules depending on how far down each line fell. */
  pasteGrowsRows?: { growRowTemplate: () => Row };
  /** How many of the LAST rows are a placeholder rather than data - the trailing
   *  blank a host renders as an invitation and materializes on first edit. The
   *  row-counting context-menu entries stop short of them, so "Delete 3 shots"
   *  on a gutter drag that swept the blank names, inserts and deletes the same
   *  two rows the host can actually act on. Default 0 (no placeholder). */
  trailingPlaceholderRows?: number;
  /** Delete the contiguous rows [fromRow..toRow] (host owns the row set).
   *  Enables the Delete entry of the context menu, and the Delete key on
   *  picked rows (`deleteActionFor`). Return `false` when the delete did NOT happen -
   *  refused, or deferred behind a confirm - and the selection is left alone;
   *  anything else (including `void`) counts as done. Without that the grid
   *  would clear a selection the user still has rows for, and clear it BEFORE
   *  they answer a confirm about those very rows. */
  onDeleteRows?: (fromRow: number, toRow: number) => boolean | void;
  /** What deleting these rows is called, whether the host asks first, or why
   *  it can't be done. */
  describeRowDelete?: (fromRow: number, toRow: number) => RowDelete;
  /** The Delete key was pressed on rows `describeRowDelete` refuses. */
  onRowDeleteRefused?: (reason: string) => void;
  /** Called after a paste that couldn't be applied in full: `written` cells were
   *  committed, `clipped` fell past the grid's last row/column, `skipped` landed
   *  on read-only/unparseable cells. Let the host surface a notice. */
  onPasteReport?: (info: PasteReport) => void;
  /** Never write part of a paste: one that holds a value its cell cannot take is
   *  shown in place, uncommitted, until it is fixed or cancelled. */
  pastePreview?: PastePreviewConfig;
  /** For a host whose rows are a form (nothing in them is saved yet): the text it
   *  keeps in a cell whose column refused it. Passing it makes the grid hand such
   *  text over as `CellEdit.refused`, typed or pasted, instead of dropping it.
   *  The host must then refuse to save while a cell holds any. */
  refusedText?: (row: Row, rowIndex: number, colKey: string) => string | undefined;
  /** Stored records can require atomic, group-bounded paste and forbid visual blanks. */
  recordPolicy?: {
    group: (row: Row) => number | string;
    overflow: (paste: PasteOverflow) => void;
    tooWide: () => void;
    required: () => void;
  };
  /** A key meant to edit a cell the grid will not write (typing, F2, a
   *  double-click, Delete) - for a host whose whole grid is read-only to say
   *  why instead of swallowing the key. */
  staging?: GridStaging<Row> | null;
  entry?: GridEntryFlow<Row>;
  /** A key meant to edit a cell the grid will not write (typing, F2, a
   *  double-click, Delete) - for a host whose whole grid is read-only to say
   *  why instead of swallowing the key. */
  onLockedEdit?: (cell: CellCoord) => void;
  /** Fired with the row index under the pointer (null on leave) - for host-level
   *  hover effects (e.g. highlighting the corresponding map feature). */
  onRowHover?: (rowIndex: number | null) => void;
  /** External row selection: when this CHANGES to an in-range row index, the
   *  grid moves its selection/active cell to that row (keeping the active
   *  column). Internal navigation never writes back through this prop, so it
   *  can't loop with {@link onActiveCellChange}. */
  selectedRow?: number | null;
  /** Row index to tint with `sg-row-hover` (e.g. hovering the matching map
   *  feature). Purely visual; never affects selection. */
  hoveredRow?: number | null;
  /** Extra class for a row element (e.g. a frozen-row tint). */
  rowClassName?: (row: Row, rowIndex: number) => string | undefined;
  /** Extra class for a single cell (e.g. tint a required-but-empty field). */
  cellClassName?: (row: Row, rowIndex: number, colKey: string) => string | undefined;
  /** Label for the row-number gutter (default: 1-based row index). E.g. a
   *  domain id like "5:3" so rows match what the rest of the app calls them. */
  rowLabel?: (row: Row, rowIndex: number) => ReactNode;
  /** Gutter width in px (default 48) - widen when rowLabel renders something
   *  larger than a plain row number. */
  gutterWidth?: number;
  /** Namespace for EVERY test ID the grid emits: cells (`<prefix>-cell-2-len`),
   *  headers, the editor and the context menu. Defaults to `grid`, which is what
   *  the existing selectors already say. A second grid mounted alongside the
   *  first must override it, or both answer to the same selectors and any query
   *  for one of them is ambiguous. */
  testIdPrefix?: string;
  /** Right-click on a column header - let the host show its own menu (hide
   *  column, switch column families, ...). The grid only prevents the native
   *  menu when this is set. */
  onHeaderContextMenu?: (colKey: string, pos: { x: number; y: number }) => void;
  /** Chrome strings (context menu, shortcut hints, editor aria-label) - partial,
   *  merged over the English {@link DEFAULT_GRID_LABELS}.
   *  The grid stays i18next-free; hosts pass `t()`-backed labels (including a
   *  domain `rowNoun` so menus say "Delete shot", "Copy 3 shots"). */
  labels?: Partial<GridLabels>;
  /** Fired whenever the selection rectangle or active cell changes (and once
   *  on mount) - lets a host render its own name-box/indicator. */
  onSelectionChange?: (sel: GridSelectionInfo) => void;
  /** Host-provided context-menu entries appended after the built-in ones
   *  (e.g. "Remove draft row"). Called with the selection's row range when the
   *  menu opens; return [] to add nothing for that selection. */
  extraContextMenuItems?: (sel: { fromRow: number; toRow: number }) => GridExtraMenuItem[];
  /** Bring a row (+ column) into view and make it active (see GridScrollRequest). */
  scrollTo?: GridScrollRequest | null;
  /** Current sort (drawn as a header indicator + aria-sort). Host-owned. */
  sort?: { colKey: string; dir: 'asc' | 'desc' } | null;
  /** Header sort affordance clicked: next direction, or null to clear. */
  onSortChange?: (colKey: string, dir: 'asc' | 'desc' | null) => void;
  /** Substring highlights per cell (find matches). Must be O(1) per call. */
  cellMarks?: (row: Row, rowIndex: number, colKey: string) => CellMarks | undefined;
  /** Inline style per row, e.g. `{ '--sg-row-tint': '#hex' }` for a row tint
   *  that composes under selection / hover. */
  rowStyle?: (row: Row, rowIndex: number) => CSSProperties | undefined;
  /** Change this when the rows are re-ordered / re-filtered with the same count:
   *  index-based transient state (copy/cut marquee, open editor, range
   *  selection) is reset so it can't land on a different row. */
  rowsVersion?: string | number;
  /** Group-header rows: when this returns content for a row, the row renders
   *  as ONE full-width band (content sticky to the left edge so it stays
   *  visible while scrolling horizontally) instead of per-column cells. Its
   *  cells are not applicable (no edits, blank copy, skipped by Tab). */
  groupRowContent?: (row: Row, rowIndex: number) => ReactNode | undefined;
  /** Where a group row's band content starts: 'band' (default, just right of
   *  the gutter) or 'gutter' (inside the gutter, `groupContentInset` px from
   *  its left edge, flowing on across the band; sticky to the left edge while
   *  scrolling horizontally). The gutter's `rowLabel` for a group row still
   *  renders underneath (e.g. a rail elbow in the inset). In 'gutter' mode the
   *  content is a child of the sticky gutter: it paints above the gutter and
   *  the band, a click / right-click on it is a gutter one, and its width is
   *  capped at the visible area. See README "Mixed-row / workspace props". */
  groupContentStart?: 'band' | 'gutter';
  /** Left inset (px, default 0) of group content when `groupContentStart` is
   *  'gutter'. */
  groupContentInset?: number;
  /** Content for the frozen top-left header corner (above the gutter), given
   *  the index of the first row visible below the header (-1 when there are no
   *  rows): the first row whose top is at or below the header's bottom edge.
   *  Re-evaluated as the grid scrolls, but called again only when that index
   *  (or this callback's identity) changes; only the corner re-renders. Rendered
   *  left-aligned, one line, ellipsized, its text as the tooltip. Must be cheap. */
  headerCorner?: (firstVisibleRow: number) => ReactNode;
  /** One spanning element over a contiguous run of columns on a row (e.g. a
   *  station's link chips across the shot-only columns it has no value in).
   *  `from`/`to` are column keys; the span covers every VISIBLE column from
   *  `from` to `to` inclusive in display order (a hidden end clamps inward,
   *  reversed ends swap; nothing visible = no span). The covered cells keep their
   *  cell semantics (selection, N/A, no edits); the span is drawn above them,
   *  is not selectable, and passes clicks through except on its interactive
   *  children (which must stop mousedown/click propagation). Return undefined
   *  for no span. Must be O(1). */
  spanCells?: (row: Row, rowIndex: number) => { from: string; to: string; content: ReactNode } | undefined;
  /** Constrain a column reorder: given the order a header drag would produce,
   *  return the order to apply (e.g. keep a group of columns contiguous). The
   *  grid also uses it to show the drop indicator where the column will land.
   *  Gets and returns the FULL order (hidden columns included); an answer equal
   *  to the current order is a no-op drop (no line, nothing on release). */
  constrainColumnOrder?: (order: string[]) => string[];

  className?: string;
  /** Notified when the user moves the focus (active cell) - wire to app
   *  selection (map/detail sync) at integration. */
  onActiveCellChange?: (rowIndex: number, colKey: string) => void;
}

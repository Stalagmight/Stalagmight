import type { SpreadsheetGridProps } from './gridProps';
export type { SpreadsheetGridProps } from './gridProps';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTouchContextMenu } from '../../../hooks/useTouchContextMenu';
import { useDismissableLayer } from '../../../hooks/useDismissableLayer';
import './SpreadsheetGrid.css';
import {
  type GridColumn,
  type GridSelection,
  type CellCoord,
  type CellEdit,
  type GridScrollAlign,
  HEADER_HEIGHT, ROW_HEIGHT, EDIT_HELD,
} from './types';
import { parseTSV, serializeRangeToTSV } from './gridClipboard';
import {
  useColumnWidths,
  computeColumnWidths,
  MIN_COL_WIDTH,
  MAX_COL_WIDTH,
  AUTOFIT_MAX_COL_WIDTH,
} from './useColumnWidths';
import { DEFAULT_GRID_LABELS, type GridLabels } from './gridLabels';
import { GridContextMenu } from './GridContextMenu';
import { GridHeaderRow } from './GridHeaderRow';
import { activateCellIn, directTypedValue, openEditorIn, whenDrawn } from './gridActivate';
import { measureColumnWidth, fillExtent } from './gridAutoFit';
import { clearVerdict, planClear } from './gridClear';
import { deleteActionFor, type RowDelete } from './gridDelete';
import { NOT_APPLICABLE, columnApplies, groupFlagCache } from './gridApplicable';
import { GridRow, type GridRowHandlers } from './GridRow';
import { cutSourceEdits, editsOf, formatEditValue, isBlankValue, isProblem, judgeCell, parseCell, planPaste, storedText, type JudgeDeps } from './gridPastePlan';
import { planFillDrag, planFillKeys, planMove, type CopyDeps } from './gridCellCopy';
import { pastePreviewGrowth } from './pastePreview';
import { usePastePreview, type PreviewUi } from './usePastePreview';
import { GridPasteStrip } from './GridPasteStrip';
import { GridCellProblem, type CellProblem } from './GridCellProblem';
import {
  dataEdge, dataRegion, enterTarget, insertKey, nextTabRun, rowFollower, tabRunStart, tabWithinRow,
  type TabRun,
} from './gridNavigation';
import { useGridScrollRequests } from './useGridScrollRequests';
import { usePasteFallback } from './usePasteFallback';
import { GridCellEditor, GridDropLines, GridRangeOverlays, type CellEditorState } from './GridOverlays';
import { dropBoundaryAt, movedBlockEdges, planColumnDrop, type ColumnDrop } from './gridColumnMove';
import { spanRangeResolver } from './GridSpanLayer';

import {
  arrowTarget,
  clamp,
  columnOffsets,
  collapseAfterRowDelete,
  cycleActiveInRect,
  isInRect,
  placePaste,
  reconcileSelection,
  revealOffset,
  rectIsSingleCell,
  selectionRect,
  tabTargetWhere,
  type FillTarget,
  type Rect,
} from './gridGeometry';

const EDGE_SCROLL_ZONE = 26;
const GUTTER_WIDTH = 48; // frozen row-number gutter on the left

type EditState = CellEditorState;

const PRINTABLE = /^.$/u;

export function SpreadsheetGrid<Row>(props: SpreadsheetGridProps<Row>) {
  const {
    columns, rows: hostRows, rowKey, rowTestId, cellTestId, onEdit,
    onBatchEdit,
    allowCellMove = true,
    onClearMissing,
    locale = 'en-US',
    height = 400,
    hiddenColumns,
    columnOrder,
    onColumnOrderChange,
    columnWidths,
    onColumnWidthsChange,
    onMoveRows,
    onInsertRows, pasteGrowsRows,
    trailingPlaceholderRows = 0,
    onDeleteRows, describeRowDelete, onRowDeleteRefused,
    entry, recordPolicy, pastePreview, refusedText, onPasteReport, onLockedEdit,
    onRowHover,
    selectedRow,
    hoveredRow,
    rowClassName,
    cellClassName,
    rowLabel,
    gutterWidth = GUTTER_WIDTH,
    testIdPrefix = 'grid',
    labels: labelOverrides,
    onHeaderContextMenu,
    onSelectionChange,
    extraContextMenuItems,
    scrollTo,
    sort,
    onSortChange,
    cellMarks,
    rowStyle,
    rowsVersion,
    groupRowContent, groupContentStart, groupContentInset = 0, headerCorner, spanCells, constrainColumnOrder,
    className = '',
    onActiveCellChange,
  } = props;

  const labels = useMemo<GridLabels>(
    () => ({ ...DEFAULT_GRID_LABELS, ...labelOverrides }),
    [labelOverrides],
  );

  // --- Visible columns: order then hide ------------------------------------
  // The full order (hidden included) is kept too: reorders must preserve a
  // hidden column's slot so it reappears where it was when re-shown.
  const orderedKeys = useMemo(() => {
    const keys = columns.map((c) => c.key);
    if (!columnOrder || columnOrder.length === 0) return keys;
    const known = new Set(keys);
    const ordered = columnOrder.filter((k) => known.has(k));
    for (const k of keys) if (!ordered.includes(k)) ordered.push(k);
    return ordered;
  }, [columns, columnOrder]);
  const held = pastePreview?.value ?? null;
  const heldColumns = useMemo(() => [...new Set(held?.cells.map((c) => c.colKey))].join('\n'), [held]);
  const visibleColumns = useMemo(() => {
    const byKey = new Map(columns.map((c) => [c.key, c]));
    const hidden = new Set(hiddenColumns ?? []);
    // A column a held paste writes stays on screen, or its problems would not.
    for (const k of heldColumns.split('\n')) hidden.delete(k);
    return orderedKeys
      .filter((k) => !hidden.has(k))
      .map((k) => byKey.get(k))
      .filter((c): c is GridColumn<Row> => c !== undefined);
  }, [columns, orderedKeys, hiddenColumns, heldColumns]);

  // Manual width overrides. Seeded from the host (which may be restoring them
  // from config) and tracked locally during a drag, so resizing stays smooth
  // without re-rendering the host on every mousemove. Committed back on release.
  const {
    widths: colWidthOverrides,
    widthsRef,
    applyWidths,
    commitWidths,
    revertWidths,
    // `orderedKeys`, not `visibleColumns`: it is every declared column including
    // the hidden ones, so a hidden column keeps its persisted width instead of
    // being pruned as an orphan and losing it when re-shown.
  } = useColumnWidths(columnWidths, onColumnWidthsChange, orderedKeys);
  // The scroller's inner width, tracked so `grow` columns can absorb the
  // leftover space and the grid fills its container (no empty right gutter).
  const [availWidth, setAvailWidth] = useState(0);
  const colKeys = useMemo(() => visibleColumns.map((c) => c.key), [visibleColumns]);
  const widths = useMemo(
    () => computeColumnWidths(visibleColumns, colWidthOverrides, availWidth, gutterWidth),
    [visibleColumns, colWidthOverrides, availWidth, gutterWidth],
  );
  const offsets = useMemo(() => columnOffsets(widths), [widths]);
  const totalWidth = gutterWidth + (offsets[offsets.length - 1] ?? 0);
  const colIndexOf = useCallback((key: string) => colKeys.indexOf(key), [colKeys]);
  // Rebuilt on reorder / hide (and with spanCells, which re-renders the rows anyway).
  const spanRange = useMemo(() => (spanCells ? spanRangeResolver(orderedKeys, colKeys) : undefined), [spanCells, orderedKeys, colKeys]);
  const writableColIdxs = useMemo(
    () => visibleColumns.map((c, i) => (isColWritable(c) ? i : -1)).filter((i) => i >= 0),
    [visibleColumns],
  );

  // One reusable stand-in row for indexes a growing paste is about to create.
  // Only read (never mutated) by parse/validate/isEditable, so a single instance
  // is enough. `undefined` when the host has not opted into growing, which makes
  // `rowAt` below identical to a plain `rows[i]` lookup for every other host.
  const growTemplate = useMemo(() => pasteGrowsRows?.growRowTemplate(), [pasteGrowsRows]);
  // A held paste that runs past the last row is shown on rows of its own.
  const growFrom = pastePreview?.growFrom ?? hostRows.length;
  const extraRows = Math.max(0, growFrom + pastePreviewGrowth(held) - hostRows.length);
  const rows = useMemo(
    () => (extraRows > 0 && growTemplate !== undefined ? [...hostRows, ...Array.from({ length: extraRows }, () => growTemplate)] : hostRows),
    [hostRows, extraRows, growTemplate],
  );
  const keyAt = (rowIdx: number) => (rowIdx < hostRows.length ? rowKey(hostRows[rowIdx]!, rowIdx) : `sg-new-${rowIdx}`);
  const rowCount = rows.length;
  const colCount = visibleColumns.length;

  // --- State ----------------------------------------------------------------
  const firstWritable = writableColIdxs[0] ?? 0;
  const gridHasWritableColumns = writableColIdxs.length > 0;
  const [selection, setSelection] = useState<GridSelection>(() => {
    const key = colKeys[firstWritable] ?? colKeys[0] ?? '';
    const c = { row: 0, colKey: key };
    return { anchor: c, focus: c, active: c };
  });
  const [editing, setEditing] = useState<EditState | null>(null);
  const [copiedRect, setCopiedRect] = useState<Rect | null>(null);
  // A pending cut: the source range is cleared when its content is PASTED
  // (Excel semantics), so Esc cancels a cut without losing data.
  const [cutRect, setCutRect] = useState<Rect | null>(null);
  // Raw values of the last copy, so an internal paste keeps full numeric
  // precision (the clipboard TSV is display-formatted). Used only when the
  // clipboard text still matches `text`.
  const copyStash = useRef<{ text: string; values: unknown[][]; colKeys: string[] } | null>(null);
  // Provenance for `copyStash`: true while the OS clipboard is still OUR last
  // copy/cut. Set when we copy; cleared on window blur - an external app can only
  // overwrite the clipboard while it has focus, so a blur means a later text
  // match may be coincidental and must NOT be treated as an internal paste (which
  // would paste hidden raw precision or, worse, clear a pending cut source). The
  // stash stays usable via the explicit `fromStash` paste path (WebKitGTK
  // fallback), which is internal by construction regardless of focus.
  const clipboardOwned = useRef(false);
  const [fillPreview, setFillPreview] = useState<Rect | null>(null);
  const [interacting, setInteracting] = useState(false);
  const dragging = useRef(false);
  const pendingDrag = useRef<{ x: number; y: number } | null>(null);
  const fillDragging = useRef(false);
  const resizing = useRef<{ key: string; startX: number; startW: number } | null>(null);
  const dragMouseY = useRef(0);
  const autoScrollRAF = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  // Drop the stash's "internal" provenance whenever the OS clipboard may no
  // longer hold our range copy: a window blur (another app took focus and could
  // have copied), OR any copy/cut event in this document - the grid's own range
  // copy/cut preventDefault, so they never dispatch these native events; one
  // firing therefore means some OTHER source (a textarea/dialog, the cell editor,
  // a page text selection) just overwrote the clipboard.
  useEffect(() => {
    const drop = () => {
      clipboardOwned.current = false;
    };
    window.addEventListener('blur', drop);
    document.addEventListener('copy', drop);
    document.addEventListener('cut', drop);
    return () => {
      window.removeEventListener('blur', drop);
      document.removeEventListener('copy', drop);
      document.removeEventListener('cut', drop);
    };
  }, []);

  // Track the scroller's inner width so `grow` columns fill the container.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const update = () => setAvailWidth(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const [scrolled, setScrolled] = useState(false);
  const [grabbing, setGrabbing] = useState(false); // closed-hand cursor during a move drag
  const [invalidCell, setInvalidCell] = useState<CellCoord | null>(null); // rejected-edit flash
  const invalidTimer = useRef<number | undefined>(undefined);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; byKey?: boolean } | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  // Header drag: 'select' extends a multi-column selection; 'move' reorders the
  // already-selected column block (Google-Sheets behaviour).
  // A move arms only once the pointer travels past a few px (`press`), so a
  // click with drift on a selected header/gutter is never a same-place reorder.
  const colDrag = useRef<{ mode: 'select' | 'move'; anchorCol: number; fromC0: number; fromC1: number; press?: DragPress } | null>(null);
  const [colMoveDrop, setColMoveDrop] = useState<ColumnDrop | null>(null);
  // Generic floating drag-ghost (used by both column and row moves).
  const [colGhost, setColGhost] = useState<{ x: number; y: number; label: string; count: number } | null>(null);
  const rowDrag = useRef<{ mode: 'select' | 'move'; anchorRow: number; fromR0: number; fromR1: number; press?: DragPress } | null>(null);
  const [rowMoveDrop, setRowMoveDrop] = useState<{ index: number; lineY: number } | null>(null);
  // Drag the selection border to move the cells' contents (cut-and-drop).
  const cellMove = useRef<{ grabRow: number; grabCol: number; src: Rect } | null>(null);
  const [cellMoveDrop, setCellMoveDrop] = useState<Rect | null>(null);

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    scrollMargin: HEADER_HEIGHT,
    // The sticky header covers the top of the viewport, a horizontal scrollbar
    // its bottom: a row scrolled to stops clear of both.
    scrollPaddingStart: HEADER_HEIGHT,
    scrollPaddingEnd: scrollRef.current ? scrollRef.current.offsetHeight - scrollRef.current.clientHeight : 0,
  });

  // --- Derived rectangle ----------------------------------------------------
  const rect = useMemo(() => selectionRect(selection, colIndexOf), [selection, colIndexOf]);

  // Host name-box feed: selection dims + active cell, on mount and every change.
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  useEffect(() => {
    onSelectionChangeRef.current?.({
      rows: rect.r1 - rect.r0 + 1,
      cols: rect.c1 - rect.c0 + 1,
      activeRow: selection.active.row,
      activeColKey: selection.active.colKey,
    });
  }, [rect, selection.active.row, selection.active.colKey]);
  const focusColIdx = colIndexOf(selection.focus.colKey);
  const activeColIdx = colIndexOf(selection.active.colKey);
  const multiCell = !rectIsSingleCell(rect);

  // --- Helpers --------------------------------------------------------------
  const colAt = useCallback((idx: number) => visibleColumns[idx], [visibleColumns]);

  const rowAt = useCallback(
    (rowIdx: number): Row | undefined => rows[rowIdx] ?? growTemplate,
    [rows, growTemplate],
  );

  // N/A cells (isApplicable false, or any cell of a group-header row) hold no
  // value: blank, never edited, copied as '', skipped by Tab - see gridApplicable.
  // The per-row group flag is cached: bulk paths ask once per CELL, and the
  // host's groupRowContent builds JSX on every call.
  const isGroupAt = useMemo(() => groupFlagCache(rows, groupRowContent), [rows, groupRowContent]);
  const cellApplicable = useCallback(
    (rowIdx: number, col: GridColumn<Row>): boolean => {
      const row = rowAt(rowIdx);
      return row === undefined || (!isGroupAt(rowIdx) && columnApplies(col, row, rowIdx));
    },
    [rowAt, isGroupAt],
  );
  const cellEditable = useCallback(
    (rowIdx: number, col: GridColumn<Row> | undefined): boolean => {
      if (!col) return false;
      const row = rowAt(rowIdx);
      if (row === undefined || isGroupAt(rowIdx) || !columnApplies(col, row, rowIdx)) return false;
      if (col.isEditable) return col.isEditable(row, rowIdx);
      return !!col.editable;
    },
    [rowAt, isGroupAt],
  );

  // Cells whose REQUIRED value (kind 'number') the user cleared: the model
  // keeps the old value (never write 0 / never drop the field), but the cell
  // displays empty with a red "missing" tint until a value is committed.
  // Keyed by row identity, not index, so row inserts/deletes don't shift marks.
  const [missingCells, setMissingCells] = useState<ReadonlySet<string>>(new Set());
  const missKey = useCallback(
    (rowIdx: number, colKey: string): string | null => {
      const row = rows[rowIdx];
      return row === undefined ? null : `${rowKey(row, rowIdx)}:${colKey}`;
    },
    [rows, rowKey],
  );
  const unsavedAt = useCallback(
    (rowIdx: number): boolean => {
      const row = rows[rowIdx];
      return row !== undefined && !!entry?.isUnsaved?.(row);
    },
    [rows, entry],
  );
  /** Required cells were emptied. An unsaved row just loses the value: its host
   *  is told through onClearMissing and draws what it still needs itself. */
  const markMissing = useCallback(
    (cells: { row: number; colKey: string }[]) => {
      const stored = cells.filter((c) => !unsavedAt(c.row));
      if (stored.length === 0) return;
      if (recordPolicy) return recordPolicy.required();
      const keys = stored.map((c) => missKey(c.row, c.colKey)).filter((k): k is string => k !== null);
      if (keys.length) setMissingCells((prev) => new Set([...prev, ...keys]));
    },
    [recordPolicy, unsavedAt, missKey],
  );

  const columnByKey = useMemo(() => new Map(columns.map((c) => [c.key, c])), [columns]);

  const isMissing = useCallback(
    (rowIdx: number, colKey: string): boolean => {
      if (missingCells.size === 0) return false;
      const k = missKey(rowIdx, colKey);
      if (k === null || !missingCells.has(k)) return false;
      // A mark means "the model still holds a value that the cell is hiding" -
      // that is the whole reason to draw it, since the cell itself looks empty.
      // A PROVISIONAL host told to drop the field (onClearMissing) has nothing
      // left to hide, so the mark is stale: the cell is blank on its own merits
      // and a red one on an otherwise-empty row reads as an error that is not
      // there. Hosts backing committed rows keep their value, so they keep the
      // mark, which is what the data table's clear-toggle depends on.
      const row = rows[rowIdx];
      const col = columnByKey.get(colKey);
      if (row === undefined || !col) return true;
      const value = col.getValue(row, rowIdx);
      if (value === undefined || value === null || value === '') return false;
      return !(typeof value === 'number' && !Number.isFinite(value));
    },
    [missingCells, missKey, rows, columnByKey],
  );

  const parseForColumn = useCallback(
    (col: GridColumn<Row>, raw: string, rowIdx: number): unknown => parseCell(col, raw, rowAt(rowIdx), locale),
    [rowAt, locale],
  );

  // What a value would do to a cell: the one rule for typing and pasting.
  const judge = useMemo<JudgeDeps<Row>>(
    () => ({ rowAt, applicable: cellApplicable, editable: cellEditable, locale, labels }),
    [rowAt, cellApplicable, cellEditable, locale, labels],
  );
  const uiRef = useRef<PreviewUi | null>(null);
  const paste = usePastePreview<Row>({ config: pastePreview, rows, keyAt, growFrom, columnByKey, colKeys, judge, ui: uiRef });
  const { at: pastedAt, open: pasteOpen, nudge: nudgePaste } = paste;
  const refusedAt = useMemo(() => {
    if (!refusedText) return undefined;
    return (rowIdx: number, colKey: string) => {
      const row = rows[rowIdx];
      const col = columnByKey.get(colKey);
      const text = row === undefined ? undefined : refusedText(row, rowIdx, colKey);
      if (text === undefined || !col) return undefined;
      const verdict = judgeCell(judge, col, rowIdx, { text });
      return { text, reason: isProblem(verdict) ? (verdict as { reason: string }).reason : '', hint: verdict.state === 'invalid' ? verdict.hint : null };
    };
  }, [refusedText, rows, columnByKey, judge]);

  const displayAt = useCallback(
    (rowIdx: number, col: GridColumn<Row>): string => {
      const row = rows[rowIdx];
      const drawn = pastedAt(rowIdx, col.key) ?? refusedAt?.(rowIdx, col.key);
      if (drawn) return drawn.text;
      if (row === undefined || !cellApplicable(rowIdx, col) || isMissing(rowIdx, col.key)) return '';
      return storedText(col, row, rowIdx);
    },
    [rows, isMissing, cellApplicable, pastedAt, refusedAt],
  );

  // Fill and cut-and-drop, planned in gridCellCopy.
  const copyDeps = useMemo<CopyDeps<Row>>(() => ({ judge, rows, colAt, columnByKey }), [judge, rows, colAt, columnByKey]);

  // A typed value the column refused: the words stay beside the editor until the
  // draft changes; the flash marks each new attempt.
  const [refusal, setRefusal] = useState<{ draft: string; reason: string; hint: string | null } | null>(null);
  const flashInvalid = useCallback((cell: CellCoord) => {
    setInvalidCell(cell);
    if (invalidTimer.current) window.clearTimeout(invalidTimer.current);
    invalidTimer.current = window.setTimeout(() => setInvalidCell(null), 900);
  }, []);
  useEffect(() => () => { if (invalidTimer.current) window.clearTimeout(invalidTimer.current); }, []);

  // --- Focus movement -------------------------------------------------------
  // Horizontal counterpart of the virtualizer's scrollToIndex: keep the column
  // visible past the sticky row-number gutter (a cell hidden behind it counts
  // as off-screen). Cells start `gutterWidth` into the scroll content, and the
  // gutter covers the first `gutterWidth` px of the viewport.
  const scrollColIntoView = useCallback(
    (colIdx: number) => {
      const el = scrollRef.current;
      if (!el) return;
      const left = offsets[colIdx];
      const right = offsets[colIdx + 1];
      if (left === undefined || right === undefined) return;
      el.scrollLeft = revealOffset(el.scrollLeft, el.clientWidth - gutterWidth, left, right);
    },
    [offsets, gutterWidth],
  );

  /** The least scroll that shows a row whole, below the sticky header. Read off
   *  the scroller: the virtualizer learns of a scroll only with its event, and a
   *  host may have moved the rows in this very update. */
  const showRow = useCallback(
    (row: number) => {
      const el = scrollRef.current;
      if (!el || el.clientHeight === 0) return virtualizer.scrollToIndex(row, { align: 'auto' });
      const top = row * ROW_HEIGHT;
      if (top < el.scrollTop) el.scrollTop = top;
      else el.scrollTop = Math.max(el.scrollTop, HEADER_HEIGHT + top + ROW_HEIGHT - el.clientHeight);
    },
    [virtualizer],
  );

  // A grid that gets shorter (a bar opens over it) keeps the active row in sight.
  const drawnHeight = useRef(height);
  useLayoutEffect(() => {
    const was = drawnHeight.current;
    drawnHeight.current = height;
    const bottom = HEADER_HEIGHT + (selection.active.row + 1) * ROW_HEIGHT - (scrollRef.current?.scrollTop ?? 0);
    if (height < was && bottom <= was) showRow(selection.active.row);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new height can hide it
  }, [height]);

  const moveFocusTo = useCallback(
    (row: number, colIdx: number, extend: boolean) => {
      const ci = clamp(colIdx, 0, Math.max(0, colCount - 1));
      const key = colKeys[ci];
      if (key === undefined) return;
      const r = clamp(row, 0, Math.max(0, rowCount - 1));
      const cell = { row: r, colKey: key };
      if (!extend) rowSelectIntent.current = false;
      tabRun.current = null; // Tab, which continues one, sets it again
      setSelection((prev) => ({
        anchor: extend ? prev.anchor : cell,
        focus: cell,
        // During an extension the active cell stays put (GS); a plain move
        // collapses the selection onto the new cell.
        active: extend ? prev.active : cell,
      }));
      showRow(r);
      scrollColIntoView(ci);
      // The active cell only changes on a plain (collapsing) move.
      if (!extend) onActiveCellChange?.(r, key);
    },
    [colKeys, colCount, rowCount, showRow, scrollColIntoView, onActiveCellChange],
  );

  // Ctrl+Arrow (see dataEdge).
  const dataEdgeTarget = useCallback(
    (startRow: number, startColIdx: number, dRow: number, dCol: number) => {
      const vertical = dRow !== 0;
      const state = (i: number): -1 | 0 | 1 => {
        const r = vertical ? i : startRow;
        const col = colAt(vertical ? startColIdx : i);
        const data = rows[r];
        if (!col || data === undefined) return 0;
        if (!cellApplicable(r, col)) return -1;
        const v = col.getValue(data, r);
        return v == null || v === '' ? 0 : 1;
      };
      return vertical
        ? { row: dataEdge(startRow, dRow, rowCount, state), colIdx: startColIdx }
        : { row: startRow, colIdx: dataEdge(startColIdx, dCol, colCount, state) };
    },
    [rowCount, colCount, colAt, rows, cellApplicable],
  );

  // An edit never starts out of sight: the active cell stays behind when the
  // user scrolls away, and the next key would write into it unseen.
  const revealCell = useCallback(
    (rowIdx: number, colIdx: number) => {
      virtualizer.scrollToIndex(rowIdx, { align: 'auto' });
      scrollColIntoView(colIdx);
    },
    [virtualizer, scrollColIntoView],
  );
  const activateCell = useCallback(
    (rowIdx: number, colIdx: number, dir: 1 | -1): boolean => {
      const col = colAt(colIdx);
      const done = activateCellIn(col, rows[rowIdx], rowIdx, dir, col && !pasteOpen ? cellEditable(rowIdx, col) : false);
      if (done) revealCell(rowIdx, colIdx);
      return done;
    },
    [colAt, rows, cellEditable, pasteOpen, revealCell],
  );
  const openCellEditor = useCallback(
    (rowIdx: number, colIdx: number, seed: string): boolean => {
      const col = colAt(colIdx);
      if (pasteOpen || !col?.openEditor || !cellEditable(rowIdx, col)) return false;
      revealCell(rowIdx, colIdx);
      const open = () => openEditorIn(col, rows[rowIdx], rowIdx, seed, true);
      whenDrawn(scrollRef.current, `[data-testid="${testIdPrefix}-cell-${rowIdx}-${col.key}"]`, open);
      return true;
    },
    [colAt, rows, cellEditable, pasteOpen, revealCell, testIdPrefix],
  );

  // --- Editing --------------------------------------------------------------
  const beginEdit = useCallback(
    (rowIdx: number, colIdx: number, seed: string | null) => {
      const col = colAt(colIdx);
      if (col && cellEditable(rowIdx, col)) revealCell(rowIdx, colIdx);
      // A popover-edited cell opens the host's editor from every way in.
      if (openCellEditor(rowIdx, colIdx, seed ?? '')) return;
      // Over a held paste only its own cells open, on the pasted text, and every
      // one as text: the column's own control would write to the host's row.
      const pasted = col && pastedAt(rowIdx, col.key);
      if (pasteOpen && (!pasted || pasted.state === 'locked')) return pasted ? undefined : nudgePaste();
      // `noInlineEdit` blocks every way in (double-click, F2, type-to-edit)
      // without touching cellEditable, so paste/fill/clear still write it.
      if (!pasted) {
        if (col && !cellEditable(rowIdx, col)) onLockedEdit?.();
        if (!col || col.noInlineEdit || col.openEditor || !cellEditable(rowIdx, col)) return;
      }
      const row = rows[rowIdx];
      // Seed with the FULL-PRECISION value (not the rounded display string), so
      // open+commit can never silently rewrite stored data at display precision.
      const initial =
        pasted?.seed ?? refusedAt?.(rowIdx, col.key)?.text ??
        (row === undefined || isMissing(rowIdx, col.key) ? '' : formatEditValue(col.getValue(row, rowIdx), locale));
      const cell = { row: rowIdx, colKey: col.key };
      // The edited cell becomes the sole active selection, so the editor and the
      // selection overlay always coincide (e.g. on double-click).
      setSelection({ anchor: cell, focus: cell, active: cell });
      setCopiedRect(null);
      setCutRect(null);
      suppressBlurCommitRef.current = false; // a stale flag must not eat this session's blur-commit
      setRefusal(null);
      setEditing({ row: rowIdx, colKey: col.key, draft: seed ?? initial, initial, typed: seed !== null });
    },
    [colAt, cellEditable, rows, locale, isMissing, openCellEditor, onLockedEdit, pastedAt, pasteOpen, nudgePaste, refusedAt, revealCell],
  );

  const applyEdits = useCallback(
    (edits: CellEdit[]) => {
      if (edits.length === 0) return undefined;
      // A committed value clears the cell's "missing" mark.
      setMissingCells((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const e of edits) {
          const k = missKey(e.row, e.colKey);
          if (k !== null) next.delete(k);
        }
        return next.size === prev.size ? prev : next;
      });
      // ONE edit is a batch of one, not a different kind of edit. Routing a lone
      // edit to `onEdit` sent it down a path hosts wrote for interactive typing:
      // the shot editor's can only materialize the row that IS the trailing
      // blank, so a grown paste whose single value landed one row past it
      // resolved to nothing and was dropped - while the paste report still
      // counted it as written.
      if (onBatchEdit) return onBatchEdit(edits);
      for (const e of edits) onEdit(e.row, e.colKey, e.value);
      return undefined;
    },
    [onEdit, onBatchEdit, missKey],
  );

  const tabRun = useRef<TabRun | null>(null);
  // An Enter at the last row waits here for a host that appends the next row
  // only once the finished one is stored.
  const enterOnGrow = useRef<{ from: CellCoord; to: CellCoord } | null>(null);
  /** Enter: down (or up) to the next row that takes the column, and from the
   *  end of a Tab run back to the column the run began in. */
  const enterFrom = useCallback(
    (row: number, colIdx: number, back: boolean, edited: boolean) => {
      const key = colKeys[colIdx];
      const from = rows[row];
      if (key === undefined || from === undefined) return;
      const startKey = back ? null : tabRunStart(tabRun.current, row, key);
      const startIdx = startKey === null ? -1 : colIndexOf(startKey);
      const col = startIdx >= 0 ? startIdx : colIdx;
      const t = enterTarget(
        { row, colIdx: col }, back ? -1 : 1, rowCount,
        (r, c) => { const column = colAt(c); return !!column && cellApplicable(r, column); },
        (r) => { const to = rows[r]; return to !== undefined && (entry?.continues?.(from, to) ?? true); },
      );
      if (entry?.onEnter?.({ rowIndex: row, colKey: key, edited, back, end: t === null })) return;
      if (t) return moveFocusTo(t.row, t.colIdx, false);
      enterOnGrow.current = !back && row === rowCount - 1 && (edited || startIdx >= 0)
        ? { from: { row, colKey: key }, to: { row: row + 1, colKey: colKeys[col] ?? key } }
        : null;
    },
    [colKeys, rows, colIndexOf, rowCount, colAt, cellApplicable, entry, moveFocusTo],
  );

  // Commit the editor's draft. Side effects run OUTSIDE setEditing (a state
  // updater must be pure - StrictMode double-invokes it in dev). `refocus`
  // returns keyboard focus to the grid so the type→Enter→Arrow loop keeps
  // working; the blur path passes false so a deliberate click-away isn't trapped.
  // Returns false when the draft was rejected and the editor is STILL OPEN on
  // it, so a caller that would move on (Tab) stays with the cell being fixed.
  const commitEdit = useCallback(
    (advance: 'down' | 'up' | null, refocus = true): boolean => {
      const cur = editing;
      if (!cur) return true;
      const colIdx = colIndexOf(cur.colKey);
      const col = colAt(colIdx);
      // An untouched draft just closes the editor - no edit, no undo entry.
      const dirty = cur.draft !== cur.initial;
      if (pasteOpen) {
        // The draft goes into the held paste, whatever it says. A key that means
        // "done" stays on a cell that is still wrong; the last fix moves on.
        const was = pastedAt(cur.row, cur.colKey);
        const left = dirty ? paste.take(cur, cur.draft) : null;
        if (refocus && (left || (!dirty && was?.state === 'invalid'))) {
          setEditing({ ...cur, initial: cur.draft });
          flashInvalid({ row: cur.row, colKey: cur.colKey });
          return false;
        }
        setEditing(null);
        if (advance && was?.state === 'invalid') paste.goOn(cur, advance === 'down' ? 1 : -1);
        else if (advance) moveFocusTo(cur.row + (advance === 'down' ? 1 : -1), colIdx, false);
        if (refocus) {
          suppressBlurCommitRef.current = true;
          scrollRef.current?.focus({ preventScroll: true });
        }
        return true;
      }
      const verdict = dirty && col ? judgeCell(judge, col, cur.row, { text: cur.draft, typed: true }) : null;
      // Refused: a value `validate` turned down, OR text the column could not
      // read at all ("15.2m", "1o5"). Both are input to fix, not a request to
      // empty the cell. The editor stays open with the reason beside it, also
      // when the pointer or the focus goes elsewhere: dropping the draft there
      // brought the old reading back without a word (#917). A form keeps the
      // text in the cell instead.
      if (verdict?.state === 'invalid' && !verdict.blank) {
        if (!refocus && refusedText) {
          setEditing(null);
          applyEdits([{ row: cur.row, colKey: cur.colKey, value: undefined, refused: cur.draft }]);
          return true;
        }
        setRefusal({ draft: cur.draft, reason: verdict.reason, hint: verdict.hint });
        flashInvalid({ row: cur.row, colKey: cur.colKey });
        return false;
      }
      const value = dirty && col ? parseForColumn(col, cur.draft, cur.row) : undefined;
      setEditing(null);
      if (col && dirty && value === undefined) {
        // The draft was EMPTIED (anything non-empty was refused above):
        // keep the model value, show the cell as missing until a valid value is
        // committed (same rule as Delete). A provisional host (draft row) is
        // told so it can drop the field rather than keep a stale value.
        markMissing([{ row: cur.row, colKey: cur.colKey }]);
        onClearMissing?.(cur.row, cur.colKey);
      }
      let held = false;
      // A refused value the cell already held (an old zero length) is no edit.
      if (col && value !== undefined && !(verdict?.state === 'same' && col.validate?.(value, rows[cur.row]!))) {
        const k = missKey(cur.row, cur.colKey);
        if (k !== null && missingCells.has(k)) {
          setMissingCells((prev) => {
            const next = new Set(prev);
            next.delete(k);
            return next;
          });
        }
        // A held edit keeps the cursor on its cell while the host asks.
        held = onEdit(cur.row, cur.colKey, value) === EDIT_HELD;
      }
      if (advance && !held) enterFrom(cur.row, colIdx, advance === 'up', cur.typed);
      if (refocus) {
        // This refocus blurs the still-mounted textarea synchronously; without
        // the flag its onBlur would re-enter commitEdit via a stale closure and
        // fire onEdit a second time.
        suppressBlurCommitRef.current = true;
        scrollRef.current?.focus({ preventScroll: true });
      }
      return !held; // Tab also waits for the owner prompt.
    },
    [recordPolicy, enterFrom, editing, colIndexOf, colAt, parseForColumn, judge, rows, flashInvalid, onEdit, onClearMissing, rowCount, colCount, moveFocusTo, missKey, markMissing, missingCells, pasteOpen, pastedAt, paste, refusedText, applyEdits],
  );

  // Refocusing the scroller (from commitEdit or cancelEdit) blurs the still-
  // mounted textarea synchronously, and its onBlur would otherwise commit the
  // draft - a double commit after Enter/Tab, or a commit of the dirty draft
  // Escape just discarded. The flag tells that one blur to skip the commit. It
  // is cleared by the blur handler itself (one-shot) and defensively on the
  // next beginEdit, in case an editor unmounts without ever blurring.
  const suppressBlurCommitRef = useRef(false);
  const cancelEdit = useCallback(() => {
    suppressBlurCommitRef.current = true;
    setEditing(null);
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  // Focus + caret-to-end when the editor OPENS (keyed on the cell, not the
  // editing object - draft keystrokes must not snap the caret back to the end).
  const editingCellId = editing ? `${editing.row}:${editing.colKey}` : null;
  const editorFollowed = useRef(false); // same editor, its row moved: leave the caret
  useEffect(() => {
    if (editorFollowed.current) {
      editorFollowed.current = false;
      return;
    }
    if (editingCellId && editorRef.current) {
      const el = editorRef.current;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editingCellId]);

  // Reconcile the selection when the controlled rows/columns change (host hides a
  // column, deletes/filters rows, etc.): clamp rows into range, re-map a dropped
  // column key to a surviving column, and drop stale copy/cut state (its row
  // indices no longer mean what they did). Keyed on a structural signature so it
  // only runs on real structural changes (not on every render when the host
  // passes a fresh columns array, and not on per-cell edits which keep row count
  // + keys stable). Identity-preserving when already valid.
  const structuralKey = `${rowCount}:${colCount}:${colKeys.join('')}`;
  useEffect(() => {
    setSelection((prev) => reconcileSelection(prev, rowCount, colKeys));
    setCopiedRect(null);
    setCutRect(null);
    copyStash.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- structuralKey gates re-runs
  }, [structuralKey]);

  /** Delete rows and drop the row-range selection - see collapseAfterRowDelete. */
  const deleteRowsCollapsing = useCallback(
    (fromRow: number, toRow: number) => {
      if (!onDeleteRows) return;
      if (onDeleteRows(fromRow, toRow) === false) return;
      rowSelectIntent.current = false;
      setSelection((prev) => collapseAfterRowDelete(prev, fromRow));
    },
    [onDeleteRows]
  );

  // --- Clipboard ------------------------------------------------------------
  const buildRangeMatrix = useCallback((): string[][] => {
    const out: string[][] = [];
    for (let r = rect.r0; r <= rect.r1; r++) {
      const line: string[] = [];
      for (let c = rect.c0; c <= rect.c1; c++) {
        const col = colAt(c);
        line.push(col ? displayAt(r, col) : '');
      }
      out.push(line);
    }
    return out;
  }, [rect, colAt, displayAt]);

  const doCopy = useCallback(async (): Promise<boolean> => {
    const text = serializeRangeToTSV(buildRangeMatrix());
    // Stash the RAW values alongside the display-formatted clipboard text, so a
    // paste back into the grid keeps full numeric precision. The stash and the
    // marquee are set unconditionally (and synchronously, before the clipboard
    // write), so in-grid copy/cut/paste keep working in webviews where async
    // clipboard access is denied - the OS write is best-effort on top.
    const values: unknown[][] = [];
    // What a held paste or a form's refused text shows is not in the rows: a
    // copy of it is its text alone.
    let drawn = pasteOpen;
    for (let r = rect.r0; r <= rect.r1; r++) {
      const data = rows[r];
      const line: unknown[] = [];
      for (let c = rect.c0; c <= rect.c1; c++) {
        const col = colAt(c);
        drawn ||= !!col && refusedAt?.(r, col.key) !== undefined;
        if (col && data !== undefined && !cellApplicable(r, col)) line.push(NOT_APPLICABLE);
        else line.push(col && data !== undefined ? col.getValue(data, r) : undefined);
      }
      values.push(line);
    }
    copyStash.current = drawn ? null : { text, values, colKeys: colKeys.slice(rect.c0, rect.c1 + 1) };
    clipboardOwned.current = !drawn; // we now own the OS clipboard (until a blur)
    setCopiedRect(rect); // marching-ants until paste / Esc / edit
    setCutRect(null);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false; // OS clipboard unavailable - informational only
    }
  }, [buildRangeMatrix, rect, rows, colAt, colKeys, cellApplicable, pasteOpen, refusedAt]);

  // Cut = copy + remember the source; the source clears when the content is
  // PASTED (Excel semantics) so Esc cancels a cut. Nothing is cleared until the
  // paste lands, so it's safe to proceed even when the OS-clipboard write
  // fails - the move then runs entirely on the internal stash.
  const doCut = useCallback(async () => {
    if (pasteOpen) return nudgePaste();
    const copied = doCopy(); // stash + marquee are set synchronously
    setCutRect(rect);
    await copied;
  }, [doCopy, rect, pasteOpen, nudgePaste]);

  /** A finished move empties what it moved from; a required cell is marked
   *  missing (Delete semantics) and reported to a provisional host. */
  const clearMissing = useCallback(
    (cells: readonly { row: number; colKey: string }[]) => {
      if (cells.length === 0) return;
      markMissing(cells.flatMap((c) => missKey(c.row, c.colKey) ?? []));
      if (onClearMissing) for (const c of cells) onClearMissing(c.row, c.colKey);
    },
    [markMissing, missKey, onClearMissing],
  );
  /** Write a paste or a move. A required cell it came from empties once the
   *  host has written it, and not when the host refuses. */
  const writeMove = useCallback(
    (edits: CellEdit[], missing: readonly { row: number; colKey: string }[]) => {
      const done = applyEdits(edits);
      if (done instanceof Promise) done.then((ok) => { if (ok !== false) clearMissing(missing); }, () => undefined);
      else clearMissing(missing);
      return done;
    },
    [applyEdits, clearMissing],
  );

  const pasteText = useCallback(
    (text: string, fromStash = false) => {
      if (!text) return;
      if (pastePreview?.blocked) return pastePreview.onBlocked?.();
      const clip = parseTSV(text);
      // Treat the paste as INTERNAL (use stashed RAW values for full fidelity,
      // and complete a pending cut) only when the source is our own stash:
      // either the caller read it directly (`fromStash`, the WebKitGTK fallback),
      // or the OS clipboard text still matches AND we still own it (no blur since
      // the copy). Text equality alone is not enough - an external app could have
      // copied identical text. External data re-parses through each column.
      const stash = copyStash.current;
      const internal =
        stash !== null && stash.text === text && (fromStash || clipboardOwned.current)
          ? stash
          : null;
      // External lines flow past rows none of the target columns applies to, and
      // past rows that cannot hold what the line says (placePaste); the stash
      // already carries those gaps and maps 1:1.
      const applies = (r: number, c: number): boolean => {
        const col = colAt(c);
        return !!col && cellApplicable(r, col);
      };
      const rowTakes = (r: number, c0: number, c1: number): boolean => {
        if (unsavedAt(r) !== unsavedAt(rect.r0)) return false;
        for (let c = c0; c <= c1; c++) if (applies(r, c)) return true;
        return false;
      };
      const lineFits = (r: number, line: readonly string[]): boolean =>
        line.every((raw, j) => raw.trim() === '' || rect.c0 + j >= colCount || applies(r, rect.c0 + j));
      const { targets, clipped, clippedRows } = internal
        ? placePaste(clip, rect, rowCount, colCount, !!pasteGrowsRows)
        : placePaste(clip, rect, rowCount, colCount, !!pasteGrowsRows, rowTakes, lineFits);
      if (pasteOpen) return paste.pasteOver(targets);
      const start = rows[rect.r0];
      if (recordPolicy && start !== undefined) {
        const group = recordPolicy.group(start);
        const outside = new Set<number>();
        for (const { row } of targets) {
          if (recordPolicy.group(rows[row]!) !== group) outside.add(row);
        }
        const overflow = outside.size + clippedRows;
        if (overflow || clipped) return recordPolicy.overflow(start, overflow);
      }
      const plan = planPaste<Row>({
        targets, colAt, judge, rect, stash: internal, cutRect: internal ? cutRect : null,
        clip: { h: clip.length, w: clip.reduce((m, r) => Math.max(m, r.length), 0) },
      });
      const invalid = plan.filter((c) => c.verdict.state === 'invalid');
      const locked = plan.filter((c) => c.verdict.state === 'locked').length;
      setCopiedRect(null);
      setCutRect(null);
      if (internal && cutRect) copyStash.current = null; // a cut pastes once
      if (pastePreview && invalid.length + locked > 0) {
        const el = scrollRef.current;
        return paste.start(plan, { selection, top: el?.scrollTop ?? 0, left: el?.scrollLeft ?? 0 });
      }
      // A form takes the block whole: text a column refuses stays in its cell,
      // but a locked cell has nowhere to keep one.
      if (refusedText && locked > 0) return onPasteReport?.({ written: 0, clipped, invalid: 0, locked });
      const written = editsOf(plan);
      // An empty cell over a required reading leaves it missing, as Delete does.
      const refused = refusedText
        ? invalid.map((c): CellEdit => ({ row: c.row, colKey: c.colKey, value: undefined, ...(c.input.text.trim() === '' ? {} : { refused: c.input.text }) }))
        : [];
      // The value a cell has, pasted over text it refused before, takes the
      // text's place; nothing else about the cell changes.
      const settled = plan.flatMap((c): CellEdit[] => {
        const col = c.verdict.state === 'same' && refusedAt?.(c.row, c.colKey) ? columnByKey.get(c.colKey) : undefined;
        const stored = col?.getValue(rows[c.row]!, c.row);
        return col ? [{ row: c.row, colKey: c.colKey, value: isBlankValue(stored) ? undefined : stored }] : [];
      });
      const landed = plan.filter((c) => c.verdict.state === 'ok' || c.verdict.state === 'same');
      const moved = cutSourceEdits(landed, { ...judge, columnByKey });
      writeMove([...written, ...settled, ...refused, ...moved.edits], moved.missing);
      // Surface what the paste couldn't fully apply, so the host can show a
      // notice rather than silently dropping.
      const lost = refusedText ? 0 : invalid.length;
      if (clipped > 0 || lost > 0 || locked > 0) {
        onPasteReport?.({ written: landed.length, clipped, invalid: lost, locked });
      }
    },
    [recordPolicy, rows, rect, rowCount, colCount, colAt, cellApplicable, judge, columnByKey, cutRect, refusedAt, writeMove, onPasteReport, pasteGrowsRows, pastePreview, pasteOpen, paste, refusedText, selection, unsavedAt],
  );

  // Context-menu paste: a synthetic (untrusted) `paste` event can't carry
  // clipboard data, so this path tries the async clipboard API, and where
  // reads are denied (e.g. WebKitGTK) falls back to the internal copy stash so
  // in-grid copy/paste still works. When the clipboard IS readable, its text
  // wins - pasteText only uses the stash values when the texts match.
  const doPaste = useCallback(async () => {
    try {
      pasteText(await navigator.clipboard.readText());
    } catch {
      // Clipboard read denied (WebKitGTK): fall back to our own stash, which is
      // internal by construction.
      pasteText(copyStash.current?.text ?? '', true);
    }
  }, [pasteText]);

  const editingRef = useRef<EditState | null>(editing);
  editingRef.current = editing;
  const { schedulePasteFallback, takesPasteEvent } = usePasteFallback({
    pasteText, editingRef, stashText: () => copyStash.current?.text ?? '',
  });

  const commitFill = useCallback(
    (preview: Rect) => {
      applyEdits(planFillDrag(copyDeps, rect, preview));
      const a = colKeys[preview.c0];
      const f = colKeys[preview.c1];
      if (a !== undefined && f !== undefined) {
        setSelection({
          anchor: { row: preview.r0, colKey: a },
          focus: { row: preview.r1, colKey: f },
          active: { row: preview.r0, colKey: a },
        });
      }
    },
    [rect, copyDeps, applyEdits, colKeys],
  );
  const doFill = useCallback((down: boolean) => applyEdits(fillEdits(fillTargets(rect, down))), [rect, fillEdits, applyEdits]);

  const doFill = useCallback(
    (down: boolean) => {
      if (pasteOpen) return nudgePaste();
      applyEdits(planFillKeys(copyDeps, rect, down));
    },
    [rect, copyDeps, applyEdits, pasteOpen, nudgePaste],
  );

  const clearOptions = useMemo(
    () => ({
      rect, colAt, cellEditable, parseForColumn, missKey, missingCells,
      valueAt: (r: number, col: GridColumn<Row>) => {
        const data = rows[r];
        return refusedAt?.(r, col.key)?.text ?? (data === undefined ? undefined : col.getValue(data, r));
      },
    }),
    [rect, colAt, cellEditable, parseForColumn, missKey, missingCells, rows, refusedAt],
  );
  const doClear = useCallback(() => {
    if (pasteOpen) return paste.clear(rect);
    const { edits, missing, restored, cleared } = planClear(clearOptions);
    if (!recordPolicy && (missing.length || restored.length)) {
      setMissingCells((prev) => {
        const next = new Set(prev);
        for (const k of missing) next.add(k);
        for (const k of restored) next.delete(k);
        return next;
      });
    }
    if (onClearMissing) for (const c of cleared) onClearMissing(c.row, c.colKey);
    applyEdits(edits);
    // Last, so what was cleared does not read as having put it right.
    if (recordPolicy) markMissing(cleared);
  }, [recordPolicy, clearOptions, applyEdits, onClearMissing, markMissing, pasteOpen, paste]);

  // --- Delete ---------------------------------------------------------------
  // The row entries stop at the last REAL row: a selection dragged over the
  // host's trailing blank must not promise a row nobody can insert or delete.
  // A selection that is only the blank keeps a count of one, so "Insert shot
  // above" there still means "append one" rather than nothing at all.
  const lastDataRow = Math.min(rect.r1, Math.max(rect.r0, rowCount - 1 - trailingPlaceholderRows));
  // An edit can take rows from under a selection, or an open menu, one render
  // before the selection follows: there is nothing to delete then.
  const deletesRows = !!onDeleteRows && rect.r0 < rowCount;
  const planDelete = useCallback(() => {
    const rowDelete: RowDelete | null = deletesRows ? (describeRowDelete?.(rect.r0, lastDataRow) ?? {}) : null;
    let bandsOnly = deletesRows;
    for (let r = rect.r0; bandsOnly && r <= rect.r1; r++) bandsOnly = isGroupAt(r);
    return { rowDelete, action: deleteActionFor({ rect, colCount, rowsPicked: rowSelectIntent.current, bandsOnly, rowDelete }) };
  }, [rect, lastDataRow, colCount, isGroupAt, deletesRows, describeRowDelete]);
  const pressDelete = useCallback(() => {
    const { rowDelete, action } = planDelete();
    if (action === 'rows') {
      const refusal = rowDelete?.refusal;
      if (refusal === undefined) deleteRowsCollapsing(rect.r0, lastDataRow);
      else onRowDeleteRefused?.(refusal);
      return;
    }
    // Still clears the writable cells of a range whose active cell is locked.
    const activeCol = colAt(colIndexOf(selection.active.colKey));
    if (!(activeCol && cellEditable(selection.active.row, activeCol))) onLockedEdit?.();
    doClear();
  }, [
    planDelete, rect, lastDataRow, deleteRowsCollapsing, onRowDeleteRefused,
    colAt, colIndexOf, selection.active, cellEditable, onLockedEdit, doClear,
  ]);

  // --- Keyboard -------------------------------------------------------------
  // Tab order: writable columns, minus the cells that don't apply to their row.
  const tabFrom = useCallback(
    (row: number, colIdx: number, dir: 1 | -1) => {
      const applies = (r: number, c: number) => {
        const col = colAt(c);
        return !!col && cellApplicable(r, col);
      };
      const t = unsavedAt(row)
        ? tabWithinRow({ row, colIdx }, dir, writableColIdxs, applies)
        : tabTargetWhere(row, colIdx, dir, writableColIdxs, rowCount, applies);
      if (!t) return;
      const run = nextTabRun(tabRun.current, row, colKeys[colIdx] ?? '', t.row, colKeys[t.colIdx] ?? '', dir < 0);
      moveFocusTo(t.row, t.colIdx, false);
      tabRun.current = run;
    },
    [writableColIdxs, rowCount, colAt, colKeys, cellApplicable, unsavedAt, moveFocusTo],
  );
  /** The Menu key and Shift+F10: the menu a right click on the active cell opens. */
  const openMenuAtActive = useCallback(() => {
    const el = scrollRef.current;
    const at = el?.querySelector('[data-active-cell="true"], [data-active="true"] .sg-group-band') ?? el;
    const box = at?.getBoundingClientRect();
    if (box) setCtxMenu({ x: Math.max(box.left, 0) + 8, y: box.bottom - 4, byKey: true });
  }, []);
  const onKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (editing) {
        // Editing mode: most keys belong to the editor; handle commit/cancel.
        if (e.key === 'Enter') {
          e.preventDefault();
          if (e.altKey || e.ctrlKey || e.metaKey) {
            // Alt+Enter (and Ctrl+Enter, old-table muscle memory) inserts a
            // newline at the caret instead of committing.
            const el = editorRef.current;
            const start = el?.selectionStart ?? editing.draft.length;
            const end = el?.selectionEnd ?? start;
            setEditing({
              ...editing,
              draft: `${editing.draft.slice(0, start)}\n${editing.draft.slice(end)}`,
            });
            // Restore the caret after the controlled value re-renders.
            requestAnimationFrame(() => editorRef.current?.setSelectionRange(start + 1, start + 1));
          } else {
            commitEdit(e.shiftKey ? 'up' : 'down');
          }
        } else if (e.key === 'Tab') {
          e.preventDefault();
          // A rejected draft keeps the editor open ON THIS CELL, so the focus
          // must stay with it - otherwise the selection walks off to the next
          // column while the user is still fixing this one.
          if (commitEdit(null)) tabFrom(editing.row, colIndexOf(editing.colKey), e.shiftKey ? -1 : 1);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          cancelEdit();
        } else {
          const where = insertKey(e);
          if (!where || !entry?.onInsert) return;
          e.preventDefault();
          if (commitEdit(null)) entry.onInsert(editing.row, where);
        }
        return;
      }

      // Most operations originate at the ACTIVE cell; only shift-extension moves
      // the FOCUS (the opposite corner).
      const row = selection.active.row;
      const colIdx = colIndexOf(selection.active.colKey);
      const fRow = selection.focus.row;
      const fColIdx = focusColIdx;
      const ctrl = e.ctrlKey || e.metaKey;
      const where = insertKey(e);
      if (where && entry?.onInsert) {
        e.preventDefault();
        entry.onInsert(row, where);
        return;
      }
      if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
        e.preventDefault();
        openMenuAtActive();
        return;
      }

      // Ctrl+Space → select the active cell's column; Shift+Space → its row.
      if (e.key === ' ' && ctrl) {
        e.preventDefault();
        rowSelectIntent.current = false;
        const key = colKeys[colIdx];
        if (key !== undefined && rowCount > 0) {
          setSelection((prev) => ({
            anchor: { row: 0, colKey: key },
            focus: { row: rowCount - 1, colKey: key },
            active: prev.active,
          }));
        }
        return;
      }
      if (e.key === ' ' && e.shiftKey) {
        e.preventDefault();
        rowSelectIntent.current = true;
        const firstKey = colKeys[0];
        const lastKey = colKeys[colCount - 1];
        if (firstKey !== undefined && lastKey !== undefined) {
          setSelection((prev) => ({
            anchor: { row: prev.active.row, colKey: firstKey },
            focus: { row: prev.active.row, colKey: lastKey },
            active: prev.active,
          }));
        }
        return;
      }

      // Clipboard / fill / select-all. Ctrl+V deliberately does NOT
      // preventDefault: the native `paste` event on the container stays the
      // primary paste path (the only one where clipboard reads are denied);
      // the keydown merely arms a fallback for webviews that never dispatch
      // `paste` to non-editable elements.
      if (ctrl && (e.key === 'c' || e.key === 'C')) { e.preventDefault(); void doCopy(); return; }
      if (ctrl && (e.key === 'x' || e.key === 'X')) { e.preventDefault(); void doCut(); return; }
      // Paste is grid-owned like copy/cut, but it must NOT preventDefault (the
      // native `paste` event is the primary path). Stop propagation so a global
      // shortcut rebound to Ctrl/Cmd+V doesn't also fire - the browser still
      // dispatches the separate paste event.
      if (ctrl && (e.key === 'v' || e.key === 'V')) { e.stopPropagation(); schedulePasteFallback(); return; }
      if (ctrl && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); doFill(true); return; }
      if (ctrl && (e.key === 'r' || e.key === 'R')) { e.preventDefault(); doFill(false); return; }
      if (ctrl && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        // The grid owns Ctrl/Cmd+A - without this the host's global select-all
        // (e.g. select-all-stations) fires on the same press (mirrors Delete).
        e.stopPropagation();
        // Two-stage (Google Sheets): first Ctrl+A selects the contiguous data
        // region around the active cell, the second expands to the whole grid.
        rowSelectIntent.current = false;
        const ai = colIndexOf(selection.active.colKey);
        const region = dataRegion(selection.active.row, ai, dataEdgeTarget);
        const all = { r0: 0, r1: rowCount - 1, c0: 0, c1: colCount - 1 };
        const isAll = rect.r0 === 0 && rect.r1 === rowCount - 1 && rect.c0 === 0 && rect.c1 === colCount - 1;
        const isRegion = rect.r0 === region.r0 && rect.r1 === region.r1 && rect.c0 === region.c0 && rect.c1 === region.c1;
        const target = isAll || isRegion ? all : region;
        const ak = colKeys[target.c0];
        const fk = colKeys[target.c1];
        if (ak !== undefined && fk !== undefined) {
          setSelection((prev) => ({
            anchor: { row: target.r0, colKey: ak },
            focus: { row: target.r1, colKey: fk },
            active: prev.active,
          }));
        }
        return;
      }

      // Shift-extension moves the focus corner; a plain move starts at active.
      const oR = e.shiftKey ? fRow : row;
      const oC = e.shiftKey ? fColIdx : colIdx;
      // Move the active cell WITHIN a multi-cell selection (Tab/Enter cycling).
      const cycle = (horizontal: boolean) => {
        const step = (r: number, c: number) => cycleActiveInRect(rect, r, c, horizontal, e.shiftKey);
        // Skip N/A cells; bounded, and an all-N/A block just takes one step.
        const first = step(row, colIdx);
        const limit = Math.min((rect.r1 - rect.r0 + 1) * (rect.c1 - rect.c0 + 1), 10_000);
        let n = first;
        let found = false;
        for (let i = 0; i < limit && !found; i++) {
          const col = colAt(n.colIdx);
          if (col && cellApplicable(n.row, col)) found = true;
          else n = step(n.row, n.colIdx);
        }
        if (!found) n = first;
        const key = colKeys[n.colIdx];
        if (key === undefined) return;
        setSelection((prev) => ({ ...prev, active: { row: n.row, colKey: key } }));
        showRow(n.row);
        scrollColIntoView(n.colIdx);
        onActiveCellChange?.(n.row, key);
      };
      // Type-to-edit: a printable character starts an edit seeded with it - or,
      // on a click-only cell, commits straight through the parser. Named (rather
      // than living in `default:`) because Space reaches it too, whenever the
      // cell had no button for Space to press.
      const typeToEdit = () => {
        if (ctrl || e.altKey || !PRINTABLE.test(e.key) || e.nativeEvent.isComposing) return;
        const col = colAt(colIdx);
        if (pasteOpen) {
          e.preventDefault();
          e.stopPropagation();
          return beginEdit(row, colIdx, e.key);
        }
        if (!col || !cellEditable(row, col)) return void (col && onLockedEdit?.());
        revealCell(row, colIdx);
        // Consumed by the grid, so it must not ALSO fire a host shortcut bound
        // to that character (a reserved `?` overlay), as Delete / Ctrl+A do.
        if (col.openEditor) {
          e.preventDefault();
          e.stopPropagation();
          openCellEditor(row, colIdx, e.key === ' ' ? '' : e.key);
          return;
        }
        const typed = directTypedValue(col, rows[row], e.key);
        if (col.noInlineEdit === true) {
          if (typed === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          onEdit(row, col.key, typed);
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        beginEdit(row, colIdx, e.key);
      };

      switch (e.key) {
        case 'ArrowDown': e.preventDefault(); { const t = ctrl ? dataEdgeTarget(oR, oC, 1, 0) : arrowTarget(oR, oC, 1, 0, rowCount, colCount); moveFocusTo(t.row, t.colIdx, e.shiftKey); } return;
        case 'ArrowUp': e.preventDefault(); { const t = ctrl ? dataEdgeTarget(oR, oC, -1, 0) : arrowTarget(oR, oC, -1, 0, rowCount, colCount); moveFocusTo(t.row, t.colIdx, e.shiftKey); } return;
        case 'ArrowRight': e.preventDefault(); { const t = ctrl ? dataEdgeTarget(oR, oC, 0, 1) : arrowTarget(oR, oC, 0, 1, rowCount, colCount); moveFocusTo(t.row, t.colIdx, e.shiftKey); } return;
        case 'ArrowLeft': e.preventDefault(); { const t = ctrl ? dataEdgeTarget(oR, oC, 0, -1) : arrowTarget(oR, oC, 0, -1, rowCount, colCount); moveFocusTo(t.row, t.colIdx, e.shiftKey); } return;
        case 'Home': e.preventDefault(); moveFocusTo(ctrl ? 0 : oR, 0, e.shiftKey); return;
        case 'End': e.preventDefault(); moveFocusTo(ctrl ? rowCount - 1 : oR, colCount - 1, e.shiftKey); return;
        case 'PageDown':
        case 'PageUp': {
          e.preventDefault();
          // A page is the MEASURED body viewport (below the sticky header), less
          // one row of overlap; the `height` prop is only the jsdom fallback.
          const viewport = (scrollRef.current?.clientHeight || height) - HEADER_HEIGHT;
          const page = Math.max(1, Math.floor(viewport / ROW_HEIGHT) - 1);
          const t = arrowTarget(oR, oC, e.key === 'PageDown' ? page : -page, 0, rowCount, colCount);
          moveFocusTo(t.row, t.colIdx, e.shiftKey);
          return;
        }
        case 'Tab': {
          e.preventDefault();
          if (!rectIsSingleCell(rect)) { cycle(true); return; }
          tabFrom(row, colIdx, e.shiftKey ? -1 : 1);
          return;
        }
        case 'Enter': {
          e.preventDefault();
          if (!rectIsSingleCell(rect)) { cycle(false); return; }
          if (!e.shiftKey && openCellEditor(row, colIdx, '')) return;
          // GS: Enter on a single cell moves down (Shift+Enter up); F2/typing edits.
          enterFrom(row, colIdx, e.shiftKey, false);
          return;
        }
        case 'F2':
          e.preventDefault();
          if (!activateCell(row, colIdx, 1)) beginEdit(row, colIdx, null);
          return;
        case ' ':
          // Space is the button key, and a `noInlineEdit` cell IS a button. On
          // every other cell there is no button to press, so it stays the plain
          // printable character it has always been - breaking out of the switch
          // instead left the keypress to the browser, which page-scrolled the
          // grid rather than opening an editor seeded with a space.
          if (!ctrl && !e.altKey && activateCell(row, colIdx, e.shiftKey ? -1 : 1)) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          typeToEdit();
          return;
        case 'Delete':
        case 'Backspace': {
          e.preventDefault();
          // The grid owns Delete here - without this the app's global
          // delete-selected-entity shortcut would fire on a plain cell clear.
          e.stopPropagation();
          if (pasteOpen) doClear(); else pressDelete();
          return;
        }
        case 'Escape': {
          // Consuming a copy/cut marquee owns the keypress - without the
          // preventDefault the app's global Escape (e.g. exit-fullscreen)
          // would fire on the same press. A bare Escape bubbles.
          if (copiedRect || cutRect) e.preventDefault();
          setCopiedRect(null);
          setCutRect(null);
          return;
        }
        default:
          typeToEdit();
      }
    },
    [
      editing, selection.focus.row, focusColIdx, colKeys, colCount, rowCount, height, tabFrom, cellApplicable,
      colIndexOf, moveFocusTo, dataEdgeTarget, beginEdit, commitEdit, cancelEdit,
      doCopy, doCut, schedulePasteFallback, doFill, pressDelete, pasteOpen, doClear, colAt, cellEditable,
      rect, selection.active, onActiveCellChange, showRow, scrollColIntoView, copiedRect, cutRect, openCellEditor,
      onLockedEdit, revealCell, entry, enterFrom, openMenuAtActive,
    ],
  );

  // --- Mouse selection + fill-handle drag ----------------------------------
  // A press on another part of the grid leaves the open editor, unless its draft
  // is refused: then the editor keeps the keyboard and says why (#917).
  const editorHolds = (e: ReactMouseEvent): boolean => {
    if (!editing || pasteOpen || refusedText) return false;
    const col = columnByKey.get(editing.colKey);
    const verdict = col && editing.draft !== editing.initial ? judgeCell(judge, col, editing.row, { text: editing.draft, typed: true }) : null;
    if (verdict?.state !== 'invalid' || verdict.blank) return false;
    e.preventDefault();
    commitEdit(null);
    editorRef.current?.focus();
    return true;
  };
  const onCellMouseDown = useCallback(
    (rowIdx: number, colIdx: number, e: ReactMouseEvent) => {
      if (e.button !== 0) return; // right-click is owned by onCellContextMenu
      const key = colKeys[colIdx];
      if (key === undefined) return;
      e.preventDefault(); // suppress native text selection; the grid owns selection
      scrollRef.current?.focus({ preventScroll: true }); // receive keyboard after a click
      const cell = { row: rowIdx, colKey: key };
      // Arm drag-select only after the pointer moves past a threshold, so a plain
      // click with a few px of drift doesn't "brush" into a 2-cell selection.
      pendingDrag.current = { x: e.clientX, y: e.clientY };
      setInteracting(true);
      setCopiedRect(null);
      rowSelectIntent.current = false;
      tabRun.current = null;
      setSelection((prev) =>
        e.shiftKey
          ? { anchor: prev.anchor, focus: cell, active: prev.active }
          : { anchor: cell, focus: cell, active: cell },
      );
      onActiveCellChange?.(rowIdx, key);
    },
    [colKeys, onActiveCellChange],
  );

  const onFillHandleDown = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      fillDragging.current = true;
      setInteracting(true);
      setFillPreview(rect);
    },
    [rect],
  );

  const onRowHoverRef = useRef(onRowHover);
  onRowHoverRef.current = onRowHover;
  const hoverRowRef = useRef<number | null>(null);
  const onCellMouseEnter = useCallback(
    (rowIdx: number, colIdx: number) => {
      if (hoverRowRef.current !== rowIdx) {
        hoverRowRef.current = rowIdx;
        onRowHoverRef.current?.(rowIdx);
      }
      if (fillDragging.current) {
        // Extend the fill preview from the selection toward the entered cell,
        // along the dominant axis (Google-Sheets behaviour).
        const vMax = Math.max(rowIdx - rect.r1, rect.r0 - rowIdx, 0);
        const hMax = Math.max(colIdx - rect.c1, rect.c0 - colIdx, 0);
        if (vMax === 0 && hMax === 0) setFillPreview(rect);
        else if (vMax >= hMax)
          setFillPreview({ r0: Math.min(rect.r0, rowIdx), r1: Math.max(rect.r1, rowIdx), c0: rect.c0, c1: rect.c1 });
        else
          setFillPreview({ r0: rect.r0, r1: rect.r1, c0: Math.min(rect.c0, colIdx), c1: Math.max(rect.c1, colIdx) });
        return;
      }
      if (!dragging.current) return;
      const key = colKeys[colIdx];
      if (key === undefined) return;
      setSelection((prev) => ({ anchor: prev.anchor, focus: { row: rowIdx, colKey: key }, active: prev.active }));
    },
    [colKeys, rect],
  );

  const startResize = useCallback((e: ReactMouseEvent, key: string, startW: number) => {
    e.preventDefault();
    e.stopPropagation();
    resizing.current = { key, startX: e.clientX, startW };
    setInteracting(true);
  }, []);

  const selectColumnRange = useCallback(
    (anchorColIdx: number, focusColIdx: number) => {
      const ak = colKeys[clamp(anchorColIdx, 0, colCount - 1)];
      const fk = colKeys[clamp(focusColIdx, 0, colCount - 1)];
      if (ak === undefined || fk === undefined || rowCount === 0) return;
      setCopiedRect(null);
      rowSelectIntent.current = false;
      setSelection({
        anchor: { row: 0, colKey: ak },
        focus: { row: rowCount - 1, colKey: fk },
        active: { row: 0, colKey: ak },
      });
    },
    [colKeys, colCount, rowCount],
  );

  const onHeaderMouseDown = useCallback(
    (colIdx: number, e: ReactMouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      scrollRef.current?.focus({ preventScroll: true });
      const isFullCol = rect.r0 === 0 && rect.r1 === rowCount - 1;
      const inSel = isFullCol && colIdx >= rect.c0 && colIdx <= rect.c1;
      if (inSel && onColumnOrderChange && !e.shiftKey) {
        // The column is already selected → start a MOVE of the selected block.
        colDrag.current = { mode: 'move', anchorCol: colIdx, fromC0: rect.c0, fromC1: rect.c1, press: pressAt(e) };
        setInteracting(true);
        setGrabbing(true);
      } else {
        // Otherwise select this column; dragging across headers extends it.
        const anchorCol = e.shiftKey ? colIndexOf(selection.anchor.colKey) : colIdx;
        colDrag.current = { mode: 'select', anchorCol, fromC0: 0, fromC1: 0 };
        setInteracting(true);
        selectColumnRange(anchorCol, colIdx);
      }
    },
    [rect, rowCount, onColumnOrderChange, colIndexOf, selection.anchor.colKey, selectColumnRange],
  );

  const onHeaderMouseEnter = useCallback(
    (colIdx: number) => {
      if (colDrag.current?.mode === 'select') selectColumnRange(colDrag.current.anchorCol, colIdx);
    },
    [selectColumnRange],
  );

  // True while the current selection was picked as rows: the row-number gutter
  // or Shift+Space, also once extended. Part of what Delete means
  // (`deleteActionFor`). Any other selection gesture resets it.
  const rowSelectIntent = useRef(false);
  const selectRowRange = useCallback(
    (anchorRow: number, focusRow: number) => {
      rowSelectIntent.current = true;
      const firstKey = colKeys[0];
      const lastKey = colKeys[colCount - 1];
      if (firstKey === undefined || lastKey === undefined) return;
      const a = clamp(anchorRow, 0, rowCount - 1);
      const f = clamp(focusRow, 0, rowCount - 1);
      setCopiedRect(null);
      setSelection({
        anchor: { row: a, colKey: firstKey },
        focus: { row: f, colKey: lastKey },
        active: { row: a, colKey: firstKey },
      });
    },
    [colKeys, colCount, rowCount],
  );

  const onGutterMouseDown = useCallback(
    (rowIdx: number, e: ReactMouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      scrollRef.current?.focus({ preventScroll: true });
      const isFullRow = rect.c0 === 0 && rect.c1 === colCount - 1;
      const inSel = isFullRow && rowIdx >= rect.r0 && rowIdx <= rect.r1;
      if (inSel && onMoveRows && !e.shiftKey) {
        rowDrag.current = { mode: 'move', anchorRow: rowIdx, fromR0: rect.r0, fromR1: rect.r1, press: pressAt(e) };
        setInteracting(true);
        setGrabbing(true);
      } else {
        const anchorRow = e.shiftKey ? selection.anchor.row : rowIdx;
        rowDrag.current = { mode: 'select', anchorRow, fromR0: 0, fromR1: 0 };
        setInteracting(true);
        selectRowRange(anchorRow, rowIdx);
        // A plain gutter click moves the active cell to this row - notify the
        // host like any other active-cell move (a Shift-extend keeps it put).
        const firstKey = colKeys[0];
        if (!e.shiftKey && firstKey !== undefined) onActiveCellChange?.(rowIdx, firstKey);
      }
    },
    [rect, colCount, onMoveRows, selection.anchor.row, selectRowRange, colKeys, onActiveCellChange],
  );

  // Right-click on the gutter: select that row (unless it's already inside the
  // current gutter selection) and open the grid context menu - its Copy/Cut/
  // Paste/Clear/Delete-rows entries then apply to the row(s).
  const onGutterContextMenu = useCallback(
    (rowIdx: number, e: ReactMouseEvent) => {
      e.preventDefault();
      scrollRef.current?.focus({ preventScroll: true });
      const fullRows = rect.c0 === 0 && rect.c1 === colCount - 1;
      if (!(fullRows && rowIdx >= rect.r0 && rowIdx <= rect.r1)) {
        selectRowRange(rowIdx, rowIdx);
      }
      setCtxMenu({ x: e.clientX, y: e.clientY });
    },
    [rect, colCount, selectRowRange],
  );

  const onGutterMouseEnter = useCallback(
    (rowIdx: number) => {
      // The gutter is part of the row - host hover effects (map highlight)
      // should track it just like the cells do.
      if (hoverRowRef.current !== rowIdx) {
        hoverRowRef.current = rowIdx;
        onRowHoverRef.current?.(rowIdx);
      }
      if (rowDrag.current?.mode === 'select') selectRowRange(rowDrag.current.anchorRow, rowIdx);
    },
    [selectRowRange],
  );

  // Apply a row move via the host callback, then keep the moved block selected.
  const reorderRows = useCallback(
    (fromR0: number, fromR1: number, dropIdx: number) => {
      if (!onMoveRows) return;
      const n = fromR1 - fromR0 + 1;
      onMoveRows(fromR0, fromR1, dropIdx);
      let insertAt = dropIdx;
      if (dropIdx > fromR1) insertAt = dropIdx - n;
      else if (dropIdx > fromR0) insertAt = fromR0;
      insertAt = clamp(insertAt, 0, Math.max(0, rowCount - n));
      const firstKey = colKeys[0];
      const lastKey = colKeys[colCount - 1];
      if (firstKey !== undefined && lastKey !== undefined) {
        setSelection({
          anchor: { row: insertAt, colKey: firstKey },
          focus: { row: insertAt + n - 1, colKey: lastKey },
          active: { row: insertAt, colKey: firstKey },
        });
      }
    },
    [onMoveRows, rowCount, colKeys, colCount],
  );

  // Double-click a resize border → fit the column to its widest VISIBLE content
  // (virtualized, so off-screen rows aren't measured - a pragmatic approximation).
  const autoFitColumn = useCallback((key: string) => {
    const root = scrollRef.current;
    if (!root) return;
    const max = measureColumnWidth(root, testIdPrefix, key);
    if (max > 0) {
      commitWidths({
        ...widthsRef.current,
        [key]: clamp(max + 18, MIN_COL_WIDTH, AUTOFIT_MAX_COL_WIDTH),
      });
    }
  }, [commitWidths, testIdPrefix]);

  // Double-click the fill handle: fill down to the data extent of the left
  // neighbour column (Google-Sheets auto-fill), or the selection's own column.
  const onFillHandleDoubleClick = useCallback(() => {
    const guide = colAt(rect.c0 > 0 ? rect.c0 - 1 : rect.c0);
    if (!guide) return;
    const end = fillExtent(guide, rows, rect.r1, rowCount, (r) => cellApplicable(r, guide));
    if (end > rect.r1) commitFill({ r0: rect.r0, r1: end, c0: rect.c0, c1: rect.c1 });
  }, [colAt, rect, rowCount, rows, commitFill, cellApplicable]);

  // Window-level pointer handling: drag-select extension past the viewport
  // (auto-scroll), column resize, and release. Refs keep closures fresh behind
  // stable listeners.
  const extendToRow = useCallback(
    (row: number) => {
      if (fillDragging.current)
        setFillPreview({ r0: Math.min(rect.r0, row), r1: Math.max(rect.r1, row), c0: rect.c0, c1: rect.c1 });
      else setSelection((prev) => ({ anchor: prev.anchor, focus: { row, colKey: prev.focus.colKey }, active: prev.active }));
    },
    [rect],
  );

  // The (row, visible-col) under a viewport point.
  const cellAtClient = useCallback(
    (clientX: number, clientY: number): { row: number; col: number } => {
      const el = scrollRef.current;
      if (!el) return { row: 0, col: 0 };
      const r = el.getBoundingClientRect();
      const yC = clientY - r.top + el.scrollTop - HEADER_HEIGHT;
      const xC = clientX - r.left + el.scrollLeft - gutterWidth;
      const row = clamp(Math.floor(yC / ROW_HEIGHT), 0, Math.max(0, rowCount - 1));
      let col = 0;
      for (let i = 0; i < colCount; i++) {
        if (xC >= (offsets[i] ?? 0)) col = i;
        else break;
      }
      return { row, col: clamp(col, 0, Math.max(0, colCount - 1)) };
    },
    [rowCount, colCount, offsets, gutterWidth],
  );

  // Cut-and-drop: move the source rect's values to the destination rect (same
  // size, translated), clearing source cells the destination doesn't cover.
  const moveCells = useCallback(
    (src: Rect, dst: Rect) => {
      if (src.r0 === dst.r0 && src.c0 === dst.c0) return;
      const plan = planMove(copyDeps, src, dst);
      if (!plan) return;
      writeMove(plan.edits, plan.missing);
      const ak = colKeys[dst.c0];
      const fk = colKeys[dst.c1];
      if (ak !== undefined && fk !== undefined) {
        setSelection({
          anchor: { row: dst.r0, colKey: ak },
          focus: { row: dst.r1, colKey: fk },
          active: { row: dst.r0, colKey: ak },
        });
      }
    },
    [copyDeps, writeMove, colKeys],
  );

  const onMoveBorderDown = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const c = cellAtClient(e.clientX, e.clientY);
      cellMove.current = { grabRow: c.row, grabCol: c.col, src: rect };
      setInteracting(true);
      setGrabbing(true);
    },
    [cellAtClient, rect],
  );

  const autoScrollTick = useCallback(() => {
    autoScrollRAF.current = 0;
    const el = scrollRef.current;
    if (!el || (!dragging.current && !fillDragging.current)) return;
    const r = el.getBoundingClientRect();
    const topZone = r.top + HEADER_HEIGHT + EDGE_SCROLL_ZONE;
    const botZone = r.bottom - EDGE_SCROLL_ZONE;
    const dir = dragMouseY.current < topZone ? -1 : dragMouseY.current > botZone ? 1 : 0;
    if (dir === 0) return;
    el.scrollTop += dir * 18;
    const y = dir < 0 ? topZone : botZone;
    const idx = Math.floor((el.scrollTop + (y - r.top) - HEADER_HEIGHT) / ROW_HEIGHT);
    extendToRow(clamp(idx, 0, rowCount - 1));
    autoScrollRAF.current = requestAnimationFrame(autoScrollTick);
  }, [extendToRow, rowCount]);

  const onMoveRef = useRef<(e: MouseEvent) => void>(() => {});
  const onUpRef = useRef<() => void>(() => {});
  const cancelDragRef = useRef<() => void>(() => {});
  onMoveRef.current = (e) => {
    // A mouseup we missed (released outside the window) leaves a flag latched; a
    // later buttonless move must abort the drag rather than keep extending.
    const anyDrag =
      dragging.current ||
      fillDragging.current ||
      resizing.current !== null ||
      cellMove.current !== null ||
      colDrag.current !== null ||
      rowDrag.current !== null;
    if (e.buttons === 0 && anyDrag) {
      // A resize reaches here only because the mouseup landed outside the window: the
      // user DID finish it, so route to the release path, which commits. Reverting
      // (what the abandon path must do) would throw away completed work. Only one
      // gesture is ever active, so onUp cannot commit a reorder or cell move here.
      // Those kinds keep aborting - a buttonless move is too weak a signal to commit.
      if (resizing.current) onUpRef.current();
      else cancelDragRef.current();
      return;
    }
    if (cellMove.current) {
      const c = cellAtClient(e.clientX, e.clientY);
      const src = cellMove.current.src;
      const h = src.r1 - src.r0;
      const w = src.c1 - src.c0;
      const r0 = clamp(c.row - (cellMove.current.grabRow - src.r0), 0, Math.max(0, rowCount - 1 - h));
      const c0 = clamp(c.col - (cellMove.current.grabCol - src.c0), 0, Math.max(0, colCount - 1 - w));
      setCellMoveDrop({ r0, r1: r0 + h, c0, c1: c0 + w });
      return;
    }
    if (colDrag.current?.mode === 'move') {
      const el = scrollRef.current;
      if (!el || !pastThreshold(colDrag.current.press, e)) return;
      const { fromC0: from, fromC1 } = colDrag.current;
      const x = e.clientX - el.getBoundingClientRect().left + el.scrollLeft - gutterWidth;
      const dropIdx = dropBoundaryAt(x, offsets, widths);
      const plan = { colKeys, orderedKeys, fromC0: from, fromC1, dropIdx, offsets, gutterWidth };
      setColMoveDrop(planColumnDrop({ ...plan, constrain: constrainColumnOrder }));
      setColGhost({
        x: e.clientX,
        y: e.clientY,
        label: visibleColumns[from]?.header ?? colKeys[from] ?? '',
        count: fromC1 - from + 1,
      });
      return;
    }
    if (rowDrag.current?.mode === 'move') {
      const el = scrollRef.current;
      if (!el || !pastThreshold(rowDrag.current.press, e)) return;
      const r = el.getBoundingClientRect();
      const yContent = e.clientY - r.top + el.scrollTop - HEADER_HEIGHT;
      const idx = clamp(Math.floor((yContent + ROW_HEIGHT / 2) / ROW_HEIGHT), 0, rowCount);
      setRowMoveDrop({ index: idx, lineY: HEADER_HEIGHT + idx * ROW_HEIGHT });
      setColGhost({
        x: e.clientX,
        y: e.clientY,
        label: `${rowDrag.current.fromR0 + 1}`,
        count: rowDrag.current.fromR1 - rowDrag.current.fromR0 + 1,
      });
      return;
    }
    if (resizing.current) {
      const { key, startX, startW } = resizing.current;
      applyWidths({
        ...widthsRef.current,
        [key]: clamp(startW + (e.clientX - startX), MIN_COL_WIDTH, MAX_COL_WIDTH),
      });
      return;
    }
    if (pendingDrag.current && !dragging.current) {
      // Promote a pending cell press to a drag-select only past the threshold.
      const p = pendingDrag.current;
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) <= 4) return;
      dragging.current = true;
    }
    if (dragging.current || fillDragging.current) {
      dragMouseY.current = e.clientY;
      const el = scrollRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        const nearEdge =
          e.clientY < r.top + HEADER_HEIGHT + EDGE_SCROLL_ZONE || e.clientY > r.bottom - EDGE_SCROLL_ZONE;
        if (nearEdge && autoScrollRAF.current === 0) autoScrollRAF.current = requestAnimationFrame(autoScrollTick);
      }
    }
  };
  // Reset all drag flags + transient drag state WITHOUT committing anything.
  const resetDrag = () => {
    colDrag.current = null;
    rowDrag.current = null;
    cellMove.current = null;
    dragging.current = false;
    pendingDrag.current = null;
    fillDragging.current = false;
    resizing.current = null;
    if (autoScrollRAF.current) {
      cancelAnimationFrame(autoScrollRAF.current);
      autoScrollRAF.current = 0;
    }
    setInteracting(false);
    setGrabbing(false);
    setFillPreview(null);
    setColMoveDrop(null);
    setColGhost(null);
    setRowMoveDrop(null);
    setCellMoveDrop(null);
  };
  // Abandoning a drag has to undo the width it was previewing, not just clear the
  // flag: the in-progress value is already in the live map, and every commit
  // spreads that whole map, so a later resize of an unrelated column would
  // otherwise persist this one too.
  cancelDragRef.current = () => {
    if (resizing.current) revertWidths();
    resetDrag();
  };
  onUpRef.current = () => {
    if (colDrag.current?.mode === 'move' && colMoveDrop?.order) {
      applyColumnOrder(colMoveDrop.order, colDrag.current.fromC0, colDrag.current.fromC1);
    }
    if (rowDrag.current?.mode === 'move' && rowMoveDrop) {
      reorderRows(rowDrag.current.fromR0, rowDrag.current.fromR1, rowMoveDrop.index);
    }
    if (cellMove.current && cellMoveDrop) moveCells(cellMove.current.src, cellMoveDrop);
    if (fillDragging.current && fillPreview) commitFill(fillPreview);
    // Persist the width only once the drag lands. The abandon path routes to
    // cancelDragRef, which reverts instead; commitWidths itself drops a commit that
    // matches the map the host already has, so a bare click is not a save.
    if (resizing.current) commitWidths(widthsRef.current);
    resetDrag();
  };
  useEffect(() => {
    const mv = (e: MouseEvent) => onMoveRef.current(e);
    const up = () => onUpRef.current();
    const cancel = () => cancelDragRef.current(); // window blur: abort, don't commit
    window.addEventListener('mousemove', mv);
    window.addEventListener('mouseup', up);
    window.addEventListener('blur', cancel);
    return () => {
      window.removeEventListener('mousemove', mv);
      window.removeEventListener('mouseup', up);
      window.removeEventListener('blur', cancel);
    };
  }, []);

  const onCellContextMenu = useCallback(
    (rowIdx: number, c: number, e: ReactMouseEvent) => {
      e.preventDefault();
      scrollRef.current?.focus({ preventScroll: true });
      // Right-clicking outside the current selection moves the selection there.
      if (!isInRect(rect, rowIdx, c)) {
        const key = colKeys[c];
        if (key !== undefined) {
          const cell = { row: rowIdx, colKey: key };
          rowSelectIntent.current = false;
          setSelection({ anchor: cell, focus: cell, active: cell });
        }
      }
      setCtxMenu({ x: e.clientX, y: e.clientY });
    },
    [rect, colKeys],
  );

  useDismissableLayer({
    open: ctxMenu !== null,
    onDismiss: () => {
      // The menu held the keyboard: it must not be lost with it.
      if (ctxMenuRef.current?.contains(document.activeElement)) scrollRef.current?.focus({ preventScroll: true });
      setCtxMenu(null);
    },
    contains: [ctxMenuRef],
    anchorScope: scrollRef,
    survivesUnrelatedScroll: true,
  });

  useEffect(() => {
    if (!ctxMenu) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  useTouchContextMenu(scrollRef);

  // --- Column reorder --------------------------------------------------------
  // Apply a header drop's full order (see planColumnDrop: hidden columns keep
  // their slots, the host constraint already applied) and keep the block selected.
  const applyColumnOrder = useCallback(
    (order: string[], fromC0: number, fromC1: number) => {
      if (!onColumnOrderChange) return;
      onColumnOrderChange(order);
      const edges = movedBlockEdges(order, colKeys, fromC0, fromC1);
      if (!edges || rowCount === 0) return;
      const a = { row: 0, colKey: edges.first };
      setSelection({ anchor: a, focus: { row: rowCount - 1, colKey: edges.last }, active: a });
    },
    [colKeys, onColumnOrderChange, rowCount],
  );

  // The rows are others, or in another order: index-keyed transient state would
  // now point at different rows. The active cell and an open editor follow their
  // row by key (typing goes on while a stored row lands above it); an editor
  // whose row is gone is cancelled, not committed. The copy/cut marquee and
  // stash and a drag in flight are dropped, and a range collapses onto its
  // active cell. Before paint, so nothing is ever drawn on the wrong row.
  const shown = useRef({ version: rowsVersion, rows });
  useLayoutEffect(() => {
    if (Object.is(shown.current.version, rowsVersion)) return;
    const follow = rowFollower(shown.current.rows, rows, rowKey);
    shown.current = { version: rowsVersion, rows };
    setCopiedRect(null);
    setCutRect(null);
    copyStash.current = null;
    setInvalidCell(null);
    const open = editingRef.current;
    const openRow = open ? follow(open.row) : -1;
    if (open && openRow >= 0) {
      editorFollowed.current = openRow !== open.row;
      if (openRow !== open.row) setEditing({ ...open, row: openRow });
    } else if (open) {
      const hadFocus = document.activeElement === editorRef.current;
      suppressBlurCommitRef.current = true;
      setEditing(null);
      if (hadFocus) scrollRef.current?.focus({ preventScroll: true });
    }
    if (fillDragging.current || cellMove.current || rowDrag.current) cancelDragRef.current();
    rowSelectIntent.current = false;
    if (tabRun.current) tabRun.current = { ...tabRun.current, row: follow(tabRun.current.row) };
    setSelection((prev) => {
      const row = follow(prev.active.row);
      const a = row < 0 ? prev.active : { ...prev.active, row };
      return reconcileSelection({ anchor: a, focus: a, active: a }, rowCount, colKeys);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- rowsVersion gates re-runs
  }, [rowsVersion]);
  useLayoutEffect(() => {
    const wait = enterOnGrow.current;
    if (!wait || rowCount <= wait.to.row) return;
    enterOnGrow.current = null;
    const { active } = selection;
    if (editingRef.current || active.row !== wait.from.row || active.colKey !== wait.from.colKey) return;
    moveFocusTo(wait.to.row, colIndexOf(wait.to.colKey), false);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a new row ends the wait
  }, [rowCount]);

  const holdSelectedRow = useRef<number | null>(null);
  const scrollRowIntoView = useCallback(
    (row: number, align: GridScrollAlign) => {
      if (align === 'auto') return showRow(row);
      if (align !== 'top') return virtualizer.scrollToIndex(row, { align });
      const viewport = (scrollRef.current?.clientHeight || height) - HEADER_HEIGHT;
      virtualizer.scrollToIndex((row + 1) * ROW_HEIGHT <= viewport ? 0 : row, { align: 'start' });
    },
    [virtualizer, height, showRow],
  );
  const clearRowIntent = useCallback(() => {
    rowSelectIntent.current = false;
  }, []);
  useGridScrollRequests({
    selectedRow, scrollTo, rowCount, colKeys, activeColKey: selection.active.colKey, colIndexOf,
    setSelection, clearRowIntent, scrollRowIntoView, scrollColIntoView, scrollRef, editingRef, holdSelectedRow,
  });
  /** Insert through the host, then put the active cell in the first new row. */
  const insertRows = useCallback(
    (beforeIndex: number, count: number) => {
      const colKey = colKeys[firstWritable];
      onInsertRows?.(beforeIndex, count);
      if (colKey === undefined) return;
      holdSelectedRow.current = rowCount;
      rowSelectIntent.current = false;
      const cell = { row: beforeIndex, colKey };
      setSelection({ anchor: cell, focus: cell, active: cell });
      if (beforeIndex < rowCount) showRow(beforeIndex);
    },
    [colKeys, firstWritable, onInsertRows, rowCount, showRow],
  );
  const refocusGrid = useCallback(() => scrollRef.current?.focus({ preventScroll: true }), []);

  // One stable handler object for the memoized rows, pointed at the latest
  // callbacks every render so a row never re-renders just because a callback
  // closed over a new selection.
  const rowHandlersRef = useRef<GridRowHandlers | null>(null);
  rowHandlersRef.current = {
    cellMouseDown: (r, c, e) => { if (!editorHolds(e)) onCellMouseDown(r, c, e); },
    cellMouseEnter: onCellMouseEnter,
    cellContextMenu: (r, c, e) => { if (!editorHolds(e)) onCellContextMenu(r, c, e); },
    cellDoubleClick: (rowIdx, colIdx) => beginEdit(rowIdx, colIdx, null),
    gutterMouseDown: (r, e) => { if (!editorHolds(e)) onGutterMouseDown(r, e); },
    gutterMouseEnter: onGutterMouseEnter,
    gutterContextMenu: (r, e) => { if (!editorHolds(e)) onGutterContextMenu(r, e); },
    bandMouseEnter: (rowIdx) => {
      onGutterMouseEnter(rowIdx);
      if (dragging.current || fillDragging.current) extendToRow(rowIdx);
    },
  };
  const rowHandlers = useMemo<GridRowHandlers>(() => {
    const h = () => rowHandlersRef.current as GridRowHandlers;
    return {
      cellMouseDown: (r, c, e) => h().cellMouseDown(r, c, e),
      cellMouseEnter: (r, c) => h().cellMouseEnter(r, c),
      cellContextMenu: (r, c, e) => h().cellContextMenu(r, c, e),
      cellDoubleClick: (r, c) => h().cellDoubleClick(r, c),
      gutterMouseDown: (r, e) => h().gutterMouseDown(r, e),
      gutterMouseEnter: (r) => h().gutterMouseEnter(r),
      gutterContextMenu: (r, e) => h().gutterContextMenu(r, e),
      bandMouseEnter: (r) => h().bandMouseEnter(r),
    };
  }, []);

  // --- The held paste's hands on the grid -----------------------------------
  uiRef.current = {
    goTo: (row, colKey, edit) => {
      const c = colIndexOf(colKey);
      if (c < 0) return;
      moveFocusTo(row, c, false);
      scrollRef.current?.focus({ preventScroll: true });
      if (edit) beginEdit(row, c, null);
    },
    closeEditor: () => { if (editing) cancelEdit(); },
    restore: (back) => {
      setSelection(reconcileSelection(back.selection, hostRows.length, colKeys));
      const el = scrollRef.current;
      if (!el) return;
      el.scrollTop = back.top;
      el.scrollLeft = back.left;
      el.focus({ preventScroll: true });
    },
    landed: (block) => {
      const a = block && colKeys[block.c0];
      const f = block && colKeys[block.c1];
      if (block && a !== undefined && a !== null && f !== undefined && f !== null) {
        const first = { row: block.r0, colKey: a };
        setSelection({ anchor: first, focus: { row: block.r1, colKey: f }, active: first });
      }
      scrollRef.current?.focus({ preventScroll: true });
    },
    write: writeMove,
    active: () => ({ row: selection.active.row, colKey: selection.active.colKey }),
    editing: () => editing && { row: editing.row, colKey: editing.colKey, draft: editing.draft, multiline: !!columnByKey.get(editing.colKey)?.multiline },
  };
  // The strip takes its height from the grid's own, so no host lays it out.
  const [strip, setStrip] = useState<HTMLDivElement | null>(null);
  const [stripHeight, setStripHeight] = useState(0);
  useLayoutEffect(() => {
    if (!strip) return setStripHeight(0);
    const measure = () => setStripHeight(strip.offsetHeight);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(strip);
    return () => ro.disconnect();
  }, [strip]);
  // It takes that height from under the rows, a frame before the virtualizer
  // knows: keep the active row in view by the live height.
  const activeRow = selection.active.row;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (stripHeight === 0 || !el || el.clientHeight === 0) return;
    const room = el.clientHeight - HEADER_HEIGHT;
    const top = activeRow * ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_HEIGHT > el.scrollTop + room) el.scrollTop = top + ROW_HEIGHT - room;
  }, [stripHeight, activeRow]);

  // The words beside the active cell when it holds what it cannot take.
  const problemAt = (): CellProblem | null => {
    const at = editing ?? selection.active;
    const colIdx = colIndexOf(at.colKey);
    const col = columnByKey.get(at.colKey);
    const row = rows[at.row];
    if (!col || colIdx < 0 || row === undefined) return null;
    const stored = cellApplicable(at.row, col) ? storedText(col, row, at.row) : '';
    if (editing && refusal && refusal.draft === editing.draft) {
      const keeps = stored !== '' && !refusedText ? [labels.escKeeps(stored)] : [];
      return { row: at.row, colIdx, reason: refusal.reason, notes: [...(refusal.hint ? [refusal.hint] : []), ...keeps] };
    }
    if (editing && editing.draft !== editing.initial) return null;
    const pasted = pastedAt(at.row, at.colKey);
    if (pasted && isProblem(pasted)) {
      return {
        row: at.row, colIdx, reason: pasted.reason ?? '',
        notes: pasted.hint ? [pasted.hint] : [],
        keep: {
          label: stored === '' ? labels.keepEmpty : labels.keep(stored),
          ...(pasted.state === 'locked' ? { shortcut: labels.shortcutClear } : {}),
          onKeep: () => paste.keep({ row: at.row, colKey: at.colKey }),
        },
      };
    }
    const refused = refusedAt?.(at.row, at.colKey);
    return refused?.reason ? { row: at.row, colIdx, reason: refused.reason, notes: refused.hint ? [refused.hint] : [] } : null;
  };
  const problem = problemAt();
  const problemId = `${testIdPrefix}-cell-problem-text`;

  // --- Render ---------------------------------------------------------------
  const virtualRows = virtualizer.getVirtualItems();
  const totalHeight = virtualizer.getTotalSize();
  // Context-menu labels speak the host's language: full-row selections name
  // the domain rows ("3 shots"), full-column selections name columns.
  const ctxRowCount = lastDataRow - rect.r0 + 1;
  const ctxColCount = rect.c1 - rect.c0 + 1;
  const ctxFullRows = rect.c0 === 0 && rect.c1 === colCount - 1;
  const ctxFullCols = rect.r0 === 0 && rect.r1 === rowCount - 1 && rowCount > 1;
  const ctxRowsLabel =
    ctxRowCount === 1 ? labels.rowNoun(1) : `${ctxRowCount} ${labels.rowNoun(ctxRowCount)}`;
  const ctxColsLabel =
    ctxColCount === 1 ? labels.columnNoun(1) : `${ctxColCount} ${labels.columnNoun(ctxColCount)}`;
  const ctxShapeSuffix =
    ctxFullRows && !ctxFullCols
      ? ` ${ctxRowsLabel}`
      : ctxFullCols && !ctxFullRows
        ? ` ${ctxColsLabel}`
        : '';
  // What the menu offers to remove from the selection (only while it's open).
  const ctxOpen = ctxMenu !== null && !pasteOpen;
  const ctxClearVerdict = useMemo(
    () => (ctxOpen ? clearVerdict(clearOptions, !!recordPolicy && !unsavedAt(rect.r0)) : 'clears'),
    [ctxOpen, clearOptions, recordPolicy, unsavedAt, rect.r0],
  );
  const { action: ctxDeleteAction, rowDelete: ctxRowDelete } = ctxOpen ? planDelete() : { action: 'cells' as const, rowDelete: null };
  // Host entries for the selection the menu opened on.
  const ctxExtraItems = (ctxOpen && extraContextMenuItems?.({ fromRow: rect.r0, toRow: rect.r1 })) || [];
  // The editor's column must still be visible (a host may hide it mid-edit).
  const editingCol = editing && colIndexOf(editing.colKey) >= 0 ? columnByKey.get(editing.colKey) : undefined;
  const invalidColIdx = invalidCell ? colIndexOf(invalidCell.colKey) : -1;

  return (
    <div
      className={`sg-grid relative flex flex-col ${grabbing ? 'sg-grabbing' : ''}${colMoveDrop && !colMoveDrop.order ? ' sg-drop-blocked' : ''} ${className}`}
      data-testid="spreadsheet-grid"
      // The root marker stays unprefixed ("a grid is here"), since callers scope
      // their lookups inside a panel rather than by grid identity. This makes it
      // addressable anyway, for a caller that has two mounted at once.
      data-grid-id={testIdPrefix}
      onKeyDownCapture={paste.onKeyDownCapture}
      onClickCapture={(e) => {
        // A control inside a cell (the J/R badge) writes to the host's row.
        if (!pasteOpen || !(e.target instanceof Element) || !e.target.closest('.sg-cell button, .sg-cell [role="button"]')) return;
        e.stopPropagation();
        nudgePaste();
      }}
    >
      {pasteOpen && (
        <GridPasteStrip
          stripRef={setStrip}
          labels={labels}
          paste={paste}
          where={paste.frames.length > 0 ? pastePreview?.describe?.(paste.frames[0]!.r0, paste.frames[paste.frames.length - 1]!.r1) : null}
          headerOf={(k) => columnByKey.get(k)?.header ?? k}
          testIdPrefix={testIdPrefix}
        />
      )}
      <div
        ref={scrollRef}
        data-testid={`${testIdPrefix}-scroller`}
        className="relative overflow-auto outline-none"
        // The explicit height must win: `flex-basis: 0` beats it when the host
        // gives the grid an indefinite height, which silently disables row
        // virtualization.
        style={{ height: Math.max(ROW_HEIGHT * 3, height - stripHeight), flex: '0 0 auto' }}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          if (editing) return; // the editor textarea owns its own paste
          e.preventDefault();
          if (takesPasteEvent()) pasteText(e.clipboardData.getData('text/plain'));
        }}
        // The Menu key's own event lands on the scroller, which has the focus.
        onContextMenu={(e) => { if (e.target === e.currentTarget) e.preventDefault(); }}
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
        onMouseLeave={() => {
          if (hoverRowRef.current !== null) {
            hoverRowRef.current = null;
            onRowHoverRef.current?.(null);
          }
        }}
        role="grid"
        aria-multiselectable
        aria-rowcount={rowCount + 1}
        aria-colcount={colCount}
        aria-activedescendant={`sg-cell-${selection.active.row}-${selection.active.colKey}`}
      >
        <div style={{ width: totalWidth, position: 'relative' }}>
          {/* Sticky header. z-30 beats the gutter cells' z-20 - rows scrolling
              under the header must pass beneath the corner, not bleed over it. */}
          <GridHeaderRow
            columns={visibleColumns}
            widths={widths}
            rect={rect}
            activeColIdx={activeColIdx}
            rowCount={rowCount}
            gutterWidth={gutterWidth}
            headerHeight={HEADER_HEIGHT}
            scrolled={scrolled}
            testIdPrefix={testIdPrefix}
            reorderable={!!onColumnOrderChange}
            onHeaderMouseDown={(c, e) => { if (!editorHolds(e)) onHeaderMouseDown(c, e); }}
            onHeaderMouseEnter={onHeaderMouseEnter}
            {...(onHeaderContextMenu ? { onHeaderContextMenu } : {})}
            onStartResize={startResize}
            onAutoFitColumn={autoFitColumn}
            sort={sort}
            onSortChange={onSortChange}
            labels={labels}
            headerCorner={headerCorner}
            scrollRef={scrollRef}
          />

          {/* Rows area */}
          <div role="rowgroup" style={{ height: totalHeight, position: 'relative' }}>
            {virtualRows.map((vr) => {
              const rowIdx = vr.index;
              const row = rows[rowIdx];
              if (row === undefined) return null;
              const inRows = rowIdx >= rect.r0 && rowIdx <= rect.r1;
              const isActiveRow = rowIdx === selection.active.row;
              return (
                <GridRow<Row>
                  key={keyAt(rowIdx)}
                  row={row}
                  rowIdx={rowIdx}
                  top={vr.start - HEADER_HEIGHT}
                  totalWidth={totalWidth}
                  gutterWidth={gutterWidth}
                  columns={visibleColumns}
                  widths={widths}
                  testIdPrefix={testIdPrefix}
                  selC0={inRows ? rect.c0 : -1}
                  selC1={inRows ? rect.c1 : -1}
                  isActiveRow={isActiveRow}
                  activeColIdx={isActiveRow ? activeColIdx : -1}
                  activeRing={isActiveRow && multiCell}
                  editingColKey={editing?.row === rowIdx ? editing.colKey : null}
                  hovered={rowIdx === hoveredRow}
                  gutterGrab={!!onMoveRows && inRows && rect.c0 === 0 && rect.c1 === colCount - 1}
                  gridHasWritableColumns={gridHasWritableColumns}
                  isMissing={isMissing}
                  pasted={paste.rowViews.get(rowIdx)}
                  refusedAt={refusedAt}
                  handlers={rowHandlers}
                  rowClassName={rowClassName}
                  cellClassName={cellClassName}
                  rowLabel={rowLabel}
                  rowTestId={rowIdx < hostRows.length ? rowTestId : undefined}
                  cellTestId={rowIdx < hostRows.length ? cellTestId : undefined}
                  rowStyle={rowStyle}
                  cellMarks={cellMarks}
                  groupRowContent={groupRowContent}
                  groupInset={groupContentStart === 'gutter' ? groupContentInset : undefined}
                  groupMaxWidth={groupContentStart === 'gutter' && availWidth > groupContentInset ? availWidth - groupContentInset : undefined}
                  spanCells={spanCells}
                  spanRange={spanRange}
                  offsets={spanCells ? offsets : undefined}
                />
              );
            })}

            <GridRangeOverlays
              rect={rect}
              hasCells={rowCount > 0 && colCount > 0}
              copiedRect={copiedRect}
              cutRect={cutRect}
              fillPreview={fillPreview}
              pasteFrames={paste.frames}
              cellMoveDrop={cellMoveDrop}
              invalidRect={invalidColIdx >= 0 && invalidCell ? { r0: invalidCell.row, r1: invalidCell.row, c0: invalidColIdx, c1: invalidColIdx } : null}
              interacting={interacting}
              bandFocus={rect.r0 === rect.r1 && isGroupAt(rect.r0)}
              showMoveEdges={!editing && !pasteOpen && !!onBatchEdit && allowCellMove}
              showFillHandle={!editing && !pasteOpen}
              gutterWidth={gutterWidth}
              offsets={offsets}
              testIdPrefix={testIdPrefix}
              onMoveBorderDown={onMoveBorderDown}
              onFillHandleDown={onFillHandleDown}
              onFillHandleDoubleClick={onFillHandleDoubleClick}
            />
            {editing && editingCol && (
              <GridCellEditor
                editing={editing}
                setEditing={setEditing}
                colIdx={colIndexOf(editing.colKey)}
                multiline={!!editingCol.multiline}
                ariaLabel={labels.editCellAria(editingCol.header, editing.row + 1)}
                editorRef={editorRef}
                scrollRef={scrollRef}
                suppressBlurCommitRef={suppressBlurCommitRef}
                onBlurCommit={() => commitEdit(null, false)}
                problemId={problem ? problemId : null}
                gutterWidth={gutterWidth}
                offsets={offsets}
                testIdPrefix={testIdPrefix}
              />
            )}
            {problem && (
              <GridCellProblem
                problem={problem}
                id={problemId}
                gutterWidth={gutterWidth}
                offsets={offsets}
                scrollRef={scrollRef}
                headerHeight={HEADER_HEIGHT}
                testIdPrefix={testIdPrefix}
              />
            )}
          </div>

          <GridDropLines
            colLineX={colMoveDrop ? colMoveDrop.lineX : null}
            rowLineY={rowMoveDrop ? rowMoveDrop.lineY : null}
            height={HEADER_HEIGHT + totalHeight}
            width={totalWidth}
          />
        </div>
      </div>

      {/* Floating "ghost" of the column(s) being moved. */}
      {colGhost && (
        <div
          className="sg-col-ghost"
          style={{ position: 'fixed', left: colGhost.x + 12, top: colGhost.y + 12, zIndex: 70 }}
        >
          {colGhost.label}
          {colGhost.count > 1 ? ` +${colGhost.count - 1}` : ''}
        </div>
      )}

      {ctxMenu && (
        <GridContextMenu
          pos={ctxMenu}
          menuRef={ctxMenuRef}
          labels={labels}
          shapeSuffix={ctxShapeSuffix}
          rowsLabel={ctxRowsLabel}
          fromRow={rect.r0}
          toRow={lastDataRow}
          testIdPrefix={testIdPrefix}
          onCopy={() => void doCopy()}
          {...(pasteOpen ? {} : { onCut: () => void doCut(), onFillDown: () => doFill(true) })}
          onPaste={() => void doPaste()}
          clear={{
            label: ctxDeleteAction === 'rows' ? labels.clearInRows(rect.r1 - rect.r0 + 1) : labels.clearCells((rect.r1 - rect.r0 + 1) * ctxColCount),
            refusal: ctxClearVerdict === 'clears' ? undefined : ctxClearVerdict === 'required' ? labels.requiredStay : labels.nothingToClear,
            run: doClear,
          }}
          rowDelete={unsavedAt(rect.r0) ? null : ctxRowDelete && {
            label: ctxRowDelete.label ?? labels.deleteRows(ctxRowsLabel),
            refusal: ctxRowDelete.refusal,
            run: () => deleteRowsCollapsing(rect.r0, lastDataRow),
          }}
          deleteAction={ctxDeleteAction}
          onFillDown={() => doFill(true)}
          {...(onInsertRows && !pasteOpen ? { onInsertRows: insertRows } : {})}
          cellActions={!(rect.r0 === rect.r1 && isGroupAt(rect.r0))}
          openedByKey={!!ctxMenu.byKey}
          refocusGrid={refocusGrid}
          extraItems={ctxExtraItems}
          onClose={() => setCtxMenu(null)}
        />
      )}
    </div>
  );
}

interface DragPress {
  x: number;
  y: number;
  armed: boolean;
}
const pressAt = (e: { clientX: number; clientY: number }): DragPress => ({ x: e.clientX, y: e.clientY, armed: false });
/** True once the pointer has left the press point by more than 4 px (sticky). */
function pastThreshold(p: DragPress | undefined, e: MouseEvent): boolean {
  if (!p || p.armed) return true;
  p.armed = Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4;
  return p.armed;
}

function isColWritable<Row>(c: GridColumn<Row>): boolean {
  return !!(c.editable || c.isEditable);
}

import { SHOT_ARROW } from '../../utils/formatters';
/**
 * The Data workspace's SpreadsheetGrid, wired: column defs -> grid columns,
 * visibility (+ columns revealed by search), order / widths / sort from the
 * store, find highlights, row tints, the rail gutter, line header bands,
 * the line named in the header corner once its header scrolls away,
 * focus requests (scrollTo) and keeping the active cell across rebuilds,
 * a station's link chips spanning the shown shot-only columns (or counted in
 * the gutter when none is shown), context-menu actions, the header menu, the
 * held paste (`useHeldPaste`), and the selection summary.
 */
import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type KeyboardEvent, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { SpreadsheetGrid } from '../common/SpreadsheetGrid';
import type { CellMarks, CellEdit, GridColumn, GridStaging, GridScrollRequest } from '../common/SpreadsheetGrid/types';
import { editingBlockedNoticeNow, notifyIfEditingBlocked } from '../../hooks/useEditingBlocked';
import type { PasteOverflow } from '../common/SpreadsheetGrid/gridPasteOverflow';
import { useGridLabels } from '../../hooks/useGridLabels';
import { useHeldPaste } from '../../hooks/useHeldPaste';
import { Prose } from '../common/Prose';
import { useKeptCellsToast } from '../../hooks/useKeptCellsToast';
import { notifyIfFileReadOnly } from '../../hooks/useEditingBlocked';
import type { CellCoord } from '../common/SpreadsheetGrid/types';
import { useUIStore } from '../../store/uiStore';
import { DATA_PASTE_ID } from '../../store/pastePreviewStore';
import { currentProse } from '../../hooks/useProse';
import { setSource } from '../../utils/telemetry';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { useDataWorkspaceStore } from './store';
import { ROW_ISSUES_KEY, ROW_LINKS_KEY, ROW_NAME_KEY, type DataColumnDef, type DataColumnKey, type DataRow, type DataGridRow, type DataView, type FilterState, type SearchColKey, type SortState } from './types';
import type { DataWorkspaceModel } from './useDataWorkspaceModel';
import type { DataEditing } from './useDataEditing';
import type { StagedPasteControl } from './useStagedPaste';
import { stagedCellLook, stagedColumns } from './stagedColumns';
import { onStagedPasteKey } from './stagedPasteKeys';
import { stageKey } from './model/stagedPaste';
import { DraftRowLabel } from './DraftRowLabel';
import type { DataNav } from './useDataNavigation';
import type { DataTint } from './useDataTint';
import { buildGridColumns } from './dataGridColumns';
import { railCellAt } from './model/links';
import { stationLinkItems } from './model/linkItems';
import { constrainDataColumnOrder, shotBlockSpan } from './model/columnGroups';
import { StationLinkChips } from './StationLinkChips';
import { orderColumns } from './model/search';
import { sameFilters } from './model/filter';
import { columnFits, columnOn, nextListedRow } from './activeCell';
import { heldRowId, indexViewRows, isEntityRow, parseRowKey } from './model/rows';
import { dataRowDelete } from './model/rowDelete';
import { DataRowLabel, DATA_GUTTER_WIDTH, GUTTER_RAIL_LANE, type RevealReason } from './DataRowLabel';
import { DataLineCorner, DataLineHeader } from './DataLineHeader';
import { DataDraftLabel } from './DataDraftLabel';
import { dataMenuItems } from './dataMenuItems';
import { acceptCarriedDepth, discardDraft } from './draftActions';
import { isBlank, missingColumns, requiredColumns, showsCarriedDepth } from './model/drafts';
import { useDraftEntry } from './useDraftEntry';
import { DataHeaderMenu, type HeaderMenuState } from './DataHeaderMenu';
import { DATA_GRID_PREFIX, dataCellTestId, dataRowTestId } from './dataTestIds';
import { columnsInView, gridScroller, rowsPerPage, useActiveCellInView, type ActiveCell } from './gridView';
import { useMeasurementWidths } from './useMeasurementWidths';
import { DATA_SCROLL_BAR_HEIGHT, DataScrollBar } from './DataScrollBar';
import type { GridSelectionInfo } from '../common/SpreadsheetGrid/gridProps';
import { sameSelectionRect, summarizeSelection, type SelectionRect, type SelectionSummary } from './selectionSummary';

/**
 * Where the active cell starts when nothing is remembered: the first of
 * `columns` that takes a value on a row of the first page, on the first such
 * row. Normally the first shot's Length; the first station when Name leads.
 * `columns` are the ones on screen, so the cell the keyboard writes into is
 * seen without a scroll in either direction (#926). When none of them applies
 * to any of those rows (stations only, with Comment off to the right), the
 * first row's first cell: blank, and it takes no typing. null when there is
 * no entity row.
 */
export function initialActiveCell(
  rows: readonly DataGridRow[],
  columns: readonly Pick<DataColumnDef, 'key' | 'appliesTo'>[],
  page = Infinity,
): { row: number; colKey: DataColumnKey | undefined } | null {
  const first = rows.findIndex(isEntityRow);
  if (first < 0) return null;
  const candidates = page === Infinity ? rows : rows.slice(0, first + page);
  for (const col of columns) {
    const row = candidates.findIndex((r) => isEntityRow(r) && (col.appliesTo === 'both' || col.appliesTo === r.kind));
    if (row >= 0) return { row, colKey: col.key };
  }
  return { row: first, colKey: columns[0]?.key };
}

/**
 * Where a focus request for a line header (`sec:N`) lands: the header when
 * it is displayed, else the line's first displayed row (sorted, headers
 * off, the header dropped). null when nothing of the line is on screen: a
 * header is never revealed (model/view.ts), so such a request is dropped
 * rather than left pending. Other keys are returned as they are.
 */
export function focusTargetKey(
  rowKey: string,
  rows: readonly DataGridRow[],
  rowIndexByKey: ReadonlyMap<string, number>,
): string | null {
  if (rowIndexByKey.has(rowKey)) return rowKey;
  const parsed = parseRowKey(rowKey);
  if (parsed?.kind !== 'line') return rowKey;
  return rows.find((r) => r.lineId === parsed.lineId && r.kind !== 'draft')?.key ?? null;
}

/**
 * Where the active row goes when the survey lost it, as undoing new shots does:
 * the nearest row above of its kind and line, so the table stays where the user
 * was. undefined when there is none. `lastIdx` is where the row stood.
 */
export function rowBeforeLost(rowKey: string, lastIdx: number, rows: readonly DataGridRow[]): number | undefined {
  const lost = parseRowKey(rowKey);
  for (let i = Math.min(lastIdx, rows.length) - 1; i >= 0; i--) {
    if (rows[i]!.lineId === lost?.lineId && rows[i]!.kind === lost.kind) return i;
  }
  return undefined;
}

/**
 * The row that stands where a deleted one stood, so the table stays where the
 * user was: the row now at its place, or the one before it when the place has
 * gone to the next line. `index` is where the deleted row was.
 */
export function rowInPlaceOf(rows: readonly DataGridRow[], index: number, lineId: number | undefined): number | null {
  if (rows.length === 0) return null;
  const at = Math.min(index, rows.length - 1);
  return rows[at]!.lineId !== lineId && at > 0 && rows[at - 1]!.lineId === lineId ? at - 1 : at;
}

/** A row named in a sentence that has said its line. */
function rowProse(row: DataGridRow): string {
  const prose = currentProse();
  if (row.kind === 'append') return row.slot === 'shot' ? `${row.from} → ${row.to}` : row.to;
  if (row.kind === 'line') return prose.line(row.lineId);
  if (row.kind === 'shot') return prose.shotAt(row.lineId, row.shotIndex, true);
  if (row.kind === 'draft') return `${row.from} ${SHOT_ARROW} ${row.to}`;
  return prose.station({ line_id: row.lineId, station_index: row.stationIndex }, true);
}

const rowKey = (row: DataGridRow) => row.key;
const rowTestId = (row: DataGridRow) => row.kind === 'append' ? undefined : dataRowTestId(row);
const cellTestId = (row: DataGridRow, _i: number, colKey: string) => {
  if (row.kind === 'append') return `data-draft-cell-${row.slot}-${row.step}-${colKey}`;
  return row.kind === 'line' ? undefined : dataCellTestId(row, colKey);
};
const isDraftRow = (row: DataGridRow) => row.kind === 'draft' || row.kind === 'append';

let scrollNonce = 0;
/** The last store focus request acted on. Module-level, not per mount: the
 *  request stays in the store, and a remount (leaving and re-entering Data)
 *  must not replay it. */
let handledFocusNonce: number | null = null;

/**
 * The element around the grid, carrying the find pulse for the stylesheet: 0 or
 * 1 in turn, so stepping again before it has run starts it over. A component of
 * its own, so the pulse ending does not render the table again.
 */
const GridFrame = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>(function GridFrame(props, ref) {
  const findPulse = useDataWorkspaceStore((s) => s.findPulse);
  return <div {...props} ref={ref} data-find-pulse={findPulse === null ? undefined : findPulse % 2} />;
});

interface Props {
  model: DataWorkspaceModel;
  view: DataView;
  height: number;
  narrow?: boolean;
  nav: DataNav;
  editing: DataEditing;
  staged: StagedPasteControl;
  tint: DataTint;
  partners: ReadonlySet<string>;
  /** Rows a held paste writes, on screen whatever the filters say. */
  pasteRowKeys: readonly string[];
  onSelectionSummary: (summary: SelectionSummary | null) => void;
}

export function DataGrid({ model, view, height, narrow, nav, editing, staged, tint, partners, pasteRowKeys, onSelectionSummary }: Props) {
  const { t } = useTranslation();
  const { ctx } = model;
  const containerRef = useRef<HTMLDivElement | null>(null);
  // Sorted rows carry their line's name too.
  const gutterWidth = !narrow ? DATA_GUTTER_WIDTH : view.surveyOrder ? 148 : 196;
  const {
    hiddenColumns,
    columnOrder,
    columnWidths,
    sort,
    focusRequest,
    collapsedLines,
    currentMatch,
    revealRowKeys,
    addedLineId,
    showLineHeaders,
    setColumnOrder,
    setColumnWidths,
    filters,
    sortRun,
    setSort,
    setActiveCell,
  } = useDataWorkspaceStore(
    useShallow((s) => ({
      hiddenColumns: s.hiddenColumns,
      columnOrder: s.columnOrder,
      columnWidths: s.columnWidths,
      sort: s.sort,
      focusRequest: s.focusRequest,
      collapsedLines: s.collapsedLines,
      currentMatch: s.currentMatch,
      revealRowKeys: s.revealRowKeys,
      addedLineId: s.addedLineId,
      showLineHeaders: s.showLineHeaders,
      setColumnOrder: s.setColumnOrder,
      setColumnWidths: s.setColumnWidths,
      filters: s.filters,
      sortRun: s.sortRun,
      setSort: s.setSort,
      setActiveCell: s.setActiveCell,
    })),
  );

  const baseLabels = useGridLabels('dataTable.shotNoun');
  const labels = useMemo(
    () => ({ ...baseLabels, rowNoun: (count: number) => t('dataWorkspace.rowNoun', { count }) }),
    [baseLabels, t],
  );

  // The gutter's issue icon on a shot: Survey opens on it with the resolver.
  const onResolveWarning = useCallback(
    (row: DataRow) => {
      if (row.kind !== 'shot') return;
      nav.openInSurvey(row);
      useUIStore.getState().triggerResolveWarning(row.lineId, row.shotId);
    },
    [nav],
  );

  const { stage, revealed: stageRevealed, canType } = staged;
  // While a new shot is open every column it cannot be saved without is shown,
  // or a row could wait for a reading with no cell to type it in.
  const drafting = useDataWorkspaceStore((s) => s.drafts.length > 0);
  const hasDrafts = useMemo(() => drafting && view.rows.some((r) => r.kind === 'draft'), [drafting, view.rows]);
  const requiredKeys = useMemo(() => {
    const hidden = new Set(hiddenColumns);
    return requiredColumns((key) => !hidden.has(key));
  }, [hiddenColumns]);
  const draftColumns = useMemo(
    () => new Set(hasDrafts ? requiredKeys.filter((key) => hiddenColumns.includes(key)) : []),
    [hasDrafts, requiredKeys, hiddenColumns],
  );

  const gridHidden = useMemo(
    () => hiddenColumns.filter((k) => !view.revealedColumns.has(k) && !draftColumns.has(k) && !stageRevealed.includes(k)),
    [hiddenColumns, view.revealedColumns, draftColumns, stageRevealed],
  );
  const shownColumns = useMemo(
    () => orderColumns(model.columns, columnOrder).filter((c) => !gridHidden.includes(c.key)),
    [model.columns, columnOrder, gridHidden],
  );
  const { widths: fittedWidths, room, overflowing } = useMeasurementWidths({
    containerRef, ctx, shown: shownColumns, dragged: columnWidths, gutterWidth, compact: !!narrow,
  });
  const ordinaryColumns = useMemo(
    () =>
      buildGridColumns(model.columns, {
        t,
        ctx,
        view,
        draftColumns, requiredKeys, stageRevealed, inert: !!stage,
        widths: fittedWidths,
        onCycleKind: editing.cycleKind,
        onOpenCredit: editing.openCreditEditor,
      }),
    [model.columns, t, ctx, view, stageRevealed, stage, draftColumns, requiredKeys, fittedWidths, editing.cycleKind, editing.openCreditEditor],
  );
  const columns = useMemo(() => stage ? stagedColumns(ordinaryColumns, model.columnByKey, stage, ctx, t, canType) : (ordinaryColumns as GridColumn<DataGridRow>[]), [ordinaryColumns, model.columnByKey, stage, ctx, t, canType]);
  const gridHeight = height - (overflowing ? DATA_SCROLL_BAR_HEIGHT : 0);

  const viewRows: readonly DataGridRow[] = stage?.rows ?? view.rows;
  const inserted = stage?.inserted ?? null;
  // Staged append rows have their own labels and leave the survey rail intact.
  const railAt = useCallback(
    (i: number) => railCellAt(view.rows, inserted && i >= inserted.at ? i - inserted.count : i, ctx, view.surveyOrder),
    [view.rows, view.surveyOrder, ctx, inserted],
  );
  const { rowIndexByKey, rowsVersion } = useMemo(() => indexViewRows(viewRows), [viewRows]);
  const collapsed = useMemo(() => new Set(collapsedLines), [collapsedLines]);
  const navRevealed = useMemo(() => new Set(revealRowKeys), [revealRowKeys]);
  const pasteRows = useMemo(() => new Set(pasteRowKeys), [pasteRowKeys]);

  // ── Focus requests + keeping the active row across rebuilds ─────────────
  const lastActive = useRef<ActiveCell | null>(null);
  const activeColumn = useCallback(() => (lastActive.current?.colKey || undefined) as DataColumnKey | undefined, []);
  const entry = useDraftEntry(model, view, containerRef, activeColumn);
  const lastList = useRef<{ view: DataView; rowsVersion: string; filters: FilterState; sort: SortState | null; sortRun: number } | null>(null);
  const [scrollReq, setScrollReq] = useState<GridScrollRequest | null>(null);
  // The columns whole on screen with the grid scrolled to `left`, for picking
  // an active cell that is seen.
  const laidOut = Number.isFinite(room);
  const inViewRef = useRef<(left: number) => DataColumnDef[]>(() => []);
  inViewRef.current = (left) =>
    columnsInView(shownColumns, (c) => columnWidths[c.key] ?? fittedWidths.get(c.key) ?? c.width, room, left);

  // One effect, so a pending focus request always beats the re-anchoring of the
  // previous active cell (entering Data from "Open in Data" / "Back to Data").
  useLayoutEffect(() => {
    // The first commit's effects run before its measured widths are applied.
    // What is in view is not known yet: wait for them (never without a layout).
    if (!laidOut && gridScroller(containerRef.current)?.clientWidth) return;
    const activeKey = useDataWorkspaceStore.getState().activeRowKey;
    const back = lastActive.current ? null : useDataWorkspaceStore.getState().gridReturn;
    // "Back to Data" at the cell that was in view: a plain return, below.
    if (back?.cellInView && focusRequest && !focusRequest.colKey && focusRequest.rowKey === activeKey && rowIndexByKey.has(activeKey)) {
      handledFocusNonce = focusRequest.nonce;
    }
    const last = lastList.current;
    lastList.current = { view, rowsVersion, filters, sort, sortRun };
    const store = useDataWorkspaceStore.getState();
    const ordered = orderColumns(model.columns, columnOrder);
    const shownCols = ordered.filter((c) => !gridHidden.includes(c.key));
    const wantedCol = (lastActive.current?.colKey || store.activeColKey || undefined) as DataColumnKey | undefined;
    const goTo = (idx: number, colKey: DataColumnKey | undefined, request: Pick<GridScrollRequest, 'align' | 'focus' | 'position' | 'edit'>) => {
      const { key } = viewRows[idx]!;
      if (viewRows[idx]?.kind !== 'append') {
        lastActive.current = { key, idx, colKey: colKey ?? '' };
        setActiveCell(key, colKey ?? null);
      }
      setScrollReq({ row: idx, ...(colKey ? { colKey } : {}), ...request, nonce: ++scrollNonce });
    };

    if (focusRequest && handledFocusNonce !== focusRequest.nonce) {
      const targetKey = focusTargetKey(focusRequest.rowKey, viewRows, rowIndexByKey);
      // A line with nothing on screen: drop the request (see focusTargetKey).
      if (targetKey === null) {
        handledFocusNonce = focusRequest.nonce;
        return;
      }
      const idx = rowIndexByKey.get(targetKey);
      if (idx === undefined) {
        // A row that no longer exists: drop the request.
        if (!model.rowByKey.has(targetKey)) {
          handledFocusNonce = focusRequest.nonce;
          return;
        }
        // Hidden by the filters / collapse: reveal it (once), then this effect
        // runs again with the row in the view. Meanwhile, don't re-anchor.
        if (!store.revealRowKeys.includes(targetKey)) {
          const { colKey, align, takeFocus } = focusRequest;
          store.revealAndFocus({
            rowKey: targetKey,
            ...(colKey ? { colKey } : {}),
            ...(align ? { align } : {}),
            ...(takeFocus !== undefined ? { takeFocus } : {}),
          });
        }
        return;
      }
      handledFocusNonce = focusRequest.nonce;
      let colKey = focusRequest.colKey ?? (lastActive.current ? columnOn(viewRows[idx]!, wantedCol, shownCols) : undefined);
      let left: number | undefined;
      if (!colKey && !lastActive.current) {
        // Entering Data on a row, no column asked for: sideways the grid is
        // where it was left, in the column used last if that shows.
        left = back?.left ?? 0;
        const seen = inViewRef.current(left);
        const used = seen.find((c) => c.key === back?.colKey);
        colKey = used?.key ?? initialActiveCell([viewRows[idx]!], seen)?.colKey ?? seen[0]?.key;
      }
      goTo(idx, colKey, {
        ...(left === undefined ? {} : { position: { left } }),
        align: focusRequest.align ?? 'auto',
        // Find navigation while typing sends takeFocus:false - the find box keeps
        // focus; anything else uses the grid's default (focus only when the grid
        // or the body already has it).
        ...(focusRequest.takeFocus === false ? { focus: false } : focusRequest.takeFocus ? { focus: true } : {}),
        ...(focusRequest.edit ? { edit: true } : {}),
      });
      return;
    }

    const sortSet = last !== null && last.sort !== sort;
    // A new sort starts at its first row, in the sorted column: that is what it
    // was asked for, and following the old row can end among the empty cells.
    if (sortSet && sort) {
      if (viewRows[0]) goTo(0, columnOn(viewRows[0], sort.colKey, shownCols), { align: 'top' });
      return;
    }
    const key = store.activeRowKey;
    const idx = key ? rowIndexByKey.get(key) : undefined;
    // A new shot that is stored but not answered yet: its row is where the
    // cursor is, and `draftActions` names it in a moment.
    if (idx === undefined && useDataWorkspaceStore.getState().drafts.some((d) => d.key === key && d.saving)) return;
    const relisted = last !== null && last.rowsVersion !== rowsVersion &&
      (!sameFilters(last.filters, filters) || last.view.applied?.find?.key !== view.applied?.find?.key);

    // After a delete keep the place even when a split gave the tail a new line id.
    const was = lastActive.current;
    if (idx === undefined && key && was?.key === key && !model.rowByKey.has(key)) {
      const lost = parseRowKey(key);
      const replacement = rowInPlaceOf(viewRows, was.idx, lost?.lineId);
      // Undoing a multi-shot append can leave the old index well into the next line.
      const next = lost?.kind === 'shot' && replacement !== null && viewRows[replacement]?.lineId !== lost.lineId
        ? rowBeforeLost(key, was.idx, viewRows) ?? replacement
        : replacement;
      if (next !== null) goTo(next, columnOn(viewRows[next]!, wantedCol, shownCols), { align: 'auto' });
      return;
    }

    // Reapply moves the rows that were out of place: go on from where they stood.
    const reapplied = last !== null && !sortSet && last.sortRun !== sortRun;
    const leaves = (rowKey: string) => reapplied && last.view.editedRows.get(rowKey)?.misplaced === true;
    if (idx === undefined || leaves(key!)) {
      const next = !key || !last || relisted ? null : nextListedRow(
        key, wantedCol, model.columnByKey, last.view.rows,
        (r) => rowIndexByKey.has(r.key) && !leaves(r.key),
        collapsed,
      );
      if (next !== null) {
        const at = rowIndexByKey.get(next)!;
        goTo(at, columnOn(viewRows[at]!, wantedCol, shownCols), { align: 'auto' });
        return;
      }
      // A list the active row is not in starts at its top.
      const col = shownCols.find((c) => c.key === wantedCol);
      const row = col ? viewRows.findIndex((r) => columnFits(col, r)) : -1;
      if (col && row >= 0) {
        goTo(row, col.key, { align: 'top' });
        return;
      }
      // Prefer a cell that fits without scrolling the first readings behind the
      // sticky gutter. In a narrow table this starts on Length instead of Comment.
      const visible = inViewRef.current(0);
      const start = initialActiveCell(viewRows, visible.length ? visible : shownCols, rowsPerPage(gridScroller(containerRef.current)));
      if (start) goTo(start.row, start.colKey, { align: 'top', position: { left: 0 } });
      return;
    }
    const el = gridScroller(containerRef.current);
    if (key && back && el && back.rowsVersion === rowsVersion && shownCols.some((c) => c.key === back.colKey)) {
      // Back in Data: the same cell, and the grid where it was left. A cell that
      // was in view stays in view when the window has shrunk since.
      lastActive.current = { key, idx, colKey: back.colKey };
      setScrollReq({
        row: idx,
        colKey: back.colKey,
        position: { left: back.left, top: back.top },
        align: back.cellInView ? 'auto' : 'none',
        nonce: ++scrollNonce,
      });
      return;
    }
    // Entering Data, or a list the user set anew: the row with what is around
    // it, also when it kept its index (the scroll offset is the old list's).
    const anew = !lastActive.current || relisted || sortSet;
    if (!anew && idx === lastActive.current?.idx) return;
    goTo(idx, columnOn(viewRows[idx]!, wantedCol, shownCols), { align: anew ? 'center' : 'auto' });
  }, [laidOut, view, rowsVersion, filters, sort, sortRun, collapsed, model, focusRequest, viewRows, rowIndexByKey, setActiveCell, columnOrder, columnWidths, gutterWidth, gridHidden]);

  const activeInView = useActiveCellInView(containerRef, lastActive, gutterWidth, room);
  useEffect(() => void activeInView(), [scrollReq, activeInView]);

  // Leaving Data (or the filters emptying it) remembers the column and the
  // scroll position. Nothing to remember once a project reset cleared the row.
  const rowsShown = useRef(rowsVersion);
  rowsShown.current = rowsVersion;
  useLayoutEffect(() => {
    const el = gridScroller(containerRef.current);
    return () => {
      const { activeRowKey, setGridReturn } = useDataWorkspaceStore.getState();
      const active = lastActive.current;
      // Gone again before it chose a cell (a quick switch, StrictMode's extra
      // mount): what was remembered still stands.
      if (!active && activeRowKey) return;
      setGridReturn(
        el && active && active.key === activeRowKey
          ? { colKey: active.colKey, left: el.scrollLeft, top: el.scrollTop, rowsVersion: rowsShown.current, cellInView: activeInView() }
          : null,
      );
    };
  }, [activeInView]);

  const onActiveCellChange = useCallback(
    (rowIndex: number, colKey: string) => {
      const row = viewRows[rowIndex];
      if (!row || row.kind === 'append') return;
      const was = lastActive.current;
      if (row.kind === 'draft' && was?.key === row.key && was.colKey === 'depth_in' && colKey !== 'depth_in') {
        acceptCarriedDepth(row.key);
      }
      lastActive.current = { key: row.key, idx: rowIndex, colKey };
      activeInView();
      setActiveCell(row.key, colKey as DataColumnKey);
    },
    [viewRows, setActiveCell, activeInView],
  );

  // ── Find highlights ────────────────────────────────────────────────────
  const cellMarks = useCallback(
    (row: DataGridRow, _i: number, colKey: string): CellMarks | undefined => {
      const ids = view.matchIndex.get(row.key)?.get(colKey as SearchColKey);
      if (!ids || ids.length === 0) return undefined;
      const ranges = ids.map((i) => [view.matches[i]!.start, view.matches[i]!.end] as const);
      const cur = ids.includes(currentMatch) ? view.matches[currentMatch] : undefined;
      return cur ? { ranges, current: [cur.start, cur.end] } : { ranges };
    },
    [view.matchIndex, view.matches, currentMatch],
  );

  // ── Row look ───────────────────────────────────────────────────────────
  const rowStyle = useCallback(
    (row: DataGridRow): CSSProperties | undefined => {
      const color = row.kind === 'draft' || row.kind === 'append' ? null : tint.colorOf(row);
      return color ? ({ '--sg-row-tint': color } as CSSProperties) : undefined;
    },
    [tint],
  );
  const revealReason = useCallback(
    (row: DataRow): RevealReason => {
      if (view.leftLineIds.has(row.lineId)) return 'left';
      if (navRevealed.has(row.key)) return 'nav';
      if (!view.revealedRowKeys.has(row.key)) return null;
      if (pasteRows.has(row.key)) return 'paste';
      return row.lineId === addedLineId ? 'nav' : 'search';
    },
    [navRevealed, view.revealedRowKeys, pasteRows, addedLineId, view.leftLineIds],
  );
  const rowClassName = useCallback(
    (row: DataGridRow) => {
      let cls = `dw-row dw-row-${row.kind}`;
      if (row.kind === 'append') return cls;
      if (partners.has(row.key)) cls += ' dw-row-partner';
      if (revealReason(row) || view.editedRows.has(row.key)) cls += ' dw-row-revealed';
      if (row.kind === 'draft' && row.first) cls += ' dw-row-draft-first';
      return cls;
    },
    [partners, revealReason, view.editedRows],
  );
  // ── Station links: chips spanning the shown shot-only block ────────────
  const shotSpan = useMemo(
    () => shotBlockSpan(orderColumns(model.columns, columnOrder).map((c) => c.key), new Set(gridHidden)),
    [model.columns, columnOrder, gridHidden],
  );
  const spanCells = useCallback(
    (row: DataGridRow, i: number) => {
      if (row.kind !== 'station' || !shotSpan) return undefined;
      const items = stationLinkItems(ctx, row);
      if (items.length === 0) return undefined;
      return {
        from: shotSpan.from,
        to: shotSpan.to,
        content: <StationLinkChips row={row} items={items} ctx={ctx} nav={nav} marks={cellMarks(row, i, ROW_LINKS_KEY)} />,
      };
    },
    [shotSpan, ctx, nav, cellMarks],
  );

  // A name is unique within its line only. Without header rows the row itself
  // says its line: each row while sorted (the lines are mixed), the first row
  // of each line in survey order.
  const namesItsLine = useCallback(
    (row: DataRow, i: number) => !view.surveyOrder || (!showLineHeaders && viewRows[i - 1]?.lineId !== row.lineId),
    [view.surveyOrder, showLineHeaders, viewRows],
  );
  const cellClassName = useCallback(
    (row: DataGridRow, _i: number, colKey: string) => {
      if (row.kind !== 'draft') return undefined;
      const key = colKey as DataColumnKey;
      if (key === 'depth_in' && showsCarriedDepth(row)) return 'dw-cell-carried';
      return !isBlank(row.draft) && missingColumns(row, requiredKeys).includes(key) ? 'sg-cell-missing' : undefined;
    },
    [requiredKeys],
  );
  const rowLabel = useCallback(
    (row: DataGridRow, i: number) => row.kind === 'append' ? <DraftRowLabel row={row} /> : row.kind === 'draft' ? (
      <DataDraftLabel row={row} rail={railAt(i)} lineName={namesItsLine(row, i) ? (ctx.lineNames.get(row.lineId) ?? null) : null} />
    ) : (
      <DataRowLabel
        row={row}
        ctx={ctx}
        rail={railAt(i)}
        tint={tint.colorOf(row)}
        revealed={revealReason(row)}
        edited={view.editedRows.get(row.key)}
        nav={nav}
        nameMarks={cellMarks(row, i, ROW_NAME_KEY)}
        // No shot-only column shown: the chips have no room, the gutter counts them.
        gutterLinks={row.kind === 'station' && !shotSpan ? stationLinkItems(ctx, row) : null}
        linkMarks={cellMarks(row, i, ROW_LINKS_KEY)}
        issueMarks={cellMarks(row, i, ROW_ISSUES_KEY)}
        onResolveWarning={onResolveWarning}
        withLine={namesItsLine(row, i)}
      />
    ),
    [ctx, railAt, tint, revealReason, view.editedRows, nav, cellMarks, shotSpan, onResolveWarning, namesItsLine],
  );
  // The line the top rows belong to, in the header corner, once its header
  // row has scrolled away (or with headers off). Nothing while sorted: the
  // rows then mix lines.
  const headerCorner = useCallback(
    (firstVisibleRow: number) => {
      if (!view.surveyOrder) return null;
      const row = viewRows[firstVisibleRow];
      if (!row || row.kind === 'line') return null;
      return <DataLineCorner lineId={row.lineId} ctx={ctx} />;
    },
    [view.surveyOrder, viewRows, ctx],
  );
  const groupRowContent = useCallback(
    (row: DataGridRow) =>
      row.kind === 'line' ? (
        <DataLineHeader
          lineId={row.lineId}
          ctx={ctx}
          stats={model.lineStats.get(row.lineId)}
          collapsed={collapsed.has(row.lineId)}
          nav={nav}
        />
      ) : undefined,
    [ctx, model.lineStats, collapsed, nav],
  );

  // ── Map hover <-> row hover ──────────────────────────────────────────────
  const onRowHover = useCallback(
    (rowIndex: number | null) => {
      const row = rowIndex === null ? undefined : viewRows[rowIndex];
      const ui = useUIStore.getState();
      ui.setHoveredShot(row?.kind === 'shot' ? { lineId: row.lineId, shotId: row.shotId } : null);
      ui.setHoveredStation(row?.kind === 'station' ? { line_id: row.lineId, station_index: row.stationIndex } : null);
    },
    [viewRows],
  );
  useEffect(
    () => () => {
      useUIStore.getState().setHoveredShot(null);
      useUIStore.getState().setHoveredStation(null);
    },
    [],
  );

  // ── Context menus ──────────────────────────────────────────────────────
  const selRef = useRef<GridSelectionInfo | null>(null);
  const extraContextMenuItems = useCallback(
    ({ fromRow, toRow }: { fromRow: number; toRow: number }) =>
      dataMenuItems(fromRow, toRow, { t, model, view, nav, insert: entry.insert, select: () => {
        const colKey = selRef.current?.activeColKey;
        if (colKey) onActiveCellChange(fromRow, colKey);
      } }),
    [t, model, view, nav, entry.insert, onActiveCellChange],
  );

  // ── Deleting rows ──────────────────────────────────────────────────────
  const describeRowDelete = useCallback(
    (from: number, to: number) => {
      if (from === to && view.rows[from]?.kind === 'draft') return { label: t('dataWorkspace.menu.discardDraft') };
      const row = dataRowDelete(view.rows.slice(from, to + 1), ctx);
      const blocked = ctx.editingBlocked ? editingBlockedNoticeNow() : null;
      return { ...row, ...(blocked === null ? {} : { refusal: blocked }), asks: true };
    },
    [view.rows, ctx, t],
  );
  const onRowDeleteRefused = useCallback((reason: string) => {
    if (!notifyIfEditingBlocked()) useUIStore.getState().showToast(reason, TOAST_KEYS.DATA_TABLE_DELETE, 'info');
  }, []);
  // Never deletes here: a dialog asks first, so the selection stays.
  const onDeleteRows = useCallback(
    (from: number, to: number) => {
      const rows = view.rows.slice(from, to + 1);
      if (rows.length === 1 && rows[0]?.kind === 'draft') {
        discardDraft(rows[0].key);
        return false;
      }
      const row = dataRowDelete(rows, ctx);
      if ('request' in row && !notifyIfEditingBlocked()) {
        // The place to come back to once the rows are gone (`rowInPlaceOf`),
        // also when they were picked by a right-click.
        const goes = Math.max(0, rows.findIndex((r) => r.kind === 'shot'));
        lastActive.current = { key: rows[goes]!.key, idx: from + goes, colKey: lastActive.current?.colKey ?? '' };
        setActiveCell(rows[goes]!.key, (lastActive.current.colKey || null) as DataColumnKey | null);
        setSource('data-table');
        useUIStore.getState().openDialog(row.request.dialog, row.request.data);
      }
      return false;
    },
    [view.rows, ctx, setActiveCell],
  );

  const [headerMenu, setHeaderMenu] = useState<HeaderMenuState | null>(null);
  const closeHeaderMenu = useCallback(() => setHeaderMenu(null), []);

  // ── Selection summary ─────────────────────────────────────────────────
  const { active: stageActive } = staged;
  const staging = stage !== null;
  const summaryFrame = useRef<number | null>(null);
  const summarized = useRef<SelectionRect | null>(null);
  const cancelSummaryFrame = useCallback(() => {
    if (summaryFrame.current !== null) cancelAnimationFrame(summaryFrame.current);
    summaryFrame.current = null;
  }, []);
  const updateSummary = useCallback(() => {
    const sel = selRef.current;
    // Staged values are not data yet.
    if (!sel || staging || sel.rows * sel.cols <= 1) {
      cancelSummaryFrame();
      summarized.current = null;
      onSelectionSummary(null);
      return;
    }
    if (sameSelectionRect(summarized.current, sel.rect)) return cancelSummaryFrame();
    if (summaryFrame.current !== null) return;
    // A drag can cross several ranges before paint. Read the latest one.
    summaryFrame.current = requestAnimationFrame(() => {
      summaryFrame.current = null;
      const { rect, rows, cols } = selRef.current!;
      summarized.current = rect;
      onSelectionSummary(summarizeSelection(view.rows, rect, model.columnByKey, ctx, rows * cols));
    });
  }, [staging, view.rows, model.columnByKey, ctx, onSelectionSummary, cancelSummaryFrame]);

  // Edits can change the values under a stationary selection.
  useEffect(() => {
    updateSummary();
    return () => {
      cancelSummaryFrame();
      summarized.current = null;
    };
  }, [updateSummary, cancelSummaryFrame]);
  useEffect(() => () => onSelectionSummary(null), [onSelectionSummary]);

  // A right-click moves the active cell without the grid reporting it as such;
  // the row it opens the menu for is the active row all the same (Alt+M, the
  // map and the Sections panel go by it).
  const rightClicked = useRef(false);
  const onSelectionChange = useCallback(
    (sel: GridSelectionInfo) => {
      selRef.current = sel;
      if (rightClicked.current) {
        rightClicked.current = false;
        if (sel.activeColKey) onActiveCellChange(sel.activeRow, sel.activeColKey);
      }
      const activeRow = viewRows[sel.activeRow];
      stageActive.current = activeRow ? { rowKey: activeRow.key, colKey: sel.activeColKey } : null;
      updateSummary();
    },
    [viewRows, stageActive, onActiveCellChange, updateSummary],
  );

  const { hold } = staged;
  const recordPolicy = useMemo(() => {
    const warn = (message: string) => useUIStore.getState().showToast(message, TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    return {
      group: (row: DataGridRow) => row.kind === 'draft' ? row.key : row.lineId,
      overflow: (paste: PasteOverflow) => {
        if (viewRows[paste.startRow]?.kind === 'draft') warn(t('dataWorkspace.draft.oneRow'));
        else if (viewRows[paste.startRow]?.kind === 'append') warn(t('dataWorkspace.staged.draftOverflow'));
        else hold(paste);
      },
      tooWide: () => warn(t('dataWorkspace.tooWide')),
      // A reading taken out of a new shot is only missing again.
      required: () => {
        if (!staging) warn(t('dataWorkspace.required'));
      },
    };
  }, [t, viewRows, hold, staging]);

  // ── A staged paste ──────────────────────────────────────────────────────
  const { paste, cancel, proceed, advance, type, commitEditor } = staged;
  const gridStaging = useMemo<GridStaging<DataGridRow> | null>(
    () =>
      stage && paste
        ? {
            cell: (row, _i, colKey) => stagedCellLook(stage.cells.get(stageKey(row.key, colKey)), t),
            fenceAfterRow: stage.fenceAfterRow,
            inserted: stage.inserted,
            reveal: { row: stage.revealRow, nonce: paste.nonce },
            commitEditor,
            release: cancel,
            enter: ({ row, colKey }, corrected) => {
              const next = corrected ? advance({ rowKey: viewRows[row]!.key, colKey }) : proceed();
              const at = next ? rowIndexByKey.get(next.rowKey) : undefined;
              return next && at !== undefined ? { row: at, colKey: next.colKey } : null;
            },
          }
        : null,
    [stage, paste, t, cancel, proceed, advance, commitEditor, viewRows, rowIndexByKey],
  );
  const typeStaged = useCallback(
    (edits: readonly CellEdit[]) =>
      type(
        edits.flatMap(({ row, colKey, value }) => {
          const target = viewRows[row];
          return target ? [{ rowKey: target.key, colKey: colKey as DataColumnKey, value }] : [];
        }),
      ),
    [type, viewRows],
  );
  const onKeyDownCapture = (event: KeyboardEvent<HTMLElement>) => {
    editing.onKeyDownCapture(event);
    if (staging && !event.isPropagationStopped()) {
      onStagedPasteKey(event, staged, viewRows[rowIndexByKey.get(stageActive.current?.rowKey ?? '') ?? -1]);
    }
  };

  const heldPaste = useHeldPaste(DATA_PASTE_ID, () => t('grid.held.waitingData'));
  const heldRowIdAt = useCallback((i: number) => heldRowId(ctx.data, viewRows[i]!), [ctx.data, viewRows]);
  const describePaste = useCallback(
    (from: number, to: number) => {
      const [first, last] = [viewRows[from], viewRows[to]];
      if (!first || !last) return null;
      const line = currentProse().line(first.lineId);
      const names = { line, from: rowProse(first), to: rowProse(last) };
      return <Prose text={t(first === last ? 'dataWorkspace.pasteWhereOne' : 'dataWorkspace.pasteWhere', names)} />;
    },
    [viewRows, t],
  );

  const onCellsKept = useKeptCellsToast();
  // A key on a cell that takes no edit. The read-only banner says it for a whole
  // blocked workspace (a read-only file has its own notice); only a frozen
  // reading looks like any other cell the user could correct.
  const onLockedEdit = useCallback(
    ({ row: index, colKey }: CellCoord) => {
      const row = view.rows[index];
      if (!isEntityRow(row)) return;
      const reason = model.columnByKey.get(colKey as DataColumnKey)?.lockReason(row, ctx);
      if (reason === 'blocked') notifyIfFileReadOnly();
      if (reason === 'frozen') useUIStore.getState().showToast(t('dataTable.frozen'), TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    },
    [view.rows, model.columnByKey, ctx, recordPolicy, t],
  );

  return (
    <GridFrame
      ref={containerRef}
      id={DATA_GRID_PREFIX} className="dw-grid h-full w-full"
      onKeyDownCapture={(e) => {
        entry.onKeyDownCapture(e);
        if (!e.isPropagationStopped()) onKeyDownCapture(e);
      }}
      onKeyDown={entry.onKeyDown}
      onContextMenuCapture={() => {
        rightClicked.current = true;
      }}
    >
      {editing.creditEditor}
      <SpreadsheetGrid<DataGridRow>
        columns={columns}
        rows={viewRows as DataGridRow[]}
        staging={gridStaging}
        rowKey={rowKey}
        rowTestId={rowTestId}
        cellTestId={cellTestId}
        testIdPrefix={DATA_GRID_PREFIX}
        locale={ctx.locale}
        height={gridHeight}
        {...(staging ? {} : { describeRowDelete, onRowDeleteRefused, onDeleteRows })}
        onEdit={(row, colKey, value) => {
          if (staging) return typeStaged([{ row, colKey, value }]);
          const [stored] = entry.takeEdits([{ row, colKey, value }]);
          return stored && editing.onEdit(stored.row, stored.colKey, stored.value);
        }}
        onBatchEdit={staging ? typeStaged : (edits) => editing.onBatchEdit(entry.takeEdits(edits))}
        onClearMissing={staging ? (row, colKey) => typeStaged([{ row, colKey, value: undefined }]) : entry.onClearMissing}
        {...(staging ? {} : { entry: entry.flow })}
        recordPolicy={recordPolicy}
        isDraftRow={isDraftRow}
        onCellsKept={onCellsKept}
        onLockedEdit={onLockedEdit}
        pastePreview={{ ...heldPaste, describe: describePaste, rowId: heldRowIdAt }}
        onPasteReport={editing.onPasteReport}
        onActiveCellChange={onActiveCellChange}
        onRowHover={onRowHover}
        onSelectionChange={onSelectionChange}
        rowLabel={rowLabel}
        gutterWidth={gutterWidth}
        labels={labels}
        hiddenColumns={gridHidden}
        columnOrder={columnOrder}
        // The grid applies the constraint to a drag already; again here, so the
        // store never holds a shot-only block split in two.
        constrainColumnOrder={constrainDataColumnOrder}
        onColumnOrderChange={(order) => setColumnOrder(constrainDataColumnOrder(order as DataColumnKey[]))}
        columnWidths={columnWidths}
        onColumnWidthsChange={setColumnWidths}
        sort={sort}
        onSortChange={(colKey, dir) => setSort(dir ? { colKey: colKey as DataColumnKey, dir } : null)}
        cellMarks={cellMarks}
        rowStyle={rowStyle}
        rowClassName={rowClassName}
        cellClassName={cellClassName}
        rowsVersion={rowsVersion}
        groupRowContent={groupRowContent}
        spanCells={spanCells}
        groupContentStart="gutter"
        groupContentInset={GUTTER_RAIL_LANE}
        headerCorner={headerCorner}
        scrollTo={scrollReq}
        extraContextMenuItems={extraContextMenuItems}
        onHeaderContextMenu={(colKey, pos) => setHeaderMenu({ ...pos, colKey: colKey as DataColumnKey })}
      />
      {overflowing && <DataScrollBar containerRef={containerRef} />}
      {headerMenu && (
        <DataHeaderMenu
          menu={headerMenu}
          def={model.columnByKey.get(headerMenu.colKey)}
          revealed={view.revealedColumns.has(headerMenu.colKey)}
          onClose={closeHeaderMenu}
          anchorScope={containerRef}
        />
      )}
    </GridFrame>
  );
}

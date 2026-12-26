/**
 * The Data workspace's SpreadsheetGrid, wired: column defs -> grid columns,
 * visibility (+ columns revealed by search), order / widths / sort from the
 * store, find highlights, row tints, the rail gutter, line header bands,
 * the line named in the header corner once its header scrolls away,
 * focus requests (scrollTo) and keeping the active row across rebuilds,
 * a station's link chips spanning the shown shot-only columns (or counted in
 * the gutter when none is shown), context-menu actions, the header menu, and
 * the selection summary.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { SpreadsheetGrid } from '../common/SpreadsheetGrid';
import type { CellMarks, GridExtraMenuItem, GridScrollRequest } from '../common/SpreadsheetGrid/types';
import { editingBlockedNoticeNow, notifyIfEditingBlocked } from '../../hooks/useEditingBlocked';
import { useGridLabels } from '../../hooks/useGridLabels';
import { currentProse } from '../../hooks/useProse';
import { useUIStore } from '../../store/uiStore';
import { setSource } from '../../utils/telemetry';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { useDataWorkspaceStore } from './store';
import { ROW_ISSUES_KEY, ROW_LINKS_KEY, ROW_NAME_KEY, type DataColumnDef, type DataColumnKey, type DataRow, type DataView, type SearchColKey } from './types';
import type { DataWorkspaceModel } from './useDataWorkspaceModel';
import type { DataEditing } from './useDataEditing';
import type { DataNav } from './useDataNavigation';
import type { DataTint } from './useDataTint';
import { buildGridColumns } from './dataGridColumns';
import { buildRail } from './model/links';
import { stationLinkItems } from './model/linkItems';
import { constrainDataColumnOrder, shotBlockSpan } from './model/columnGroups';
import { StationLinkChips } from './StationLinkChips';
import { orderColumns } from './model/search';
import { isEntityRow, parseRowKey, lineRowKey } from './model/rows';
import { dataRowDelete } from './model/rowDelete';
import { DataRowLabel, DATA_GUTTER_WIDTH, GUTTER_RAIL_LANE, type RevealReason } from './DataRowLabel';
import { DataLineCorner, DataLineHeader } from './DataLineHeader';
import { DataHeaderMenu, type HeaderMenuState } from './DataHeaderMenu';
import { dataCellTestId, dataRowTestId } from './dataTestIds';
import { selectionRectFromDom, summarizeSelection, type GridSelectionInfo, type SelectionSummary } from './selectionSummary';

export const DATA_GRID_PREFIX = 'data-grid';

/**
 * Where the active cell starts on a first entry (nothing remembered): the first
 * station / shot row - never a line header band - in the first shown column
 * that applies to that row's kind, so the cell means something (Comment on a
 * station, as Depth is hidden by default; Length on a shot), never a blank
 * cell. When no shown column applies to that kind (Comment hidden too), the
 * first row of the other kind that has one. null when there is no entity row.
 */
export function initialActiveCell(
  rows: readonly DataRow[],
  orderedColumns: readonly Pick<DataColumnDef, 'key' | 'appliesTo'>[],
  hidden: readonly DataColumnKey[],
): { row: number; colKey: DataColumnKey | undefined } | null {
  const first = rows.findIndex(isEntityRow);
  if (first < 0) return null;
  const hiddenSet = new Set(hidden);
  const shown = orderedColumns.filter((c) => !hiddenSet.has(c.key));
  const pickFor = (kind: DataRow['kind']) => shown.find((c) => c.appliesTo === 'both' || c.appliesTo === kind)?.key;
  const firstKind = rows[first]!.kind;
  const own = pickFor(firstKind);
  if (own !== undefined) return { row: first, colKey: own };
  const other = rows.findIndex((r) => isEntityRow(r) && r.kind !== firstKind);
  const otherCol = other >= 0 ? pickFor(rows[other]!.kind) : undefined;
  if (otherCol !== undefined) return { row: other, colKey: otherCol };
  return { row: first, colKey: shown[0]?.key };
}

/** FNV-1a over the row keys: changes whenever the rows or their order do. */
export function rowsVersionOf(rows: readonly DataRow[]): string {
  let h = 0x811c9dc5;
  for (const r of rows) {
    const k = r.key;
    for (let i = 0; i < k.length; i++) {
      h ^= k.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0x7c;
  }
  return `${rows.length}:${(h >>> 0).toString(36)}`;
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
  rows: readonly DataRow[],
  rowIndexByKey: ReadonlyMap<string, number>,
): string | null {
  if (rowIndexByKey.has(rowKey)) return rowKey;
  const parsed = parseRowKey(rowKey);
  if (parsed?.kind !== 'line') return rowKey;
  return rows.find((r) => r.lineId === parsed.lineId)?.key ?? null;
}

/**
 * The row that stands where a deleted one stood, so the table stays where the
 * user was: the row now at its place, or the one before it when the place has
 * gone to the next line. `index` is where the deleted row was.
 */
export function rowInPlaceOf(rows: readonly DataRow[], index: number, lineId: number | undefined): number | null {
  if (rows.length === 0) return null;
  const at = Math.min(index, rows.length - 1);
  return rows[at]!.lineId !== lineId && at > 0 && rows[at - 1]!.lineId === lineId ? at - 1 : at;
}

/** A row named in a toast's sentence, with its line. */
function rowProse(row: DataRow): string {
  const prose = currentProse();
  if (row.kind === 'line') return prose.line(row.lineId);
  if (row.kind === 'shot') return prose.shotAt(row.lineId, row.shotIndex, true);
  return prose.station({ line_id: row.lineId, station_index: row.stationIndex }, true);
}

let scrollNonce = 0;
/** The last store focus request acted on. Module-level, not per mount: the
 *  request stays in the store, and a remount (leaving and re-entering Data)
 *  must not replay it. */
let handledFocusNonce: number | null = null;

interface Props {
  model: DataWorkspaceModel;
  view: DataView;
  height: number;
  narrow?: boolean;
  nav: DataNav;
  editing: DataEditing;
  tint: DataTint;
  partners: ReadonlySet<string>;
  onSelectionSummary: (summary: SelectionSummary | null) => void;
}

export function DataGrid({ model, view, height, narrow, nav, editing, tint, partners, onSelectionSummary }: Props) {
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
    showLineHeaders,
    setColumnOrder,
    setColumnWidths,
    setSort,
    setActiveRowKey,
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
      showLineHeaders: s.showLineHeaders,
      setColumnOrder: s.setColumnOrder,
      setColumnWidths: s.setColumnWidths,
      setSort: s.setSort,
      setActiveRowKey: s.setActiveRowKey,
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

  const columns = useMemo(
    () =>
      buildGridColumns(model.columns, {
        t,
        ctx,
        view,
        onCycleKind: editing.cycleKind,
        onOpenCredit: editing.openCreditEditor,
      }),
    [model.columns, t, ctx, view, editing.cycleKind, editing.openCreditEditor],
  );

  const gridHidden = useMemo(
    () => hiddenColumns.filter((k) => !view.revealedColumns.has(k)),
    [hiddenColumns, view.revealedColumns],
  );

  const rail = useMemo(() => buildRail(view.rows, ctx, view.surveyOrder), [view.rows, view.surveyOrder, ctx]);
  const viewRows = view.rows;
  const rowIndexByKey = useMemo(() => new Map(viewRows.map((r, i) => [r.key, i])), [viewRows]);
  const rowsVersion = useMemo(() => rowsVersionOf(view.rows), [view.rows]);
  const collapsed = useMemo(() => new Set(collapsedLines), [collapsedLines]);
  const navRevealed = useMemo(() => new Set(revealRowKeys), [revealRowKeys]);

  // ── Focus requests + keeping the active row across rebuilds ─────────────
  const lastActive = useRef<{ key: string; idx: number; colKey: string } | null>(null);
  const previousSort = useRef(sort);
  const [scrollReq, setScrollReq] = useState<GridScrollRequest | null>(null);

  // One effect, so a pending focus request always beats the re-anchoring of the
  // previous active row (entering Data from "Open in Data" / "Back to Data").
  useEffect(() => {
    const sortChanged = previousSort.current !== sort;
    previousSort.current = sort;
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
        const store = useDataWorkspaceStore.getState();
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
      const colKey = focusRequest.colKey ?? lastActive.current?.colKey;
      lastActive.current = { key: targetKey, idx, colKey: colKey ?? '' };
      setActiveRowKey(targetKey);
      setScrollReq({
        row: idx,
        ...(colKey ? { colKey } : {}),
        align: focusRequest.align ?? 'auto',
        // Find navigation while typing sends takeFocus:false - the find box keeps
        // focus; anything else uses the grid's default (focus only when the grid
        // or the body already has it).
        ...(focusRequest.takeFocus === false ? { focus: false } : focusRequest.takeFocus ? { focus: true } : {}),
        nonce: ++scrollNonce,
      });
      return;
    }
    // Keep the active row across rebuilds (filters, sort, data refresh) by key.
    const key = useDataWorkspaceStore.getState().activeRowKey;
    const idx = key ? rowIndexByKey.get(key) : undefined;
    const active = idx === undefined ? undefined : viewRows[idx];
    // The active row is gone from the survey, not just from the view.
    const was = lastActive.current;
    if (key && was?.key === key && !model.rowByKey.has(key)) {
      const next = rowInPlaceOf(viewRows, was.idx, parseRowKey(key)?.lineId);
      if (next === null) return;
      const { colKey } = was;
      lastActive.current = { key: viewRows[next]!.key, idx: next, colKey };
      setActiveRowKey(viewRows[next]!.key);
      setScrollReq({ row: next, ...(colKey ? { colKey } : {}), align: 'auto', nonce: ++scrollNonce });
      return;
    }
    const appliesTo = sort && model.columnByKey.get(sort.colKey)?.appliesTo;
    // A station has no length, for example. Following it on a new length sort
    // would scroll past every shot to the block of blank cells at the end.
    if (idx === undefined || (sortChanged && appliesTo && appliesTo !== 'both' && appliesTo !== active?.kind)) {
      // Prefer a cell that fits without scrolling the first readings behind the
      // sticky gutter. In a narrow table this starts on Length instead of Comment.
      const ordered = orderColumns(model.columns, columnOrder);
      const width = containerRef.current?.querySelector('[role="grid"]')?.clientWidth;
      let right = gutterWidth;
      const visible = ordered.filter((col) => {
        if (gridHidden.includes(col.key)) return false;
        right += columnWidths[col.key] ?? col.width;
        return !width || right <= width;
      });
      const fit = initialActiveCell(viewRows, visible, []);
      const start = fit && isEntityRow(viewRows[fit.row]) && visible.some((col) =>
        col.appliesTo === 'both' || col.appliesTo === viewRows[fit.row]!.kind)
        ? fit : initialActiveCell(viewRows, ordered, gridHidden);
      if (!start) return;
      const startKey = viewRows[start.row]!.key;
      lastActive.current = { key: startKey, idx: start.row, colKey: start.colKey ?? '' };
      setActiveRowKey(startKey);
      setScrollReq({ row: start.row, ...(start.colKey ? { colKey: start.colKey } : {}), align: 'auto', nonce: ++scrollNonce });
      return;
    }
    if (!key || idx === lastActive.current?.idx) return;
    const colKey = lastActive.current?.colKey || undefined;
    // First mount (entering Data): bring the remembered row to the middle.
    const align = lastActive.current ? 'auto' : 'center';
    lastActive.current = { key, idx, colKey: colKey ?? '' };
    setScrollReq({ row: idx, ...(colKey ? { colKey } : {}), align, nonce: ++scrollNonce });
  }, [sort, model.columnByKey, focusRequest, viewRows, rowIndexByKey, setActiveRowKey, model.rowByKey, model.columns, columnOrder, columnWidths, gutterWidth, gridHidden]);

  const onActiveCellChange = useCallback(
    (rowIndex: number, colKey: string) => {
      const row = view.rows[rowIndex];
      if (!row) return;
      lastActive.current = { key: row.key, idx: rowIndex, colKey };
      setActiveRowKey(row.key);
    },
    [view.rows, setActiveRowKey],
  );

  // ── Find highlights ────────────────────────────────────────────────────
  const cellMarks = useCallback(
    (row: DataRow, _i: number, colKey: string): CellMarks | undefined => {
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
    (row: DataRow): CSSProperties | undefined => {
      const color = tint.colorOf(row);
      return color ? ({ '--sg-row-tint': color } as CSSProperties) : undefined;
    },
    [tint],
  );
  const revealReason = useCallback(
    (row: DataRow): RevealReason => (navRevealed.has(row.key) ? 'nav' : view.revealedRowKeys.has(row.key) ? 'search' : null),
    [navRevealed, view.revealedRowKeys],
  );
  const rowClassName = useCallback(
    (row: DataRow) => {
      let cls = `dw-row dw-row-${row.kind}`;
      if (partners.has(row.key)) cls += ' dw-row-partner';
      if (revealReason(row)) cls += ' dw-row-revealed';
      return cls;
    },
    [partners, revealReason],
  );
  // ── Station links: chips spanning the shown shot-only block ────────────
  const shotSpan = useMemo(
    () => shotBlockSpan(orderColumns(model.columns, columnOrder).map((c) => c.key), new Set(gridHidden)),
    [model.columns, columnOrder, gridHidden],
  );
  const spanCells = useCallback(
    (row: DataRow, i: number) => {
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
  const rowLabel = useCallback(
    (row: DataRow, i: number) => (
      <DataRowLabel
        row={row}
        ctx={ctx}
        rail={rail?.[i] ?? null}
        tint={tint.colorOf(row)}
        revealed={revealReason(row)}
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
    [ctx, rail, tint, revealReason, nav, cellMarks, shotSpan, onResolveWarning, namesItsLine],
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
    (row: DataRow) =>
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
      const row = rowIndex === null ? undefined : view.rows[rowIndex];
      const ui = useUIStore.getState();
      ui.setHoveredShot(row?.kind === 'shot' ? { lineId: row.lineId, shotId: row.shotId } : null);
      ui.setHoveredStation(row?.kind === 'station' ? { line_id: row.lineId, station_index: row.stationIndex } : null);
    },
    [view.rows],
  );
  useEffect(
    () => () => {
      useUIStore.getState().setHoveredShot(null);
      useUIStore.getState().setHoveredStation(null);
    },
    [],
  );

  // ── Context menus ──────────────────────────────────────────────────────
  const extraContextMenuItems = useCallback(
    ({ fromRow, toRow }: { fromRow: number; toRow: number }): GridExtraMenuItem[] => {
      const row = view.rows[fromRow];
      if (!row) return [];
      const range = view.rows.slice(fromRow, toRow + 1);
      const isCollapsed = collapsed.has(row.lineId);
      // Collapse works only in survey order with the line's header in the
      // model (model/view.ts); anywhere else the toggle would do nothing now
      // and surprise later, so it is not offered.
      const canCollapse = view.surveyOrder && model.rowByKey.has(lineRowKey(row.lineId));
      const items: GridExtraMenuItem[] = [
        { label: t('dataWorkspace.menu.showOnMap'), onClick: () => nav.showOnMap(row), testId: 'data-ctx-show-on-map', separatorBefore: true },
        { label: t('dataWorkspace.menu.openInSurvey'), onClick: () => nav.openInSurvey(row), testId: 'data-ctx-open-in-survey' },
        { label: t('dataWorkspace.menu.copyRowName'), onClick: () => nav.copyRowNames(range), testId: 'data-ctx-copy-row-name' },
        {
          label: t('dataWorkspace.menu.filterToLine'),
          onClick: () => nav.filterToLine(row.lineId),
          testId: 'data-ctx-filter-line',
          separatorBefore: true,
        },
      ];
      if (canCollapse) {
        items.push({
          label: t(isCollapsed ? 'dataWorkspace.menu.expandLine' : 'dataWorkspace.menu.collapseLine'),
          onClick: () => useDataWorkspaceStore.getState().toggleLineCollapsed(row.lineId),
          testId: 'data-ctx-toggle-line',
        });
      }
      return items;
    },
    [view.rows, view.surveyOrder, model.rowByKey, collapsed, nav, t],
  );

  // ── Deleting rows ──────────────────────────────────────────────────────
  const describeRowDelete = useCallback(
    (from: number, to: number) => {
      const row = dataRowDelete(view.rows.slice(from, to + 1), ctx);
      const blocked = ctx.editingBlocked ? editingBlockedNoticeNow() : null;
      return { ...row, ...(blocked === null ? {} : { refusal: blocked }), asks: true };
    },
    [view.rows, ctx],
  );
  const onRowDeleteRefused = useCallback((reason: string) => {
    if (!notifyIfEditingBlocked()) useUIStore.getState().showToast(reason, TOAST_KEYS.DATA_TABLE_DELETE, 'info');
  }, []);
  // Never deletes here: a dialog asks first, so the selection stays.
  const onDeleteRows = useCallback(
    (from: number, to: number) => {
      const rows = view.rows.slice(from, to + 1);
      const row = dataRowDelete(rows, ctx);
      if ('request' in row && !notifyIfEditingBlocked()) {
        // The place to come back to once the rows are gone (`rowInPlaceOf`),
        // also when they were picked by a right-click.
        const goes = Math.max(0, rows.findIndex((r) => r.kind === 'shot'));
        lastActive.current = { key: rows[goes]!.key, idx: from + goes, colKey: lastActive.current?.colKey ?? '' };
        setActiveRowKey(rows[goes]!.key);
        setSource('data-table');
        useUIStore.getState().openDialog(row.request.dialog, row.request.data);
      }
      return false;
    },
    [view.rows, ctx, setActiveRowKey],
  );

  const [headerMenu, setHeaderMenu] = useState<HeaderMenuState | null>(null);
  const closeHeaderMenu = useCallback(() => setHeaderMenu(null), []);

  // ── Selection summary ─────────────────────────────────────────────────
  const selRef = useRef<GridSelectionInfo | null>(null);
  const onSelectionChange = useCallback(
    (sel: GridSelectionInfo) => {
      selRef.current = sel;
      const cells = sel.rows * sel.cols;
      if (cells <= 1) {
        onSelectionSummary(null);
        return;
      }
      // Read the marks after the grid has painted them.
      requestAnimationFrame(() => {
        if (selRef.current !== sel) return;
        const rect = selectionRectFromDom(containerRef.current, DATA_GRID_PREFIX, sel, view.rows.length);
        onSelectionSummary(summarizeSelection(view.rows, rect, model.columnByKey, ctx, cells));
      });
    },
    [onSelectionSummary, view.rows, model.columnByKey, ctx],
  );

  const recordPolicy = useMemo(() => {
    const warn = (message: string) => useUIStore.getState().showToast(message, 'data-record-warning', 'warning');
    return {
      group: (row: DataRow) => row.lineId,
      overflow: (row: DataRow, count: number) => warn(t(count ? 'dataWorkspace.overflow' : 'dataWorkspace.tooWide', {
        line: currentProse().line(row.lineId), count,
      })),
      required: () => warn(t('dataWorkspace.required')),
      invalid: (row: DataRow, key: string, reason: string | null, locked: boolean) => {
        warn(t('dataWorkspace.rejected', {
          row: t(`dataWorkspace.rejectedRow.${row.kind}`, { name: rowProse(row) }),
          column: t(`dataWorkspace.headers.${key}`),
          reason: reason ?? t(locked ? 'dataWorkspace.lockedTarget' : 'dataWorkspace.invalidValue'),
        }));
      },
    };
  }, [t]);

  return (
    <div ref={containerRef} className="h-full w-full" onKeyDownCapture={editing.onKeyDownCapture}>
      {editing.creditEditor}
      <SpreadsheetGrid<DataRow>
        columns={columns}
        rows={view.rows}
        rowKey={(r) => r.key}
        rowTestId={dataRowTestId}
        cellTestId={(r, _i, colKey) => (isEntityRow(r) ? dataCellTestId(r, colKey) : undefined)}
        testIdPrefix={DATA_GRID_PREFIX}
        locale={ctx.locale}
        height={height}
        describeRowDelete={describeRowDelete}
        onRowDeleteRefused={onRowDeleteRefused}
        onDeleteRows={onDeleteRows}
        onEdit={editing.onEdit}
        onBatchEdit={editing.onBatchEdit}
        recordPolicy={recordPolicy}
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
      {headerMenu && (
        <DataHeaderMenu
          menu={headerMenu}
          def={model.columnByKey.get(headerMenu.colKey)}
          revealed={view.revealedColumns.has(headerMenu.colKey)}
          onClose={closeHeaderMenu}
          anchorScope={containerRef}
        />
      )}
    </div>
  );
}

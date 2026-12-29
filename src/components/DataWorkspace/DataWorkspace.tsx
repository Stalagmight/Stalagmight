/**
 * The Data workspace: one spreadsheet with every line's stations and shots
 * interleaved in survey order, shown when `appMode === 'data'`.
 *
 * The shell builds the model (rows, column logic, ctx) and the view (filters,
 * collapse, search, sort - `buildDataView`), provides both to its children
 * (toolbar, sort bar, map pane header) through DataModelContext /
 * DataViewContext, and lays out: toolbar, sort bar, read-only banner, the grid
 * (sized to its body by a ResizeObserver), the notice row and the status bar;
 * toasts float above those two. Workspace-local shortcuts: Alt+M shows the
 * active row on the map, Alt+S opens it in Survey.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { createStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../store/projectStore';
import { useEditingBlocked } from '../../hooks/useEditingBlocked';
import { useToastClearance } from '../../hooks/useToastClearance';
import { DataModelContext, DataViewContext } from './DataModelContext';
import { useDataWorkspaceStore } from './store';
import { buildDataView, matchingSearch, type DataViewInput } from './model/view';
import { withDrafts } from './model/drafts';
import { dropLostDrafts } from './draftActions';
import { useSteadyRows } from './useSteadyRows';
import { DataDraftBar } from './DataDraftBar';
import { filtersActive } from './model/filter';
import { isTypingTarget } from './isTypingTarget';
import type { DataView } from './types';
import { useDataWorkspaceModel } from './useDataWorkspaceModel';
import { DataNavContext, useDataNavigation } from './useDataNavigation';
import { useDataEditing } from './useDataEditing';
import { useStagedPaste } from './useStagedPaste';
import { DataTintContext, useDataTint } from './useDataTint';
import { DataWorkspaceToolbar } from './DataWorkspaceToolbar';
import { DataEmptyProject } from './DataEmptyProject';
import { DataSortBar } from './DataSortBar';
import { DataPasteBar } from './DataPasteBar';
import { DataReadOnlyBanner } from './DataReadOnlyBanner';
import { DataNotices } from './DataNotices';
import { DataStatusBar } from './DataStatusBar';
import { DataGrid } from './DataGrid';
import { unmatchedText } from './editedRows';
import { keepKeyboardInData } from './keepKeyboard';
import type { SelectionSummary } from './selectionSummary';
import { pastePreviewRowIds } from '../common/SpreadsheetGrid/pastePreview';
import { DATA_PASTE_ID, heldPaste, usePastePreviewStore } from '../../store/pastePreviewStore';
import { heldRowId } from './model/rows';
import './DataWorkspace.css';
import './projectReset';

const MIN_GRID_HEIGHT = 120;

interface EmptyAction {
  label: string;
  onClick: () => void;
}

const EMPTY_ACTION_CLASS = 'rounded border border-solid border-border px-2 py-0.5 text-xs text-text-primary hover:bg-accent-10';

/** The keyboard is somewhere the user put it: a field, the toolbar, a menu or
 *  a dialog. Entry focus never takes it from there. */
function focusIsElsewhereOnPurpose(el: Element | null): boolean {
  if (!el || el === document.body) return false;
  return (
    isTypingTarget(el) ||
    el.closest('[data-testid="data-toolbar"], [role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"], [data-dropdown-open]') !==
      null
  );
}

function EmptyState({ message, showAllRows, clearFilters }: { message: string; showAllRows?: EmptyAction; clearFilters?: EmptyAction }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-text-secondary" data-testid="data-empty">
      <span data-testid="data-empty-message">{message}</span>
      {(showAllRows || clearFilters) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {showAllRows && (
            <button type="button" className={EMPTY_ACTION_CLASS} onClick={showAllRows.onClick} data-testid="data-empty-show-all-rows">
              {showAllRows.label}
            </button>
          )}
          {clearFilters && (
            <button type="button" className={EMPTY_ACTION_CLASS} onClick={clearFilters.onClick} data-testid="data-empty-clear-filters">
              {clearFilters.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Why the view is empty, and what undoes it. "Show only rows with matches"
 * empties it when the search narrows rows the filters let through or that moved
 * out of them (or, with
 * the 'all' row scope, every row: the filters do not matter then); the
 * filters do when they let nothing through or narrow what the search sees.
 */
function emptyViewReason(view: DataView, input: DataViewInput): { search: boolean; filters: boolean } {
  const narrowed = view.searchNarrowing === true;
  const allRows = input.search.rowScope === 'all';
  const search = narrowed && (allRows || view.filteredCount > 0 || view.leftLineIds.size > 0);
  const filters = filtersActive(input.filters) && !(search && allRows);
  return { search, filters: filters || !search };
}

export function DataWorkspace() {
  const { t } = useTranslation();
  // The persisted view is loaded by SingleSystemView (useDataWorkspaceViewPersistence),
  // alive in every mode, so it is in the store before Data's first frame.
  const project = useProjectStore((s) => s.project);
  const editingBlocked = useEditingBlocked();
  const model = useDataWorkspaceModel();
  const search = useDataWorkspaceStore(useShallow((s) => matchingSearch(s.search)));
  const viewInput = useDataWorkspaceStore(
    useShallow((s) => ({
      filters: s.filters,
      sort: s.sort,
      collapsedLines: s.collapsedLines,
      search,
      hiddenColumns: s.hiddenColumns,
      columnOrder: s.columnOrder,
      revealRowKeys: s.revealRowKeys,
      addedLineId: s.addedLineId,
      filterRun: s.filterRun,
      sortRun: s.sortRun,
    })),
  );
  // The rows a held paste writes stay on screen: a filter, a collapsed line or
  // "only rows with matches" must not hide a value the user still has to fix.
  const openGeneration = useProjectStore((s) => s.projectOpenGeneration);
  const paste = usePastePreviewStore((s) => heldPaste(s, DATA_PASTE_ID, openGeneration));
  const heldRows = useMemo(() => pastePreviewRowIds(paste).join('\n'), [paste]);
  const pasteRowKeys = useMemo(() => {
    if (!model || heldRows === '') return [];
    const ids = new Set(heldRows.split('\n'));
    return model.rows.filter((r) => ids.has(heldRowId(model.ctx.data, r))).map((r) => r.key);
  }, [model, heldRows]);
  const storedView = useMemo(() => {
    if (!model) return null;
    const revealRowKeys = pasteRowKeys.length === 0 ? viewInput.revealRowKeys : [...viewInput.revealRowKeys, ...pasteRowKeys];
    return buildDataView(model.rows, model.columns, model.ctx, { ...viewInput, revealRowKeys }, useDataWorkspaceStore.getState().applied);
  }, [model, viewInput, pasteRowKeys]);
  useLayoutEffect(() => {
    if (storedView) useDataWorkspaceStore.getState().setApplied(storedView.applied);
  }, [storedView]);
  const drafts = useDataWorkspaceStore((s) => s.drafts);
  const view = useMemo(
    () => (model && storedView ? withDrafts(storedView, model.rowByKey, model.ctx, drafts) : null),
    [model, storedView, drafts],
  );
  // The shots beside a new one went with an undo or a delete.
  useEffect(() => dropLostDrafts(), [model]);
  // A shot saved from the grid stays in sight, even where the filters hide it.
  const savedRowKeys = useDataWorkspaceStore((s) => s.savedRowKeys);
  useEffect(() => {
    if (!model || !storedView || savedRowKeys.length === 0) return;
    const stored = savedRowKeys.filter((key) => model.rowByKey.has(key));
    if (stored.length === 0) return;
    const shown = new Set(storedView.rows.map((r) => r.key));
    const hidden = stored.filter((key) => !shown.has(key));
    useDataWorkspaceStore.setState((s) => ({
      savedRowKeys: s.savedRowKeys.filter((key) => !stored.includes(key)),
      ...(hidden.length > 0 ? { revealRowKeys: [...new Set([...s.revealRowKeys, ...hidden])] } : {}),
    }));
  }, [model, storedView, savedRowKeys]);

  const [partners, setPartners] = useState<ReadonlySet<string>>(() => new Set());
  const setHoveredPartners = useCallback((keys: readonly string[] | null) => {
    setPartners((prev) => (keys === null ? (prev.size === 0 ? prev : new Set()) : new Set(keys)));
  }, []);
  const nav = useDataNavigation(model, view, setHoveredPartners);
  const editing = useDataEditing(model, view);
  const staged = useStagedPaste(model, view, editing.reportSkipped);
  const tint = useDataTint(model);
  // Only the status bar subscribes to range changes during a drag.
  const [selection] = useState(() => createStore<SelectionSummary | null>(() => null));
  const setSelection = useCallback((value: SelectionSummary | null) => selection.setState(value, true), [selection]);

  const footRef = useRef<HTMLDivElement | null>(null);
  useToastClearance(footRef, 'data-workspace');

  // The grid must fit its body exactly (it scrolls internally).
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [height, setHeight] = useState(400);
  // Before paint, with the grid's own first measurement: it picks its first
  // cell from what fits, so the narrow layout has to be known by then.
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    const measure = () => {
      setHeight(Math.max(MIN_GRID_HEIGHT, Math.floor(el.clientHeight)));
      setNarrow(el.clientWidth > 0 && el.clientWidth < 600);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  useSteadyRows(bodyRef, view?.rows ?? null, viewInput);

  // Entering Data puts the keyboard in the grid (the active row is restored by
  // the grid from store.activeRowKey) - once per entry (this component mounts
  // on every entry), as soon as the grid has rows. Never later: the grid
  // coming back (the find's "only rows with matches" emptied it, the filters
  // changed) must not pull the keyboard out of the find box or a menu.
  const hasRows = (view?.rows.length ?? 0) > 0;
  const entryFocusPending = useRef(true);
  useEffect(() => {
    if (!hasRows || !entryFocusPending.current) return;
    const grid = bodyRef.current?.querySelector<HTMLElement>('[role="grid"]');
    if (!grid) return;
    entryFocusPending.current = false;
    if (!grid.contains(document.activeElement) && !focusIsElsewhereOnPurpose(document.activeElement)) {
      grid.focus({ preventScroll: true });
    }
  }, [hasRows]);
  // The grid went away under the keyboard: the message has it now.
  const hadRows = useRef(hasRows);
  useEffect(() => {
    if (hadRows.current && !hasRows) keepKeyboardInData();
    hadRows.current = hasRows;
  }, [hasRows]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.defaultPrevented || !e.altKey || e.ctrlKey || e.metaKey || isTypingTarget(e.target)) return;
      const action = e.code === 'KeyM' ? 'map' : e.code === 'KeyS' ? 'survey' : null;
      if (!action || !model) return;
      // Only a row that is listed: with an empty list, the one remembered from
      // before is nowhere to be seen.
      const key = useDataWorkspaceStore.getState().activeRowKey;
      const row = view?.rows.find((r) => r.key === key);
      if (!row || row.kind === 'draft') return;
      e.preventDefault();
      e.stopPropagation();
      if (action === 'map') nav.showOnMap(row);
      else nav.openInSurvey(row);
    },
    [model, view, nav],
  );

  const viewHasEntities = useMemo(() => view?.rows.some((r) => r.kind !== 'line') ?? false, [view]);
  let body;
  if (!project || !model || !view) {
    body = <EmptyState message={t('dataWorkspace.empty.noProject')} />;
  } else if (model.rows.length === 0) {
    body = <DataEmptyProject />;
  } else if (view.rows.length === 0 || (viewInput.collapsedLines.length === 0 && !viewHasEntities)) {
    const why = emptyViewReason(view, viewInput);
    const query = viewInput.search.query;
    body = (
      <EmptyState
        message={
          why.search
            ? t(why.filters ? 'dataWorkspace.empty.noMatchesFiltered' : 'dataWorkspace.empty.noMatches', { query })
            : t('dataWorkspace.empty.noRows')
        }
        {...(why.search
          ? {
              showAllRows: {
                label: t('dataWorkspace.empty.showAllRows'),
                onClick: () => {
                  useDataWorkspaceStore.getState().setSearch({ onlyMatchingRows: false });
                  keepKeyboardInData();
                },
              },
            }
          : {})}
        {...(why.filters
          ? {
              clearFilters: {
                label: t('dataWorkspace.empty.clearFilters'),
                onClick: () => {
                  useDataWorkspaceStore.getState().clearFilters();
                  keepKeyboardInData();
                },
              },
            }
          : {})}
      />
    );
  } else {
    body = (
      <DataGrid
        model={model}
        view={view}
        height={height}
        narrow={narrow}
        nav={nav}
        editing={editing}
        staged={staged}
        tint={tint}
        partners={partners}
        pasteRowKeys={pasteRowKeys}
        onSelectionSummary={setSelection}
      />
    );
  }

  return (
    <DataModelContext.Provider value={model}>
      <DataViewContext.Provider value={view}>
        <DataTintContext.Provider value={tint}>
          <DataNavContext.Provider value={nav}>
            <div
              className="flex h-full w-full min-w-0 flex-col bg-panel"
              data-testid="data-workspace"
              data-narrow={narrow || undefined}
              data-editing-blocked={editingBlocked ? 'true' : 'false'}
              onKeyDown={onKeyDown}
            >
              <DataWorkspaceToolbar />
              {/* Mounted before its text changes, or it goes unread: the chip that
                  shows the same comes and goes with an edit in the table. */}
              <div className="sr-only" role="status" data-testid="data-edited-status">
                {view && unmatchedText(t, view)}
              </div>
              <DataSortBar />
              {editingBlocked && project && <DataReadOnlyBanner />}
              {model && <DataPasteBar control={staged} ctx={model.ctx} />}
              <DataDraftBar />
              <div ref={bodyRef} className="relative min-h-0 flex-1 overflow-hidden">
                {body}
              </div>
              <div ref={footRef} className="flex shrink-0 flex-col" data-testid="data-foot">
                <DataNotices />
                {model && view && <DataStatusBar view={view} ctx={model.ctx} selectionStore={selection} />}
              </div>
            </div>
          </DataNavContext.Provider>
        </DataTintContext.Provider>
      </DataViewContext.Provider>
    </DataModelContext.Provider>
  );
}

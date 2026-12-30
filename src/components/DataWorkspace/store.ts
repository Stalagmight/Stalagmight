/**
 * Data workspace UI state. Runtime only, except the "view" slice, which
 * `useDataWorkspaceViewPersistence` mirrors to `config.toml` `[panels]`.
 *
 * Survives mode switches (leaving Data and coming back keeps filters, search
 * and the active row); `resetForProject()` clears the transient slices when a
 * project is opened or closed.
 */
import { create } from 'zustand';
import { DATA_DEFAULT_HIDDEN } from './columnsMeta';
import type { GridReturn } from './gridView';
import type {
  DataColumnKey,
  FilterCondition,
  FilterState,
  FocusRequest,
  QuickFilters,
  SearchState,
  ShotDraft,
  SortState,
  TintMode,
} from './types';
import type { StagedPaste } from './model/stagedPaste';
import type { AppliedList } from './model/applied';
import type { MatchSpot } from './toolbar/matchNav';

export const MAP_PANE_MIN_WIDTH = 360;
export const MAP_PANE_DEFAULT_WIDTH = 480;

export const EMPTY_QUICK_FILTERS: QuickFilters = {
  issues: false,
  comments: false,
  links: false,
  frozen: false,
  virtualShots: false,
};

export const EMPTY_FILTERS: FilterState = {
  rowTypes: 'all',
  scope: null,
  quick: EMPTY_QUICK_FILTERS,
  conditions: [],
};

export const EMPTY_SEARCH: SearchState = {
  open: false,
  replaceOpen: false,
  query: '',
  replacement: '',
  matchCase: false,
  wholeWord: false,
  regex: false,
  rowScope: 'visible',
  columnScope: 'visible',
  columns: [],
  onlyMatchingRows: false,
};

/** The persisted part (mirrors `panels.data_workspace_*`). */
export interface DataWorkspaceViewState {
  columnOrder: DataColumnKey[];
  hiddenColumns: DataColumnKey[];
  columnWidths: Record<string, number>;
  tintMode: TintMode;
  mapPaneOpen: boolean;
  mapPaneWidth: number;
  showLineHeaders: boolean;
}

export const DEFAULT_VIEW: DataWorkspaceViewState = {
  columnOrder: [],
  hiddenColumns: [...DATA_DEFAULT_HIDDEN],
  columnWidths: {},
  // No tint by default: the table keeps the plain SpreadsheetGrid look, and
  // the link rail + gutter already carry each line's colour.
  tintMode: 'none',
  mapPaneOpen: false,
  mapPaneWidth: MAP_PANE_DEFAULT_WIDTH,
  showLineHeaders: true,
};

export interface DataWorkspaceState extends DataWorkspaceViewState {
  /** True once the persisted view has been applied from config. */
  viewLoaded: boolean;
  filters: FilterState;
  sort: SortState | null;
  /** Lines whose rows are collapsed under their header. */
  collapsedLines: number[];
  search: SearchState;
  /** Index into the current view's `matches` (-1 = none). */
  currentMatch: number;
  /** Set for a moment each time the find moves to a match, so that match pulses;
   *  a new number starts the pulse again. Dropped once the pulse has run: a
   *  match scrolled back into view is drawn anew and must not replay it. */
  findPulse: number | null;
  /** The find as it stood when Data was left: its pattern and the match it was
   *  on (an edit made elsewhere gives that match another index). */
  findLeftAt: { pattern: string; spot: MatchSpot | null } | null;
  /** Bumped by Reapply: the filters (with the find's narrowing) and the sort run
   *  when they are set, not after each edit (see model/applied.ts). */
  filterRun: number;
  sortRun: number;
  /** What the shown list was last run on. Kept here so it also outlasts a mode
   *  switch: an edit made in Survey does not empty the list left in Data. */
  applied: AppliedList | null;
  /** The cell the grid is on (survives mode switches / rebuilds). */
  activeRowKey: string | null;
  /** The active column and the scroll position when Data was last left. */
  gridReturn: GridReturn | null;
  activeColKey: DataColumnKey | null;
  /** One-shot request for the grid to scroll to + activate a row. */
  focusRequest: FocusRequest | null;
  /** Rows the user navigated to (a link chip, the map, Back to Data) that the
   *  filters / collapse would hide: shown anyway, marked as revealed, until
   *  the filters change or the user dismisses them. */
  revealRowKeys: string[];
  /** New shots typed into the grid and not saved yet (`draftActions.ts` is the
   *  one writer). They outlive a mode switch, like the active row. */
  drafts: ShotDraft[];
  /** Shots just saved from the grid: the ones the filters hide are revealed. */
  savedRowKeys: string[];
  /** Line whose section menu is open; `toGrid` when a grid key or menu opened
   *  it, so closing it gives the keyboard back to the grid. */
  sectionMenu: { lineId: number; toGrid?: boolean } | null;
  /** The line New Line just added (#920): every row of it shows, whatever the
   *  filters / collapse / find would hide, for as long as `revealRowKeys` do. */
  addedLineId: number | null;
  /** Follow the active row in the map pane (centre the map on it). */
  mapFollow: boolean;
  /** Set by "Open in Survey": Survey shows a "Back to Data" chip that
   *  returns here and re-focuses this row. */
  returnToData: { rowKey: string } | null;
  /** A paste held back until the user says where its extra rows go. Nothing of
   *  it is in the project. */
  stagedPaste: StagedPaste | null;

  // view
  applyView: (view: Partial<DataWorkspaceViewState>, opts?: { fromConfig?: boolean }) => void;
  setColumnOrder: (order: DataColumnKey[]) => void;
  setHiddenColumns: (hidden: DataColumnKey[]) => void;
  setColumnWidths: (widths: Record<string, number>) => void;
  setTintMode: (mode: TintMode) => void;
  setMapPaneOpen: (open: boolean) => void;
  setMapPaneWidth: (width: number) => void;
  setShowLineHeaders: (on: boolean) => void;
  // filters / sort
  setFilters: (patch: Partial<FilterState>) => void;
  setQuickFilter: (key: keyof QuickFilters, on: boolean) => void;
  addCondition: (c: FilterCondition) => void;
  updateCondition: (id: string, patch: Partial<FilterCondition>) => void;
  removeCondition: (id: string) => void;
  clearFilters: () => void;
  setSort: (sort: SortState | null) => void;
  reapplyFilters: () => void;
  reapplySort: () => void;
  setApplied: (applied: AppliedList | null) => void;
  toggleLineCollapsed: (lineId: number) => void;
  setCollapsedLines: (ids: number[]) => void;
  // search
  setSearch: (patch: Partial<SearchState>) => void;
  setCurrentMatch: (index: number) => void;
  closeSearch: () => void;
  /** Pulse the match the find is on. */
  pulseFind: () => void;
  /** The find is on another match, which it did not move to. */
  endFindPulse: () => void;
  // navigation
  setActiveRowKey: (key: string | null) => void;
  setGridReturn: (at: GridReturn | null) => void;
  setActiveCell: (rowKey: string, colKey: DataColumnKey | null) => void;
  requestFocus: (req: Omit<FocusRequest, 'nonce'>) => void;
  /** Reveal a row the filters hide (see revealRowKeys) and focus it. */
  revealAndFocus: (req: Omit<FocusRequest, 'nonce'>) => void;
  /** Dismiss every navigation reveal, the added line's rows included. */
  clearRevealed: () => void;
  setSectionMenu: (menu: { lineId: number; toGrid?: boolean } | null) => void;
  /** Show all of a line just added and make its first row the active one. */
  showAddedLine: (lineId: number, firstRowKey: string) => void;
  setMapFollow: (on: boolean) => void;
  setReturnToData: (v: { rowKey: string } | null) => void;
  setStagedPaste: (paste: StagedPaste | null) => void;
  /** Clear everything project-specific (filters, search, sort, collapse,
   *  active row and position, return chip). The persisted view is kept. */
  resetForProject: () => void;
}

let focusNonce = 0;

/** How long a find pulse stays set, from the first frame that shows it: the
 *  animation (`dw-find-pulse-*` in DataWorkspace.css) and a little more. */
export const FIND_PULSE_MS = 700;
let findPulseNonce = 0;
let findPulseFrame = 0;
let findPulseTimer: ReturnType<typeof setTimeout> | undefined;
function cancelFindPulse(): void {
  // None asked for yet: the store also runs where there are no frames.
  if (findPulseFrame !== 0) cancelAnimationFrame(findPulseFrame);
  findPulseFrame = 0;
  clearTimeout(findPulseTimer);
}

export const useDataWorkspaceStore = create<DataWorkspaceState>((set) => ({
  ...DEFAULT_VIEW,
  viewLoaded: false,
  filters: EMPTY_FILTERS,
  sort: null,
  collapsedLines: [],
  search: EMPTY_SEARCH,
  currentMatch: -1,
  findPulse: null,
  findLeftAt: null,
  filterRun: 0,
  sortRun: 0,
  applied: null,
  activeRowKey: null,
  gridReturn: null,
  activeColKey: null,
  focusRequest: null,
  revealRowKeys: [],
  drafts: [],
  savedRowKeys: [],
  sectionMenu: null,
  addedLineId: null,
  mapFollow: true,
  returnToData: null,
  stagedPaste: null,

  applyView: (view, opts) => set({ ...view, ...(opts?.fromConfig ? { viewLoaded: true } : {}) }),
  setColumnOrder: (columnOrder) => set({ columnOrder }),
  setHiddenColumns: (hiddenColumns) => set({ hiddenColumns }),
  setColumnWidths: (columnWidths) => set({ columnWidths }),
  setTintMode: (tintMode) => set({ tintMode }),
  setMapPaneOpen: (mapPaneOpen) => set({ mapPaneOpen }),
  setMapPaneWidth: (w) => set({ mapPaneWidth: Math.max(MAP_PANE_MIN_WIDTH, Math.round(w)) }),
  setShowLineHeaders: (showLineHeaders) => set({ showLineHeaders }),

  setFilters: (patch) => set((s) => ({ filters: { ...s.filters, ...patch } })),
  setQuickFilter: (key, on) => set((s) => ({ filters: { ...s.filters, quick: { ...s.filters.quick, [key]: on } } })),
  addCondition: (c) => set((s) => ({ filters: { ...s.filters, conditions: [...s.filters.conditions, c] } })),
  updateCondition: (id, patch) =>
    set((s) => ({
      filters: {
        ...s.filters,
        conditions: s.filters.conditions.map((c) => (c.id === id ? { ...c, ...patch } : c)),
      },
    })),
  removeCondition: (id) =>
    set((s) => ({ filters: { ...s.filters, conditions: s.filters.conditions.filter((c) => c.id !== id) } })),
  clearFilters: () => set({ filters: EMPTY_FILTERS }),
  // Picking a sort always sorts, also the one that is on already.
  setSort: (sort) => set((s) => ({ sort, sortRun: s.sortRun + 1 })),
  reapplyFilters: () => set((s) => ({ filterRun: s.filterRun + 1 })),
  reapplySort: () => set((s) => ({ sortRun: s.sortRun + 1 })),
  setApplied: (applied) => set({ applied }),
  toggleLineCollapsed: (id) =>
    set((s) => ({
      collapsedLines: s.collapsedLines.includes(id)
        ? s.collapsedLines.filter((x) => x !== id)
        : [...s.collapsedLines, id],
    })),
  setCollapsedLines: (collapsedLines) => set({ collapsedLines }),

  setSearch: (patch) => set((s) => ({ search: { ...s.search, ...patch } })),
  setCurrentMatch: (currentMatch) => set({ currentMatch }),
  closeSearch: () => {
    cancelFindPulse();
    set((s) => ({ search: { ...s.search, open: false, replaceOpen: false }, currentMatch: -1, findPulse: null }));
  },
  pulseFind: () => {
    cancelFindPulse();
    set({ findPulse: ++findPulseNonce });
    // Not from now: drawing a row far down the table can take a good part of
    // the pulse, which would then be cut short.
    findPulseFrame = requestAnimationFrame(() => {
      findPulseTimer = setTimeout(() => set({ findPulse: null }), FIND_PULSE_MS);
    });
  },
  endFindPulse: () => {
    cancelFindPulse();
    set({ findPulse: null });
  },

  setActiveRowKey: (activeRowKey) => set({ activeRowKey }),
  setGridReturn: (gridReturn) => set({ gridReturn }),
  setActiveCell: (activeRowKey, activeColKey) => set({ activeRowKey, activeColKey }),
  requestFocus: (req) => set({ focusRequest: { ...req, nonce: ++focusNonce } }),
  revealAndFocus: (req) =>
    set((s) => ({
      revealRowKeys: s.revealRowKeys.includes(req.rowKey) ? s.revealRowKeys : [...s.revealRowKeys, req.rowKey],
      focusRequest: { ...req, nonce: ++focusNonce },
    })),
  clearRevealed: () => set({ revealRowKeys: [], addedLineId: null }),
  showAddedLine: (lineId, firstRowKey) =>
    set((s) => ({
      addedLineId: lineId,
      activeRowKey: firstRowKey,
      // An id an undone line left behind may still be on the collapsed list.
      collapsedLines: s.collapsedLines.filter((id) => id !== lineId),
    })),
  setSectionMenu: (sectionMenu) => set({ sectionMenu }),
  setMapFollow: (mapFollow) => set({ mapFollow }),
  setReturnToData: (returnToData) => set({ returnToData }),
  setStagedPaste: (stagedPaste) => set({ stagedPaste }),
  resetForProject: () => {
    cancelFindPulse();
    set({
      filters: EMPTY_FILTERS,
      sort: null,
      collapsedLines: [],
      search: EMPTY_SEARCH,
      currentMatch: -1,
      findPulse: null,
      findLeftAt: null,
      applied: null,
      activeRowKey: null,
      gridReturn: null,
      activeColKey: null,
      focusRequest: null,
      revealRowKeys: [],
      drafts: [],
      savedRowKeys: [],
      sectionMenu: null,
      addedLineId: null,
      returnToData: null,
      stagedPaste: null,
    });
  },
}));

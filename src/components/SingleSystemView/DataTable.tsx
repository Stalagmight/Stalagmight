import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { type Line, type Shot, type ShotData, type Station, type StationRef } from '../../types/project';
import { useProjectStore } from '../../store/projectStore';
import { useActiveStations } from '../../hooks/useActiveStations';
import { findLineById, findStation, getStationsForLine } from '../../utils/findStation';
import { useUIStore, type Selection } from '../../store/uiStore';
import { notifyIfFileReadOnly, useEditingBlocked } from '../../hooks/useEditingBlocked';
import { useShallow } from 'zustand/react/shallow';
import { SpreadsheetGrid } from '../common/SpreadsheetGrid';
import { occurrenceIds } from '../common/SpreadsheetGrid/pastePreview';
import { EntityBlob, StationBlob } from '../common/EntityBlob';
import { ChevronDownIcon, ExpandIcon } from '../common/icons';
import type { ProjectWarning } from '../../types/commands';
import { lineDisplayName } from '../../utils/stationIdentity';
import { useIdentityLabels } from '../../hooks/useIdentityLabels';
import { getDeleteShotDialog, deriveRangeDeleteParams } from '../../utils/contextMenuHelpers';
import { getNumberFormatLocale } from '../../i18n/format';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useGridLabels } from '../../hooks/useGridLabels';
import { useHeldPaste } from '../../hooks/useHeldPaste';
import { currentProse } from '../../hooks/useProse';
import { Prose } from '../common/Prose';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { useCursorMenuPosition } from '../../hooks/useCursorMenuPosition';
import { ShotColumnsMenu } from '../common/ShotColumnsMenu';
import { ANGLE_FAMILY_KEYS, reorderForAngleMode } from '../Dialogs/newLineRows';
import { useAnchoredFixedMenu } from '../../hooks/useAnchoredFixedMenu';
import { setSource } from '../../utils/telemetry';
import { syntacticLevelAtLeast } from '../../theme/syntacticPalette';
import { invokeIpc } from '../../utils/ipc';
import { buildShotColumns } from './dataTableShotColumns';
import { CREDIT_COLUMN_KEYS, isCreditColumn } from './dataTableCreditColumns';
import { useDataTableCredit } from './useDataTableCredit';
import { buildStationColumns } from './dataTableStationColumns';
import { commitStationGridEdits, planStationGridEdits } from './stationGridEdits';
import { shotPillEnds } from '../common/shotEndMarks';
import { HEADER_HIDE_GROUPS, STATION_MENU_COLS } from './dataTableColumnGroups';
import RawTableView from './RawTableView';
import { DetailLink } from '../common/DetailLink';
import { buildShotUpdates, buildShotUpdateBatch, AZIMUTH_AVG_KEY, PITCH_AVG_KEY } from './dataTableEdits';
import { useDataTableViewPersistence } from './useDataTableViewPersistence';
import { OpenInDataButton } from '../DataWorkspace/OpenInDataButton';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { usePasteReportToast } from './usePasteReportToast';
import { canSplitShot } from '../../utils/shotSplit';
import { nextShotKind } from '../../utils/shotKind';
import {
  type RowEntry,
  type ShotDraft,
  endDraft,
  interleaveRows,
  pruneDrafts,
  insertDraftsAt,
  materializeDraft,
  overflowDraft,
  respawnsBlank,
  draftMissing,
  completeDraftData,
  commitAnchorArgs,
} from './dataTableDrafts';
import { EDIT_HELD, type CellEdit } from '../common/SpreadsheetGrid/types';

interface DataTableProps {
  lines: Line[];
}

/** Chrome height above the docked grid body (the toolbar row), used as the
 *  initial cached offset before the ResizeObserver measures the real value. */
const CHROME_OFFSET_DEFAULT = 28;
/** Floor for the computed grid height so it never collapses below a usable size. */
const MIN_GRID_HEIGHT = 120;

/** Coordinate and station-name columns hidden by default (matches the backend
 *  serde default), used only as the pre-config-load initial state - once the
 *  persisted config arrives it is authoritative (an empty list there means
 *  "show all"; the backend hides a column added since then once on load). */
const STATION_DEFAULT_HIDDEN = ['_x', '_y', '_lat', '_long', 'name'];

/** Pill-as-trigger picker used in the sub-header: the whole pill (rendered via
 *  {@link renderTrigger}, which embeds the chevron) toggles the dropdown.
 *  Closes on outside click and Escape (and declares data-dropdown-open so the
 *  global Escape guard yields to it). The list anchors centered under the pill. */
function SubHeaderPickerMenu({
  triggerTestId,
  listTestId,
  title,
  options,
  onPick,
  onHoverOption,
  onHoverTrigger,
  renderTrigger,
}: {
  triggerTestId?: string;
  listTestId: string;
  title: string;
  options: { value: string; label: string; disabled?: boolean; dot?: string }[];
  onPick: (value: string) => void;
  onHoverOption?: (value: string | null) => void;
  onHoverTrigger?: (over: boolean) => void;
  renderTrigger: (state: { open: boolean }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const toggle = () => setOpen((v) => !v);
  // Position the list with `position:fixed` so it escapes the Dock's
  // overflow-hidden clip box when it flips up (the data-table sub-header sits
  // low in the window); the hook flips/clamps within the viewport.
  const listStyle = useAnchoredFixedMenu(open, triggerRef, listRef, {
    align: 'center',
    gap: 4,
    width: 208, // px; the hook also sets this as the list width (single source of truth)
    maxHeightCap: 256, // matches the old max-h-64 - stay compact + scroll on a tall window
    // The raw-table submenu feeds async rawTables through `options`: it opens on
    // a single disabled "loading" row, then swaps to N rows once the load
    // resolves. Signal that resize so the hook re-places instead of sticking to
    // the stale on-open placement. The length prefix disambiguates the loading
    // placeholder ([{value:''}], length 1) from an empty result ([], length 0) -
    // both would otherwise join to the same '' key.
    remeasureKey: `${options.length}:${options.map((o) => o.value).join('|')}`,
  });
  // Close on outside mousedown / external scroll / resize (shared hook). The
  // list is position:fixed at a captured rect, so any scroll/resize would
  // otherwise leave it floating at a stale spot. Escape is handled separately
  // below.
  useDismissableLayer({
    open,
    onDismiss: () => setOpen(false),
    contains: [triggerRef, listRef],
  });
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    // `min-w-0` down the whole trigger chain: the pill lives in a grid track that
    // is allowed to shrink, and every box between that track and the truncating
    // label has to be allowed to shrink with it (#429).
    <div className="relative min-w-0" onMouseDown={(e) => e.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        onMouseEnter={onHoverTrigger ? () => onHoverTrigger(true) : undefined}
        onMouseLeave={onHoverTrigger ? () => onHoverTrigger(false) : undefined}
        className="flex min-w-0 max-w-full cursor-pointer items-center"
        title={title}
        data-testid={triggerTestId}
      >
        {renderTrigger({ open })}
      </button>
      {open && (
        <div
          ref={listRef}
          data-dropdown-open
          className="overflow-auto rounded border border-border bg-panel p-1 text-xs shadow-lg"
          style={listStyle}
          data-testid={listTestId}
          onMouseLeave={() => onHoverOption?.(null)}
        >
          {options.map((o) => (
            <button
              key={o.value}
              data-testid={`${listTestId}-option-${encodeURIComponent(o.value)}`}
              disabled={o.disabled}
              className="flex w-full items-center gap-1.5 rounded px-2 py-0.5 text-left hover:bg-accent-10 disabled:opacity-50"
              onMouseEnter={() => onHoverOption?.(o.value)}
              onClick={() => {
                onHoverOption?.(null);
                setOpen(false);
                onPick(o.value);
              }}
            >
              {o.dot !== undefined && (
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: o.dot }}
                  aria-hidden="true"
                />
              )}
              <span className="truncate">{o.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * The middle cell of {@link SubHeaderRow}: holds the centered pill, and shrinks
 * to nothing before it will push on the controls either side of it.
 *
 * Centering here is a property of the ROW, not of this box - the two side columns
 * are equal `1fr`, so the middle track lands on the header's true midpoint. The
 * previous cut instead spanned the full width with `absolute inset-x-0` and a
 * `pointer-events-none` band, which centered just as well but took no part in the
 * layout: at 1024x640 the pill simply grew over the "Shots" button and its
 * `pointer-events-auto` wrapper swallowed the clicks (#429).
 *
 * Still no CSS `transform` anywhere on this path. A transformed ancestor would
 * make the picker's `position:fixed` list resolve against this box instead of the
 * viewport, re-introducing the Dock-clip that fix escapes (#162).
 */
function CenteredPillBand({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 justify-center">{children}</div>;
}

/**
 * The data table's sub-header row: `title | centered pill | controls`.
 *
 * A three-column grid rather than a flex row, because the pill has to center on
 * the full width while the side groups keep their natural size. The outer columns
 * are `1fr` with their default `auto` minimum, so they never shrink below their
 * content; the middle one is `minmax(0, auto)`, so it is the one that gives way
 * and the pill truncates instead of overlapping (#429).
 */
function SubHeaderRow({ children }: { children: ReactNode }) {
  return (
    <div
      className="relative grid grid-cols-[1fr_minmax(0,auto)_1fr] items-center gap-3 px-3 py-1 border-b border-border shrink-0 text-xs"
      data-testid="data-table-sub-header"
    >
      {children}
    </div>
  );
}

/** The chevron that sits INSIDE the sub-header pill, dim until the menu opens. */
function PillChevron({ open, testId }: { open: boolean; testId: string }) {
  return (
    <span className={`ml-0.5 ${open ? 'text-text' : 'text-text-secondary'}`} data-testid={testId}>
      <ChevronDownIcon size={12} />
    </span>
  );
}

/** Raw-table name pill: neutral gray sibling of the line EntityBlob, with
 *  the same syntactic-level gate (plain text below 'full'). `trailing` (the
 *  picker chevron) renders inside the pill. */
function RawTablePill({ name, trailing }: { name: string; trailing?: ReactNode }) {
  const level = useUIStore((s) => s.syntacticLevel);
  if (!syntacticLevelAtLeast(level, 'full')) {
    return (
      <span
        className="inline-flex min-w-0 max-w-full items-center font-medium"
        data-testid="data-table-raw-name"
      >
        <span className="truncate">{name}</span>
        {trailing}
      </span>
    );
  }
  return (
    <span
      className="sh-pill inline-flex min-w-0 max-w-full items-center gap-1 align-middle rounded-full px-2 py-0.5 text-xs leading-none text-text-primary tabular-nums"
      style={{ '--o': 'var(--cc-text-secondary)' } as CSSProperties}
      data-testid="data-table-raw-name"
    >
      <span className="truncate">{name}</span>
      {trailing}
    </span>
  );
}

/**
 * The data table of the open project. Its view of one project - the line it
 * shows, the grid's row and column selection and scroll, unsaved draft rows -
 * starts over when another project opens (keyed on `projectOpenGeneration`):
 * line ids are small per-project integers, so a kept line id used to open the
 * next project on whichever of its lines had that id, at the old row and
 * column (demo finding I-12).
 */
export default function DataTable(props: DataTableProps) {
  const openGeneration = useProjectStore((s) => s.projectOpenGeneration);
  return <ProjectDataTable key={openGeneration} {...props} />;
}

function ProjectDataTable({ lines }: DataTableProps) {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const [selectedLineId, setSelectedLineId] = useState<number | null>(
    lines[0]?.id ?? null
  );
  const [tableView, setTableView] = useState<'shots' | 'stations'>(() =>
    useUIStore.getState().selection?.type === 'station' ? 'stations' : 'shots'
  );
  // Track key for scrolling to a row (set when external selection changes)
  const [scrollToKey, setScrollToKey] = useState<number | null>(null);
  const [stationScrollToKey, setStationScrollToKey] = useState<number | null>(null);
  // Track previous selection to only react to actual selection changes
  const prevSelectionRef = useRef<Selection | null>(null);
  // Flag to skip scroll when selection originated from within the table
  const internalSelectionRef = useRef(false);

  const { updateShot, setShotKind, warnings, frozenShots, isShotFrozen, updateStationComment, setStationName, executeBatch, createShot, isDirty } = useProjectStore(
    useShallow((s) => ({
      updateShot: s.updateShot,
      setShotKind: s.setShotKind,
      warnings: s.warnings,
      frozenShots: s.frozenShots,
      isShotFrozen: s.isShotFrozen,
      updateStationComment: s.updateStationComment,
      setStationName: s.setStationName,
      executeBatch: s.executeBatch,
      createShot: s.createShot,
      isDirty: s.isDirty,
    })),
  );
  // Subscribe to frozenShots so row classes and column cells recompute when
  // shots are frozen or unfrozen (isShotFrozen is a stable store closure).
  const checkShotFrozen = useCallback(
    (lineId: number, shotIndex: number) => {
      void frozenShots;
      return isShotFrozen(lineId, shotIndex);
    },
    [frozenShots, isShotFrozen],
  );
  const labels = useIdentityLabels();
  // Coordinate columns follow the active geometry (adjusted in the read-only
  // closure-adjusted view); row refs/comments stay measured for editing.
  const activeStations = useActiveStations();
  // Closure-adjusted view, Plan/Export mode, and a locked remote SpeleoDB project are all
  // read-only: cell editing and the reference toggle are disabled.
  const editingBlocked = useEditingBlocked();
  const {
    selection,
    setSelection,
    setHoveredShot,
    hoveredShot,
    triggerPanToShot,
    dataTableHeight,
    dataTableFullScreen,
    rawTableSelection,
    setRawTableSelection,
    enterDataTableFullScreen,
    announceSelection,
    setHoveredLineId,
    openDialog,
    triggerCenterOnStation,
    setHoveredStation,
    hoveredStation,
    showToast,
    triggerResolveWarning,
  } = useUIStore(useShallow((s) => ({
    selection: s.selection,
    setSelection: s.setSelection,
    setHoveredShot: s.setHoveredShot,
    hoveredShot: s.hoveredShot,
    triggerPanToShot: s.triggerPanToShot,
    triggerResolveWarning: s.triggerResolveWarning,
    dataTableHeight: s.dataTableHeight,
    dataTableFullScreen: s.dataTableFullScreen,
    rawTableSelection: s.rawTableSelection,
    setRawTableSelection: s.setRawTableSelection,
    enterDataTableFullScreen: s.enterDataTableFullScreen,
    announceSelection: s.announceSelection,
    setHoveredLineId: s.setHoveredLineId,
    openDialog: s.openDialog,
    triggerCenterOnStation: s.triggerCenterOnStation,
    setHoveredStation: s.setHoveredStation,
    hoveredStation: s.hoveredStation,
    showToast: s.showToast,
  })));

  // Create a map of shot warnings for quick lookup
  const shotWarningsMap = useMemo(() => {
    const map = new Map<string, ProjectWarning[]>();
    for (const warning of warnings) {
      const key = `${warning.lineId}:${warning.shotId}`;
      if (!map.has(key)) {
        map.set(key, []);
      }
      map.get(key)!.push(warning);
    }
    return map;
  }, [warnings]);

  const getShotWarnings = (lineId: number, shotId: number): ProjectWarning[] => {
    return shotWarningsMap.get(`${lineId}:${shotId}`) ?? [];
  };

  // Update selected line when lines change (e.g., first load or line deleted)
  useEffect(() => {
    if (lines.length === 0) {
      // No lines - clear selection
      setSelectedLineId(null);
      return;
    }

    if (selectedLineId === null) {
      // No selection yet - select first line
      const firstLine = lines[0];
      if (firstLine) {
        setSelectedLineId(firstLine.id);
      }
      return;
    }

    // Check if currently selected line still exists
    const lineExists = lines.some((s) => s.id === selectedLineId);
    if (!lineExists) {
      // Line was deleted - switch to first remaining line
      const firstLine = lines[0];
      setSelectedLineId(firstLine?.id ?? null);
    }
  }, [lines, selectedLineId]);

  // Sync external selection (from Map, Sections Panel) to DataTable
  // Only react to actual selection changes (not lines data changes)
  useEffect(() => {
    // Check if selection actually changed
    const prevSelection = prevSelectionRef.current;
    const selectionChanged =
      selection !== prevSelection &&
      (selection === null ||
        prevSelection === null ||
        selection.type !== prevSelection.type ||
        selection.lineId !== prevSelection.lineId ||
        selection.shotId !== prevSelection.shotId ||
        selection.stationRef?.line_id !== prevSelection.stationRef?.line_id ||
        selection.stationRef?.station_index !== prevSelection.stationRef?.station_index);

    const referenceChanged = selection !== prevSelection;
    prevSelectionRef.current = selection;

    if (!selectionChanged) {
      // A table-internal re-dispatch of the SAME selection (e.g. keyboard
      // column moves re-selecting the active shot) still consumed its event -
      // a stale flag here would swallow the next genuinely external selection.
      if (referenceChanged && internalSelectionRef.current) {
        internalSelectionRef.current = false;
      }
      return;
    }

    // Skip scroll/view-switch for selections made from within the table
    if (internalSelectionRef.current) {
      internalSelectionRef.current = false;
      return;
    }

    if (!selection) {
      // No selection - clear scroll target but keep current dropdown
      setScrollToKey(null);
      return;
    }

    if (selection.type === 'shot' && selection.lineId !== undefined && selection.shotId !== undefined) {
      // Shot selected externally - switch to shots view, switch dropdown, and scroll to row
      if (selection.lineId !== selectedLineId) {
        setSelectedLineId(selection.lineId);
      }
      if (tableView !== 'shots') setTableView('shots');
      setScrollToKey(selection.shotId);
    } else if (selection.type === 'station' && selection.stationRef) {
      const { line_id, station_index } = selection.stationRef;
      const line = findLineById(lines, line_id);
      if (line) {
        // Switch line if needed
        if (line_id !== selectedLineId) {
          setSelectedLineId(line_id);
        }
        // Switch to stations view and scroll to station
        if (tableView !== 'stations') setTableView('stations');
        setStationScrollToKey(station_index);
      }
    } else if (selection.type === 'line' && selection.lineId !== undefined) {
      // Line selected externally - switch dropdown, clear row highlight
      if (selection.lineId !== selectedLineId) {
        setSelectedLineId(selection.lineId);
      }
      setScrollToKey(null);
    }
  }, [selection, selectedLineId, lines, tableView]);

  // Clear scrollToKey after it's been consumed (to allow re-scrolling to same row)
  useEffect(() => {
    if (scrollToKey === null) return;
    const timer = setTimeout(() => setScrollToKey(null), 100);
    return () => clearTimeout(timer);
  }, [scrollToKey]);

  useEffect(() => {
    if (stationScrollToKey === null) return;
    const timer = setTimeout(() => setStationScrollToKey(null), 100);
    return () => clearTimeout(timer);
  }, [stationScrollToKey]);

  const selectedLine = findLineById(lines, selectedLineId ?? undefined);

  // Handle shot deletion - clear selection if selected shot no longer exists
  useEffect(() => {
    if (!selection || selection.type !== 'shot') return;
    if (selection.lineId !== selectedLineId) return;
    if (!selectedLine) return;

    // Check if the selected shot still exists in this line
    const shotExists = selectedLine.shots.some((s) => s.id === selection.shotId);
    if (!shotExists) {
      // Shot was deleted - clear selection
      setSelection(null);
    }
  }, [selection, selectedLine, selectedLineId, setSelection]);

  // Announce shot selection changes to screen readers
  // Uses a ref to track previous selection and only announce actual changes
  const prevAnnouncedSelectionRef = useRef<{ lineId: number; shotId: number } | null>(null);
  useEffect(() => {
    // Only announce shot selections
    if (!selection || selection.type !== 'shot') {
      prevAnnouncedSelectionRef.current = null;
      return;
    }
    if (selection.lineId === undefined || selection.shotId === undefined) return;

    // Check if this is actually a new selection
    const prev = prevAnnouncedSelectionRef.current;
    if (prev && prev.lineId === selection.lineId && prev.shotId === selection.shotId) {
      return; // Same selection, don't re-announce
    }

    // Find the line for the selection (may differ from selectedLine during transitions)
    const line = findLineById(lines, selection.lineId);
    if (!line) return;

    // The shot's position names it by its stations for the announcement.
    const shotIndex = line.shots.findIndex((s) => s.id === selection.shotId);
    if (shotIndex === -1) return;

    const message = t('dataTable.announcement.shotSelected', {
      shot: labels.shotAt(selection.lineId, shotIndex, true),
    });
    announceSelection(message);

    // Update ref with new selection
    prevAnnouncedSelectionRef.current = { lineId: selection.lineId, shotId: selection.shotId };
  }, [selection, lines, announceSelection, t, labels]);

  // Shot cell-editing, selection, pan, hover and context-menu are now handled by
  // SpreadsheetGrid via the onShot* handlers defined below.

  // Clicking the header's line pill selects the line app-wide (map/panels
  // follow), mirroring the line pills elsewhere in the app.
  // Track last hovered line ID for ref-based cleanup (matches SectionsPanel pattern)
  const lastHoveredLineIdRef = useRef<number | null>(null);

  const handleLineHover = useCallback(
    (value: string | null) => {
      if (value !== null) {
        const lineId = Number(value);
        if (!Number.isFinite(lineId)) {
          lastHoveredLineIdRef.current = null;
          setHoveredLineId(null);
          return;
        }
        lastHoveredLineIdRef.current = lineId;
        setHoveredLineId(lineId);
      } else {
        lastHoveredLineIdRef.current = null;
        setHoveredLineId(null);
      }
    },
    [setHoveredLineId]
  );

  // Clear hoveredLineId on unmount if it was set by this component
  useEffect(() => {
    return () => {
      if (lastHoveredLineIdRef.current !== null) {
        const currentHoveredId = useUIStore.getState().hoveredLineId;
        if (currentHoveredId === lastHoveredLineIdRef.current) {
          useUIStore.getState().setHoveredLineId(null);
        }
      }
    };
  }, []);

  // --- Station view data ---

  const lineStations = useMemo((): Station[] => {
    if (tableView !== 'stations' || selectedLineId === null) return [];
    // X/Y/Z columns follow the active geometry so they match the map; the row
    // refs/comments are unchanged, so comment editing still targets measured data.
    return getStationsForLine(activeStations, selectedLineId);
  }, [activeStations, selectedLineId, tableView]);

  const handleViewChange = useCallback((value: 'shots' | 'stations') => {
    setTableView(value);
  }, []);


  // --- Shots view (SpreadsheetGrid) ----------------------------------------
  // The effective number locale (never the 'locale'/'system' sentinel) so the
  // grid parses numbers with the same separators it displays them in.
  const numberLocale = getNumberFormatLocale();

  const selectShotRow = useCallback(
    (shot: Shot) => {
      if (!selectedLine) return;
      internalSelectionRef.current = true;
      setSource('data-table');
      setSelection({ type: 'shot', lineId: selectedLine.id, shotId: shot.id });
    },
    [selectedLine, setSelection]
  );

  // Single edit → one update_shot (one undo). Values are already coerced by the
  // column; the virtual azimuth-average expands to in/out via buildShotUpdates.
  // Column order: drag a selected column header to move it. Empty =
  // declaration order. Persisted with the rest of the view state below.
  const [shotColumnOrder, setShotColumnOrder] = useState<string[]>([]);

  // Column visibility. Azimuth/inclination are tri-state -
  // the average column, the in/out leg pair, or neither; the raw ID columns
  // start hidden; L/R/U/D toggle as one LRUD group.
  const [azimuthMode, setAzimuthMode] = useState<'avg' | 'inout' | 'off'>('avg');
  const [inclinationMode, setInclinationMode] = useState<'avg' | 'inout' | 'off'>('off');
  const [hiddenShotCols, setHiddenShotCols] = useState<ReadonlySet<string>>(
    () => new Set(['line_id', 'shot_id', ...CREDIT_COLUMN_KEYS])
  );
  // The stations view keeps its own order/visibility (no angle modes there);
  // persisted alongside the shot view state below.
  const [stationColumnOrder, setStationColumnOrder] = useState<string[]>([]);
  const [hiddenStationCols, setHiddenStationCols] = useState<ReadonlySet<string>>(
    () => new Set(STATION_DEFAULT_HIDDEN)
  );
  // Manual column widths, keyed by column key. Empty = every column keeps its
  // declared width. The grid commits these on resize release, not per mousemove.
  const [shotColumnWidths, setShotColumnWidths] = useState<Record<string, number>>({});
  const [stationColumnWidths, setStationColumnWidths] = useState<Record<string, number>>({});
  // Right-click on a column header: hide it / switch the angle family's mode.
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number; colKey: string } | null>(null);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  // The panel root, handed to the cursor-pinned menus below as their anchor
  // scope: they are fixed siblings of the grid, so a grid scroll strands them
  // without being an ancestor of anything in their `contains`.
  const panelRef = useRef<HTMLDivElement | null>(null);
  const headerMenuStyle = useCursorMenuPosition(
    headerMenu ? { x: headerMenu.x, y: headerMenu.y } : null,
    headerMenuRef,
    { zIndex: 50, remeasureKey: headerMenu?.colKey ?? '' },
  );
  // Close on outside mousedown / external scroll / resize (shared hook): the
  // menu is position:fixed at captured cursor coords, so any scroll/resize would
  // otherwise leave it floating at a stale spot. Escape stays separate below.
  useDismissableLayer({
    open: headerMenu !== null,
    onDismiss: () => setHeaderMenu(null),
    contains: [headerMenuRef],
    anchorScope: panelRef,
    survivesUnrelatedScroll: true,
  });
  useEffect(() => {
    if (!headerMenu) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setHeaderMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [headerMenu]);

  const shotHiddenColumns = useMemo(() => {
    const hidden = [...hiddenShotCols];
    if (azimuthMode !== 'avg') hidden.push(AZIMUTH_AVG_KEY);
    if (azimuthMode !== 'inout') hidden.push('azimuth_in', 'azimuth_out');
    if (inclinationMode !== 'avg') hidden.push(PITCH_AVG_KEY);
    if (inclinationMode !== 'inout') hidden.push('pitch_in', 'pitch_out');
    return hidden;
  }, [hiddenShotCols, azimuthMode, inclinationMode]);

  // Toggle a column (or a whole group, e.g. LRUD): visible iff none of its
  // keys are hidden, so a mixed group resolves to "show all" first.
  const toggleShotCols = useCallback((keys: string[]) => {
    setHiddenShotCols((prev) => {
      const next = new Set(prev);
      const visible = keys.every((k) => !prev.has(k));
      for (const k of keys) {
        if (visible) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  }, []);
  const toggleStationCols = useCallback((keys: string[]) => {
    setHiddenStationCols((prev) => {
      const next = new Set(prev);
      const visible = keys.every((k) => !prev.has(k));
      for (const k of keys) {
        if (visible) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  }, []);

  const stationHiddenColumns = useMemo(() => [...hiddenStationCols], [hiddenStationCols]);


  // Persist the view state (order, visibility, angle modes, widths) in the app
  // config; see useDataTableViewPersistence for the seed/debounce/flush details.
  useDataTableViewPersistence(
    {
      shotColumnOrder,
      hiddenShotCols,
      azimuthMode,
      inclinationMode,
      stationColumnOrder,
      hiddenStationCols,
      shotColumnWidths,
      stationColumnWidths,
    },
    {
      setShotColumnOrder,
      setHiddenShotCols,
      setAzimuthMode,
      setInclinationMode,
      setStationColumnOrder,
      setHiddenStationCols,
      setShotColumnWidths,
      setStationColumnWidths,
    }
  );


  // --- Draft "new shot" rows --------------------------------------------------
  // The grid always shows one empty editable row at the end (the end draft);
  // "Insert shot above/below" adds more drafts anchored to a neighbouring shot.
  // A draft's values live here until length, both depths and an azimuth are
  // present, then it commits as a real shot via create_shot at its anchor (a
  // missing azimuth leg duplicates the other; inclination stays optional).
  const [drafts, setDrafts] = useState<ShotDraft[]>(() => [endDraft()]);
  // Draft keys come from a monotonic counter and are NEVER reused (incl. the
  // end draft, which gets a fresh key on every reset): the grid keys per-cell
  // state (missing-cell marks) by row identity, and a reused key would leak a
  // stale mark onto an unrelated later draft.
  const draftKeyRef = useRef(-2);
  useEffect(() => {
    setDrafts([endDraft()]);
    draftKeyRef.current = -2;
  }, [selectedLineId]);
  // Drop drafts whose anchor shot was deleted (the end draft always survives).
  // Skip reading `selectedLine.shots` when only the end draft is present so
  // station edits on the Stations tab never materialize lazy `line.shots`.
  useEffect(() => {
    if (!selectedLine) return;
    setDrafts((prev) =>
      prev.some((d) => d.anchor !== 'end') ? pruneDrafts(prev, selectedLine.shots) : prev,
    );
  }, [selectedLine]);

  // The grid's row list: shots interleaved with draft rows (drafts hidden in
  // the read-only closure-adjusted view). Only build shot rows while the Shots
  // tab is active so viewing/editing the Stations tab never materializes lazy
  // `selectedLine.shots`.
  const rowEntries = useMemo(
    (): RowEntry[] =>
      selectedLine && tableView === 'shots'
        ? interleaveRows(selectedLine.shots, editingBlocked ? [] : drafts)
        : [],
    [selectedLine, tableView, editingBlocked, drafts]
  );
  const shotIndexAt = useCallback(
    (gridRowIndex: number): number | null => {
      const entry = rowEntries[gridRowIndex];
      return entry?.kind === 'shot' ? entry.shotIndex : null;
    },
    [rowEntries]
  );

  // Rows handed to the grid, materializing each draft as a Shot-shaped row
  // whose id is the (negative) draft key.
  const gridShotRows = useMemo(
    () => rowEntries.map((e) => (e.kind === 'shot' ? e.shot : materializeDraft(e.draft))),
    [rowEntries]
  );

  // The grid's name-box content, lifted into the condensed panel header:
  // "<column> <row>" for a single cell, "3R × 2C" for a range.
  const [gridSel, setGridSel] = useState<{
    rows: number;
    cols: number;
    activeRow: number;
    activeColKey: string;
  } | null>(null);
  // Surveyors / Explorers / Survey date: columns and their popover editor.
  const credit = useDataTableCredit({
    t,
    lineId: selectedLineId,
    rows: gridShotRows,
    shotIndexAt,
    editingBlocked,
  });


  const applyDraftEdit = useCallback((key: number, colKey: string, value: unknown) => {
    setDrafts((prev) =>
      prev.map((draft) => {
        if (draft.key !== key) return draft;
        const d: Record<string, unknown> = { ...draft.data };
        // `undefined` means "drop the field" (a required cell cleared back to
        // missing) - delete the key so completeDraftData/draftMissing treat it
        // as absent and a stale value can't survive into the committed shot. A
        // `null` (cleared optional, e.g. inclination) is kept as an explicit
        // clear. The avg columns fan out to both legs.
        const put = (k: string) => {
          if (value === undefined) delete d[k];
          else d[k] = value;
        };
        if (colKey === AZIMUTH_AVG_KEY) {
          put('azimuth_in');
          put('azimuth_out');
        } else if (colKey === PITCH_AVG_KEY) {
          put('pitch_in');
          put('pitch_out');
        } else {
          put(colKey);
        }
        return { ...draft, data: d as Partial<ShotData> };
      })
    );
  }, []);

  // A required cell cleared to "missing" on a draft row: drop the field so a
  // later auto-commit can't resurrect the value the user just blanked. Edits on
  // real shots keep their model value (nothing to do here).
  const onShotClearMissing = useCallback(
    (rowIndex: number, colKey: string) => {
      if (editingBlocked) return;
      const entry = rowEntries[rowIndex];
      if (entry?.kind === 'draft') applyDraftEdit(entry.draft.key, colKey, undefined);
    },
    [editingBlocked, rowEntries, applyDraftEdit]
  );

  // Discard the draft rows in a grid-row range; the end draft resets to empty
  // instead of disappearing (it is always present).
  const discardDraftRows = useCallback(
    (fromRow: number, toRow: number) => {
      const keys = new Set<number>();
      for (const entry of rowEntries.slice(fromRow, toRow + 1)) {
        if (entry.kind === 'draft') keys.add(entry.draft.key);
      }
      if (keys.size === 0) return;
      setDrafts((prev) =>
        prev.flatMap((d) =>
          keys.has(d.key) ? (respawnsBlank(d) ? [endDraft(draftKeyRef.current--)] : []) : [d]
        )
      );
    },
    [rowEntries]
  );

  // Each draft's still-missing required fields: visible columns tint their
  // draft cell red; hidden ones tint the columns (eye) button and their
  // dropdown row instead, until shown or filled. Inserted drafts surface them
  // immediately; the end draft only once it holds a real value - clearing an
  // optional cell on it leaves `comment: null` behind (see applyDraftEdit) and
  // must not turn the row red.
  const draftMissingByKey = useMemo(() => {
    const map = new Map<number, ReturnType<typeof draftMissing>>();
    for (const d of drafts) map.set(d.key, draftMissing(d, hiddenShotCols, azimuthMode));
    return map;
  }, [drafts, hiddenShotCols, azimuthMode]);
  const draftHiddenProblems = useMemo(() => {
    const union = new Set<string>();
    for (const m of draftMissingByKey.values()) for (const k of m.hiddenProblems) union.add(k);
    return union;
  }, [draftMissingByKey]);

  const shotCellClassName = useCallback(
    (shot: Shot, _rowIndex: number, colKey: string) =>
      shot.id < 0 && draftMissingByKey.get(shot.id)?.cells.has(colKey) ? 'sg-cell-missing' : undefined,
    [draftMissingByKey]
  );

  // Commit a draft once its required fields are present - one at a time; the
  // refresh after create_shot re-runs the effect for the next complete one.
  const draftCommitting = useRef(false);
  useEffect(() => {
    if (!selectedLine || draftCommitting.current) return;
    for (const draft of drafts) {
      const data = completeDraftData(draft);
      if (data === null) continue;
      const { afterShotId, beforeShotId } = commitAnchorArgs(draft, selectedLine.shots);
      draftCommitting.current = true;
      setSource('data-table');
      void createShot(selectedLine.id, data, afterShotId, beforeShotId)
        .then(() =>
          setDrafts((prev) =>
            prev.flatMap((d) =>
              d.key === draft.key ? (respawnsBlank(d) ? [endDraft(draftKeyRef.current--)] : []) : [d]
            )
          )
        )
        .finally(() => {
          draftCommitting.current = false;
        });
      return;
    }
  }, [drafts, selectedLine, createShot]);


  const onShotEdit = useCallback(
    (rowIndex: number, colKey: string, value: unknown) => {
      if (!selectedLine || editingBlocked) return;
      const entry = rowEntries[rowIndex];
      if (!entry) return;
      if (entry.kind === 'draft') {
        applyDraftEdit(entry.draft.key, colKey, value);
        return;
      }
      selectShotRow(entry.shot);
      if (isCreditColumn(colKey)) return credit.applyCell(entry.shot, colKey, value);
      const updates = buildShotUpdates(entry.shot, [{ colKey, value }]);
      if (Object.keys(updates).length > 0) void updateShot(selectedLine.id, entry.shot.id, updates);
    },
    [selectedLine, editingBlocked, rowEntries, selectShotRow, updateShot, applyDraftEdit, credit]
  );

  // Multi-cell paste/fill → one execute_batch (one undo).
  /** Blank row the grid parses and validates pasted values against before this
   *  host has created them. Read, never written. Its id is no draft's key, so
   *  nothing said about a draft (its missing cells) is said about it. */
  const shotGrowRows = useMemo(
    () => ({ growRowTemplate: () => materializeDraft(endDraft(Number.MIN_SAFE_INTEGER)) }),
    []
  );

  /** The part of a batch that lands on draft rows feeds the drafts. */
  const applyDraftEdits = useCallback(
    (edits: CellEdit[]) => {
      // Rows past the end are a paste that ran off the single trailing draft.
      // Give each one its OWN draft, appended in one update, before any edit is
      // applied - otherwise the grid clips them and only the first new shot
      // survives.
      const overflowRows = [...new Set(edits.map((e) => e.row))]
        .filter((row) => row >= rowEntries.length)
        .sort((a, b) => a - b);
      const overflowKeys = new Map<number, number>();
      if (overflowRows.length > 0) {
        // Overflow rows, NOT canonical trailing blanks: end-anchored so the
        // pasted rows stay in order, but each disappears once committed rather
        // than leaving one empty row per pasted row.
        const fresh = overflowRows.map(() => overflowDraft(draftKeyRef.current--));
        overflowRows.forEach((row, i) => overflowKeys.set(row, fresh[i]!.key));
        setDrafts((prev) => [...prev, ...fresh]);
      }
      for (const e of edits) {
        const entry = rowEntries[e.row];
        const key = overflowKeys.get(e.row) ?? (entry?.kind === 'draft' ? entry.draft.key : undefined);
        if (key !== undefined) applyDraftEdit(key, e.colKey, e.value);
      }
    },
    [rowEntries, applyDraftEdit]
  );

  /** Edits on shots are remapped to shots-array indices and commit as one batch.
   *  New rows follow once it is in, never without it: a paste the backend
   *  refuses stays whole in its preview, to be tried again (#917). */
  const shownLineRef = useRef<number | null>(null);
  useEffect(() => {
    shownLineRef.current = selectedLineId;
    return () => { shownLineRef.current = null; };
  }, [selectedLineId]);
  const onShotBatchEdit = useCallback(
    (edits: CellEdit[]): Promise<boolean> | void => {
      if (!selectedLine || editingBlocked) return;
      setSource('data-table');
      const shotEdits = edits.flatMap((e) => {
        const entry = rowEntries[e.row];
        return entry?.kind === 'shot' ? [{ ...e, row: entry.shotIndex }] : [];
      });
      const commands = buildShotUpdateBatch(shotEdits, selectedLine.shots, selectedLine.id);
      if (commands.length === 0) return applyDraftEdits(edits);
      return executeBatch(commands).then(({ success }) => {
        if (!success) return false;
        const forDrafts = edits.some((e) => rowEntries[e.row]?.kind !== 'shot');
        // Another line came on screen meanwhile: there is no row for the new
        // shots here, so the paste stays held and offers them again.
        if (forDrafts && shownLineRef.current !== selectedLine.id) return false;
        applyDraftEdits(edits);
        return true;
      });
    },
    [selectedLine, editingBlocked, rowEntries, executeBatch, applyDraftEdits]
  );

  // A paste with a value a shot cannot take is held in the table (#917).
  const pasteLine = useCallback(
    () => t('grid.held.waitingLine', { line: selectedLineId === null ? '' : currentProse().line(selectedLineId) }),
    [t, selectedLineId]
  );
  const heldPaste = useHeldPaste(`${tableView}:${selectedLineId}`, pasteLine);
  const describeShots = useCallback(
    (from: number, to: number) => {
      if (selectedLineId === null) return null;
      const at = rowEntries.slice(from, to + 1).flatMap((e) => (e.kind === 'shot' ? [e.shotIndex] : []));
      const added = to - from + 1 - at.length;
      const name = (i: number) => currentProse().shotAt(selectedLineId, i);
      const shots = at.length > 1 ? t('dataTable.pasteReport.shotRange', { from: name(at[0]!), to: name(at[at.length - 1]!) }) : at.map(name).join('');
      const fresh = added > 0 ? t('dataTable.pasteReport.newShots', { count: added }) : '';
      return <Prose text={shots && fresh ? t('dataTable.pasteReport.shotsAndNew', { shots, added: fresh }) : shots || fresh} />;
    },
    [rowEntries, selectedLineId, t]
  );
  const reportPaste = usePasteReportToast(TOAST_KEYS.DATA_TABLE_PASTE);
  const shotPastePreview = useMemo(() => {
    const end = rowEntries.findIndex((e) => e.kind === 'draft' && e.draft.anchor === 'end');
    return { ...heldPaste, describe: describeShots, growFrom: end < 0 ? rowEntries.length : end };
  }, [heldPaste, describeShots, rowEntries]);

  const onShotActiveCellChange = useCallback(
    (rowIndex: number) => {
      const entry = rowEntries[rowIndex];
      if (entry?.kind === 'shot') selectShotRow(entry.shot);
    },
    [rowEntries, selectShotRow]
  );

  const onShotRowHover = useCallback(
    (rowIndex: number | null) => {
      if (rowIndex === null || !selectedLine) {
        setHoveredShot(null);
        return;
      }
      const entry = rowEntries[rowIndex];
      setHoveredShot(
        entry?.kind === 'shot' ? { lineId: selectedLine.id, shotId: entry.shot.id } : null
      );
    },
    [rowEntries, selectedLine, setHoveredShot]
  );

  // Map → grid hover tint (the reverse of onShotRowHover; purely visual, so the
  // pair can't feed back into each other).
  const shotHoveredRow = useMemo(() => {
    if (hoveredShot?.lineId !== selectedLineId) return null;
    const idx = rowEntries.findIndex((e) => e.kind === 'shot' && e.shot.id === hoveredShot.shotId);
    return idx >= 0 ? idx : null;
  }, [hoveredShot, rowEntries, selectedLineId]);

  const shotRowClassName = useCallback(
    (shot: Shot, rowIndex: number) => {
      if (shot.id < 0) return 'sg-row-draft';
      const shotIndex = shotIndexAt(rowIndex);
      return selectedLineId !== null && shotIndex !== null && checkShotFrozen(selectedLineId, shotIndex)
        ? 'sg-row-frozen'
        : undefined;
    },
    [selectedLineId, checkShotFrozen, shotIndexAt]
  );

  // "Insert N shots above/below" → blank draft rows anchored at the boundary;
  // they commit (and turn real) once filled.
  const onShotInsertRows = useCallback(
    (beforeIndex: number, count: number) => {
      if (!selectedLine || editingBlocked) return;
      const next = insertDraftsAt(selectedLine.shots, drafts, beforeIndex, count, () => draftKeyRef.current--);
      if (next) setDrafts(next);
    },
    [selectedLine, editingBlocked, drafts]
  );

  // "Remove draft row" appears when the selection covers draft rows only -
  // discarding a draft never asks for confirmation (nothing is stored yet).
  // "Insert Station..." appears for a single selected real shot row long
  // enough to split (#59) - the data table's live equivalent of the map
  // ContextMenu's shot-menu item; kept as the same literal (untranslated)
  // label so the two entry points read identically.
  const shotExtraMenuItems = useCallback(
    ({ fromRow, toRow }: { fromRow: number; toRow: number }) => {
      if (editingBlocked) return [];
      const entries = rowEntries.slice(fromRow, toRow + 1);
      if (entries.length === 0) return [];

      if (entries.every((e) => e.kind === 'draft')) {
        return [
          {
            label: t('dataTable.removeDraft', { count: entries.length }),
            onClick: () => discardDraftRows(fromRow, toRow),
          },
        ];
      }

      const only = entries.length === 1 ? entries[0] : undefined;
      if (
        selectedLine &&
        only?.kind === 'shot' &&
        canSplitShot(only.shot.length)
      ) {
        const { shot } = only;
        const lineId = selectedLine.id;
        const lineName = labels.lineName(lineId);
        return [
          {
            label: 'Insert Station...',
            onClick: () => {
              setSource('data-table');
              openDialog('insert-station', {
                lineId,
                shotId: shot.id,
                shotLength: shot.length,
                lineName,
              });
            },
          },
        ];
      }

      return [];
    },
    [rowEntries, editingBlocked, selectedLine, t, discardDraftRows, openDialog]
  );

  // Delete on a gutter-selected range (or the context menu's "Delete rows"):
  // draft rows in the range are discarded outright (the end draft resets, no
  // confirm - nothing is stored yet). A single real shot routes through the
  // shared position-aware helper (split-vs-shift choice for mid shots), matching
  // the detail panel / map. A contiguous run of >1 real shot opens the
  // bulk-delete flow (or the line-delete confirm when the whole line is
  // selected).
  /** Returns false because this NEVER deletes here: it opens a confirm and the
   *  rows are still on screen until the user answers. The grid collapses the
   *  selection only on a delete that happened, so cancelling the dialog no
   *  longer leaves the rows with their selection gone. */
  const onShotDeleteRows = useCallback(
    (fromRow: number, toRow: number): boolean => {
      if (editingBlocked) notifyIfFileReadOnly();
      if (!selectedLine || editingBlocked) return false;
      setSource('data-table');
      const inRange = rowEntries
        .slice(fromRow, toRow + 1)
        .flatMap((e) => (e.kind === 'shot' ? [{ shot: e.shot, shotIndex: e.shotIndex }] : []));
      discardDraftRows(fromRow, toRow);
      // Draft rows only: those ARE gone, so the collapse is right here.
      if (inRange.length === 0) return true;

      const total = selectedLine.shots.length;
      const lineName = labels.lineName(selectedLine.id);

      if (inRange.length === 1) {
        const only = inRange[0]!;
        const { dialog, data } = getDeleteShotDialog(
          selectedLine.id,
          only.shot.id,
          only.shotIndex === 0,
          only.shotIndex === total - 1,
          total,
          lineName
        );
        openDialog(dialog, data);
        return false;
      }

      const firstIdx = inRange[0]!.shotIndex;
      const lastIdx = inRange[inRange.length - 1]!.shotIndex;
      // Defensive: a discarded draft must not have split the real-shot run (the
      // backend deletes the positional closure [start..end], so a gap would
      // remove unselected shots). Drafts only trail the real shots, so this is
      // unreachable in practice.
      if (lastIdx - firstIdx + 1 !== inRange.length) {
        showToast(t('dataTable.multiDeleteUnsupported'), TOAST_KEYS.DATA_TABLE_DELETE, 'warning');
        return false;
      }

      const { kind } = deriveRangeDeleteParams(firstIdx, lastIdx, total);
      if (kind === 'whole') {
        // Deleting every shot removes the line - reuse the line confirm.
        openDialog('confirm-delete', {
          type: 'line',
          lineId: selectedLine.id,
          lineName,
        });
        return false;
      }

      openDialog('bulk-delete', {
        lineId: selectedLine.id,
        startShotId: inRange[0]!.shot.id,
        endShotId: inRange[inRange.length - 1]!.shot.id,
        shotCount: inRange.length,
        kind,
        lineName,
        startStationIndex: firstIdx,
        endStationIndex: lastIdx + 1,
      });
      // Never deleted here - a dialog is open and the rows are still on screen.
      return false;
    },
    [selectedLine, editingBlocked, rowEntries, discardDraftRows, showToast, t, openDialog]
  );

  const handleCycleShotKind = useCallback(
    (shot: Shot, direction: 1 | -1) => {
      if (!selectedLine || editingBlocked) return;
      const next = nextShotKind(shot.kind, direction);
      // A draft row's id is the draft key: no backend identity yet, so the
      // cycle only touches local state. Otherwise use the same command the
      // context menu and detail panel use - before #27 this path went through
      // the generic `update_shot` while those two used `set_shot_reference`.
      if (shot.id < 0) applyDraftEdit(shot.id, 'kind', next);
      else void setShotKind(selectedLine.id, shot.id, next);
    },
    [selectedLine, editingBlocked, setShotKind, applyDraftEdit]
  );

  const handlePanToShot = useCallback(
    (shot: Shot) => {
      if (selectedLine) {
        setSource('data-table');
        triggerPanToShot(selectedLine.id, shot.id);
      }
    },
    [selectedLine, triggerPanToShot]
  );

  const baseShotColumns = useMemo(
    () =>
      buildShotColumns({
        t,
        precision,
        lineId: selectedLineId,
        geometryReadOnly: editingBlocked,
        isShotFrozen: checkShotFrozen,
        getShotWarnings,
        shotIndexAt,
        onCycleShotKind: handleCycleShotKind,
        labels,
        onResolveWarning: (shotId: number) => {
          if (selectedLineId === null) return;
          // triggerResolveWarning opens the Warnings panel (and exits
          // line-focus / fullscreen) so the resolve view is actually shown.
          triggerResolveWarning(selectedLineId, shotId);
        },
      }),
    // getShotWarnings reads shotWarningsMap (derived from `warnings`); rebuild when
    // warnings change so frozen/warning icons stay current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [t, precision, selectedLineId, editingBlocked, checkShotFrozen, warnings, shotIndexAt, handleCycleShotKind, triggerResolveWarning, labels]
  );
  // The credit columns sit just before the comment, which absorbs the leftover width.
  const shotColumns = useMemo(() => {
    const at = baseShotColumns.findIndex((c) => c.key === 'comment');
    return [...baseShotColumns.slice(0, at), ...credit.columns, ...baseShotColumns.slice(at)];
  }, [baseShotColumns, credit.columns]);

  // Localized grid chrome; rowNoun makes the context menus speak in shots
  // (or stations), not rows.
  const gridLabels = useGridLabels('dataTable.shotNoun');
  const stationGridLabels = useGridLabels('dataTable.stationNoun');

  const shotScrollToRow = useMemo(() => {
    if (scrollToKey === null) return null;
    const idx = rowEntries.findIndex((e) => e.kind === 'shot' && e.shot.id === scrollToKey);
    return idx >= 0 ? idx : null;
  }, [scrollToKey, rowEntries]);

  const selectionIndicator = useMemo(() => {
    if (!gridSel || tableView !== 'shots' || !selectedLine) return null;
    if (gridSel.rows > 1 || gridSel.cols > 1) return `${gridSel.rows}R × ${gridSel.cols}C`;
    const header = shotColumns.find((c) => c.key === gridSel.activeColKey)?.header ?? gridSel.activeColKey;
    return `${header} ${gridSel.activeRow + 1}`;
  }, [gridSel, tableView, selectedLine, shotColumns]);

  // Gutter shows the shot's name pill (`4 → 5`, never an id); double-click
  // pans the map to the shot, as it did on the old id column's pill. A long
  // name is cut with an ellipsis; the tooltip has it whole.
  const shotRowLabel = useCallback(
    (shot: Shot, rowIndex: number) => {
      // Draft rows earn their pill only once they become real shots.
      if (shot.id < 0) return <span className="opacity-50">+</span>;
      const shotIndex = shotIndexAt(rowIndex);
      return selectedLineId !== null && shotIndex !== null ? (
        <span
          className="flex min-w-0 max-w-full"
          onDoubleClick={() => handlePanToShot(shot)}
          title={labels.shotAt(selectedLineId, shotIndex, true)}
          data-testid={`data-table-shot-row-label-${selectedLineId}-${shot.id}`}
        >
          <EntityBlob
            entity="shot"
            lineId={selectedLineId}
            shotEnds={shotPillEnds(labels, selectedLineId, shotIndex)}
            plain={labels.shotAt(selectedLineId, shotIndex)}
            className="min-w-0 max-w-full"
          >
            {labels.shotPillAt(selectedLineId, shotIndex)}
          </EntityBlob>
        </span>
      ) : (
        rowIndex + 1
      );
    },
    [selectedLineId, handlePanToShot, shotIndexAt, labels]
  );

  // --- Stations view (SpreadsheetGrid) --------------------------------------
  // Stations are derived from shots, so only the name and the comment are
  // editable. A commit over several cells is ONE batch (ui-2): its edits on
  // foreign slots and loop ends share one whose-station prompt, and the
  // native ones wait for its answer (`stationGridEdits`).
  const commitStations = useCallback(
    (edits: CellEdit[]) => {
      if (editingBlocked) return null;
      setSource('data-table');
      return commitStationGridEdits(planStationGridEdits(edits, lineStations), { setStationName, updateStationComment, executeBatch });
    },
    [editingBlocked, lineStations, updateStationComment, setStationName, executeBatch]
  );
  const onStationBatchEdit = useCallback((edits: CellEdit[]) => commitStations(edits)?.written, [commitStations]);
  const onStationEdit = useCallback(
    (row: number, colKey: string, value: unknown) => (commitStations([{ row, colKey, value }])?.asked ? EDIT_HELD : undefined),
    [commitStations]
  );
  const stationPastePreview = useMemo(() => {
    const ids = occurrenceIds(lineStations.map((s) => s.id));
    return { ...heldPaste, rowId: (i: number) => ids[i]! };
  }, [heldPaste, lineStations]);

  const onStationActiveCellChange = useCallback(
    (rowIndex: number) => {
      const station = lineStations[rowIndex];
      if (!station) return;
      internalSelectionRef.current = true;
      setSource('data-table');
      setSelection({ type: 'station', stationRef: station.station_ref });
    },
    [lineStations, setSelection]
  );

  const onStationRowHover = useCallback(
    (rowIndex: number | null) => {
      const station = rowIndex !== null ? lineStations[rowIndex] : undefined;
      setHoveredStation(station ? station.station_ref : null);
    },
    [lineStations, setHoveredStation]
  );

  // Map → grid hover tint (mirrors shotHoveredRow).
  const stationHoveredRow = useMemo(() => {
    if (hoveredStation?.line_id !== selectedLineId) return null;
    const idx = lineStations.findIndex(
      (s) => s.station_ref.station_index === hoveredStation.station_index
    );
    return idx >= 0 ? idx : null;
  }, [hoveredStation, lineStations, selectedLineId]);

  const stationScrollToRow = useMemo(() => {
    if (stationScrollToKey === null) return null;
    const idx = lineStations.findIndex(
      (s) => s.station_ref.station_index === stationScrollToKey
    );
    return idx >= 0 ? idx : null;
  }, [stationScrollToKey, lineStations]);

  // GPS (zero-datum) cell click: a station that already is - or is merged
  // with - a zero datum opens the dialog in plain edit mode; the rest open in
  // add-zero-datum mode with the GPS input enabled and focused.
  const handleGpsCellClick = useCallback(
    (station: Station) => {
      setSource('data-table');
      const mergedWithDatum = station.merged_with.some(
        (ref) => findStation(activeStations, ref.line_id, ref.station_index)?.is_zero_datum === true
      );
      if (station.is_zero_datum || mergedWithDatum) {
        openDialog('edit-station', { stationRef: station.station_ref });
      } else {
        openDialog('edit-station', {
          stationRef: station.station_ref,
          forceEnableZeroDatum: true,
          focusGpsInput: true,
        });
      }
    },
    [activeStations, openDialog]
  );

  // Merged/closure picker opened from a connections cell: lists the linked
  // stations as Detail-panel-style links (click selects, hover highlights).
  const [connMenu, setConnMenu] = useState<{ x: number; y: number; station: Station } | null>(null);
  const connMenuRef = useRef<HTMLDivElement | null>(null);
  const connMenuStyle = useCursorMenuPosition(
    connMenu ? { x: connMenu.x, y: connMenu.y } : null,
    connMenuRef,
    {
      zIndex: 50,
      maxWidth: 448,
      remeasureKey: connMenu
        ? `${connMenu.station.station_ref.line_id}:${connMenu.station.station_ref.station_index}:${connMenu.station.merged_with.length}:${connMenu.station.closures_with?.length ?? 0}`
        : '',
    },
  );
  // Close on outside mousedown / external scroll / resize (shared hook): the
  // menu is position:fixed at captured cursor coords, so scroll/resize would
  // otherwise leave it floating at a stale spot. Escape stays separate below.
  useDismissableLayer({
    open: connMenu !== null,
    onDismiss: () => setConnMenu(null),
    contains: [connMenuRef],
    anchorScope: panelRef,
    survivesUnrelatedScroll: true,
  });
  useEffect(() => {
    if (!connMenu) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setConnMenu(null);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [connMenu]);
  const handleConnectionsCellClick = useCallback(
    (station: Station, pos: { x: number; y: number }) => {
      setConnMenu({ ...pos, station });
    },
    []
  );
  const selectLinkedStation = useCallback(
    (ref: StationRef) => {
      setConnMenu(null);
      setHoveredStation(null);
      setSource('data-table');
      setSelection({ type: 'station', stationRef: ref });
    },
    [setSelection, setHoveredStation]
  );

  // The line a connected station belongs to: its name (falling back to
  // "Line N") for the pill, and a click that navigates to that line.
  const getLineName = labels.lineName;
  const selectLinkedLine = useCallback(
    (lineId: number) => {
      setConnMenu(null);
      setHoveredLineId(null);
      setSource('data-table');
      setSelection({ type: 'line', lineId });
    },
    [setSelection, setHoveredLineId]
  );

  // Same anchor rule as the map (MapCanvas): the first zero datum's GPS.
  const project = useProjectStore((s) => s.project);
  const stationGpsOrigin = useMemo(() => {
    const zeroDatum = project?.zero_datums?.[0];
    return zeroDatum?.gps
      ? { latitude: zeroDatum.gps.latitude, longitude: zeroDatum.gps.longitude }
      : null;
  }, [project?.zero_datums]);

  const stationColumns = useMemo(
    () =>
      buildStationColumns({
        t,
        precision,
        geometryReadOnly: editingBlocked,
        gpsOrigin: stationGpsOrigin,
        onGpsCellClick: handleGpsCellClick,
        onConnectionsCellClick: handleConnectionsCellClick,
        labels,
      }),
    [t, precision, editingBlocked, stationGpsOrigin, handleGpsCellClick, handleConnectionsCellClick, labels]
  );

  // Gutter shows the station's name pill (never its position); double-click
  // centers the map on the station, as the row double-click used to.
  const stationRowLabel = useCallback(
    (station: Station) => (
      <span
        className="flex min-w-0 max-w-full"
        onDoubleClick={() => {
          setSource('data-table');
          triggerCenterOnStation(station.station_ref);
        }}
        title={labels.station(station.station_ref, true)}
        data-testid={`data-table-station-row-label-${station.station_ref.line_id}-${station.station_ref.station_index}`}
      >
        <StationBlob
          station={station.station_ref}
          className="min-w-0 max-w-full"
          testId={`data-table-station-pill-${station.station_ref.line_id}-${station.station_ref.station_index}`}
        />
      </span>
    ),
    [triggerCenterOnStation, labels]
  );

  // The grid must fit the panel body EXACTLY: taller and the wrapper clips it
  // (occluded horizontal scrollbar) or grows a second scrollbar. Measure the
  // body instead of hand-summing chrome heights; the observer also tracks the
  // panel's resize drag and its open/close height transition.
  const [rawTables, setRawTables] = useState<string[] | 'unavailable' | null>(null);
  const lastRawTableRef = useRef<string | null>(null);
  const fetchRawTableNames = useCallback(() => {
    invokeIpc<string[]>('get_raw_table_names', undefined, {
      purpose: 'list the saved project file members for the raw data viewer',
    })
      .then((names) => setRawTables(Array.isArray(names) ? names : 'unavailable'))
      .catch(() => setRawTables('unavailable'));
  }, []);
  useEffect(() => {
    if (dataTableFullScreen) fetchRawTableNames();
  }, [dataTableFullScreen, fetchRawTableNames]);
  // Re-list after a save (dirty → clean): the first save of a never-saved
  // project writes its file (and the first save of an old-format one upgrades
  // it to the version 2 `.stalx`), so a list that came back "unavailable" must
  // refresh rather than stay stuck until the user exits and re-enters fullscreen.
  const prevDirtyRawRef = useRef(isDirty);
  useEffect(() => {
    const wasDirty = prevDirtyRawRef.current;
    prevDirtyRawRef.current = isDirty;
    if (dataTableFullScreen && wasDirty && !isDirty) fetchRawTableNames();
  }, [isDirty, dataTableFullScreen, fetchRawTableNames]);
  useEffect(() => {
    if (rawTableSelection) lastRawTableRef.current = rawTableSelection;
    // '' = raw mode entered from the toolbar picker with no table chosen yet.
    if (rawTableSelection === '' && Array.isArray(rawTables) && rawTables.length > 0) {
      const last = lastRawTableRef.current;
      setRawTableSelection(last !== null && rawTables.includes(last) ? last : rawTables[0]!);
    }
  }, [rawTableSelection, rawTables, setRawTableSelection]);

  const gridBodyRef = useRef<HTMLDivElement | null>(null);
  // Fullscreen grid height: the body fills the window independently of
  // dataTableHeight, so it must be measured.
  const [fullScreenGridHeight, setFullScreenGridHeight] = useState<number | null>(null);
  // Chrome height above the grid body (the toolbar row). Cached so the DOCKED grid
  // height can be derived directly from the live dataTableHeight - one render per
  // resize tick, with NO measure→setState→re-render round-trip - while staying exact
  // (the chrome is constant during a vertical drag). The ResizeObserver refreshes it
  // only when it actually changes (toolbar wrap), guarded against sub-pixel churn so
  // a drag doesn't re-render the table via this state.
  const [chromeOffset, setChromeOffset] = useState(CHROME_OFFSET_DEFAULT);
  const dataTableHeightRef = useRef(dataTableHeight);
  dataTableHeightRef.current = dataTableHeight;
  const dataTableFullScreenRef = useRef(dataTableFullScreen);
  dataTableFullScreenRef.current = dataTableFullScreen;
  useEffect(() => {
    const el = gridBodyRef.current;
    if (!el) return undefined;
    const measure = () => {
      const h = el.clientHeight;
      if (dataTableFullScreenRef.current) {
        setFullScreenGridHeight(h);
      } else {
        const offset = Math.max(0, dataTableHeightRef.current - h);
        setChromeOffset((prev) => (Math.abs(prev - offset) > 1 ? offset : prev));
      }
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);
  // Entering/leaving fullscreen changes the body height drastically; measure it
  // synchronously so the fullscreen grid is sized in the same paint (no trailing).
  useLayoutEffect(() => {
    const el = gridBodyRef.current;
    if (el && dataTableFullScreen) setFullScreenGridHeight(el.clientHeight);
  }, [dataTableFullScreen]);
  const gridHeight = dataTableFullScreen
    ? fullScreenGridHeight ?? Math.max(MIN_GRID_HEIGHT, dataTableHeight - CHROME_OFFSET_DEFAULT)
    : Math.max(MIN_GRID_HEIGHT, dataTableHeight - chromeOffset);

  // Unconditional hide (header right-click) - unlike the menu checkbox toggle.
  const hideShotCols = useCallback((keys: string[]) => {
    setHiddenShotCols((prev) => new Set([...prev, ...keys]));
  }, []);
  const hideStationCols = useCallback((keys: string[]) => {
    setHiddenStationCols((prev) => new Set([...prev, ...keys]));
  }, []);

  // Switch an angle family's mode, putting the newly shown columns in the slot
  // of the ones they replace (Avg ↔ In+Out swap in place). Transitions through
  // Off keep every slot - hidden columns remember their position in the order.
  const changeAngleMode = useCallback(
    (family: 'azimuth' | 'inclination', next: 'avg' | 'inout' | 'off') => {
      const current = family === 'azimuth' ? azimuthMode : inclinationMode;
      if (next === current) return;
      if (current !== 'off' && next !== 'off') {
        setShotColumnOrder((prev) =>
          reorderForAngleMode(
            prev,
            shotColumns.map((c) => c.key),
            ANGLE_FAMILY_KEYS[family][current],
            ANGLE_FAMILY_KEYS[family][next]
          )
        );
      }
      (family === 'azimuth' ? setAzimuthMode : setInclinationMode)(next);
    },
    [azimuthMode, inclinationMode, shotColumns]
  );

  // Items of the header right-click menu: angle-family columns get a mode
  // switch and Off; everything else gets a plain hide. Station columns only
  // ever hide (no angle modes there).
  const headerMenuItems = useMemo(() => {
    if (!headerMenu) return [];
    const key = headerMenu.colKey;
    if (tableView === 'stations') {
      const entry = STATION_MENU_COLS.find((c) => c.keys.includes(key));
      const name = entry
        ? t(`dataTable.stationColumnsMenu.${entry.nameKey}`)
        : stationColumns.find((c) => c.key === key)?.header ?? key;
      return [
        {
          label: t('dataTable.headerMenu.hide', { name }),
          onClick: () => hideStationCols(entry ? entry.keys : [key]),
        },
      ];
    }
    const family = (['azimuth', 'inclination'] as const).find((f) => {
      const fam = ANGLE_FAMILY_KEYS[f];
      return (fam.avg as readonly string[]).includes(key) || (fam.inout as readonly string[]).includes(key);
    });
    const items: { label: string; onClick: () => void }[] = [];
    if (family) {
      const onAvg = (ANGLE_FAMILY_KEYS[family].avg as readonly string[]).includes(key);
      items.push({
        label: onAvg ? t('dataTable.headerMenu.showInOut') : t('dataTable.headerMenu.showAverage'),
        onClick: () => changeAngleMode(family, onAvg ? 'inout' : 'avg'),
      });
      items.push({
        label: t('dataTable.headerMenu.hide', { name: t(`dataTable.columnsMenu.${family}`) }),
        onClick: () => changeAngleMode(family, 'off'),
      });
    } else {
      const group = HEADER_HIDE_GROUPS[key] ?? { nameKey: null, keys: [key] };
      const name = group.nameKey
        ? t(`dataTable.columnsMenu.${group.nameKey}`)
        : shotColumns.find((c) => c.key === key)?.header ?? key;
      items.push({
        label: t('dataTable.headerMenu.hide', { name }),
        onClick: () => hideShotCols(group.keys),
      });
    }
    return items;
  }, [headerMenu, tableView, t, changeAngleMode, hideShotCols, shotColumns, stationColumns, hideStationCols]);

  // The column-visibility menu serves whichever view is active, so it reads and
  // writes that view's hidden set. The rows themselves live in ShotColumnsMenu,
  // shared with the new-line dialog and the shot editor; the stations view
  // has a different column domain, so it passes its own rows instead.
  const menuHiddenCols = tableView === 'shots' ? hiddenShotCols : hiddenStationCols;
  const menuToggleCols = tableView === 'shots' ? toggleShotCols : toggleStationCols;
  const stationMenuRows = useMemo(
    () =>
      STATION_MENU_COLS.map(({ keys, nameKey }) => ({
        keys,
        label: t(`dataTable.stationColumnsMenu.${nameKey}`),
      })),
    [t]
  );

  return (
    <div
      ref={panelRef}
      // Fill the Dock's panel body (it owns the size + the open/close slide). A
      // self height + `transition-all` here animated the height over 300ms on
      // every resize tick, so the table visibly lagged the dragged panel edge.
      className="flex flex-col h-full bg-panel border-t border-border"
      data-testid="data-table"
      data-fullscreen={dataTableFullScreen ? 'true' : 'false'}
    >
      {rawTableSelection !== null ? (
        /* Raw-data sub-header: title | raw table name | "as of last save" hint
           (the viewer shows last-saved state, so flag pending edits). */
        <SubHeaderRow>
          <span className="truncate font-medium" data-testid="data-table-title">
            {t('dataTable.title')}
          </span>
          <CenteredPillBand>
            <SubHeaderPickerMenu
              triggerTestId="data-table-raw-table-pill"
              listTestId="data-table-raw-table-menu-list"
              title={t('dataTable.rawTableMenu')}
              options={
                Array.isArray(rawTables)
                  ? rawTables.map((name) => ({ value: name, label: name }))
                  : [
                      {
                        value: '',
                        label:
                          rawTables === 'unavailable'
                            ? t('dataTable.rawData.unavailable')
                            : t('dataTable.rawData.loading'),
                        disabled: true,
                      },
                    ]
              }
              onPick={setRawTableSelection}
              renderTrigger={({ open }) => {
                const chevron = <PillChevron open={open} testId="data-table-raw-table-menu" />;
                return rawTableSelection !== '' ? (
                  <RawTablePill name={rawTableSelection} trailing={chevron} />
                ) : (
                  chevron
                );
              }}
            />
          </CenteredPillBand>
          <div className="flex min-w-0 items-center justify-end">
            {isDirty && (
              <span className="truncate text-text-secondary" data-testid="data-table-raw-dirty-hint">
                {t('dataTable.rawData.asOfLastSave')}
              </span>
            )}
          </div>
        </SubHeaderRow>
      ) : (
      /* Condensed header: title + selection indicator | line pill | view toggle + collapse */
      <SubHeaderRow>
        <div className="flex min-w-0 items-center gap-3">
          <span className="truncate font-medium" data-testid="data-table-title">
            {t('dataTable.title')}
          </span>
          {selectionIndicator && (
            <span
              className="truncate text-text-secondary tabular-nums"
              data-testid="data-table-selection-indicator"
            >
              {selectionIndicator}
            </span>
          )}
        </div>
        <CenteredPillBand>
          {selectedLine && (
            <SubHeaderPickerMenu
              triggerTestId="data-table-line-pill"
              listTestId="data-table-line-menu-list"
              title={t('dataTable.sectionMenu')}
              options={lines.map((s) => ({
                value: String(s.id),
                label: lineDisplayName(s.name),
                dot: s.color,
              }))}
              onPick={(value) => {
                const id = Number(value);
                setSelectedLineId(id);
                setSource('data-table');
                setSelection({ type: 'line', lineId: id });
              }}
              onHoverOption={handleLineHover}
              onHoverTrigger={(over) => handleLineHover(over ? String(selectedLine.id) : null)}
              renderTrigger={({ open }) => (
                <EntityBlob
                  entity="line"
                  lineId={selectedLine.id}
                  className="min-w-0 max-w-full"
                  trailing={<PillChevron open={open} testId="data-table-line-menu" />}
                >
                  {lineDisplayName(selectedLine.name)}
                </EntityBlob>
              )}
            />
          )}
        </CenteredPillBand>
        {/* Controls column. `shrink-0` on the segmented control is load-bearing:
            its `overflow-hidden` (the rounded clip) drops its automatic minimum
            size to zero, which would let this column - and so the "Shots" label -
            collapse instead of the pill. */}
        <div className="flex items-center justify-end gap-3">
          <div
            className="flex shrink-0 items-center rounded border border-border overflow-hidden"
            role="radiogroup"
            aria-label={t('dataTable.title')}
            data-testid="data-table-view-select"
          >
            {(['shots', 'stations'] as const).map((view) => (
              <button
                key={view}
                role="radio"
                aria-checked={tableView === view}
                className={`whitespace-nowrap px-2 py-0.5 ${
                  tableView === view ? 'bg-accent-20 text-text' : 'text-text-secondary hover:bg-accent-10'
                }`}
                onClick={() => handleViewChange(view)}
                data-testid={`data-table-view-${view}`}
              >
                {view === 'shots' ? t('dataTable.viewShots') : t('dataTable.viewStations')}
              </button>
            ))}
          </div>
          <ShotColumnsMenu
            hidden={menuHiddenCols}
            onToggle={menuToggleCols}
            buttonTestId="data-table-columns-menu"
            dropdownTestId="data-table-columns-dropdown"
            anchorScope={panelRef}
            {...(tableView === 'shots'
              ? {
                  extraRows: { warnings: true, lineId: true, shotId: true, credit: true },
                  angleModes: {
                    azimuth: {
                      mode: azimuthMode,
                      onPick: (m) => changeAngleMode('azimuth', m),
                    },
                    inclination: {
                      mode: inclinationMode,
                      onPick: (m) => changeAngleMode('inclination', m),
                    },
                  },
                  problems: draftHiddenProblems,
                }
              : { rowsOverride: stationMenuRows })}
          />
          <OpenInDataButton lineId={selectedLineId} />
          {!dataTableFullScreen && (
            <button
              onClick={enterDataTableFullScreen}
              className="text-text-secondary hover:text-text"
              title={t('dataTable.fullScreen.enter')}
              data-testid="data-table-expand-button"
            >
              <ExpandIcon size={14} />
            </button>
          )}
        </div>
      </SubHeaderRow>
      )}

      {/* Table. Both grids scroll internally and are sized to this body exactly,
          so the wrapper must never scroll alongside them (double scrollbars). */}
      <div ref={gridBodyRef} className="flex-1 overflow-hidden" onKeyDownCapture={credit.onKeyDownCapture}>
          {credit.editor}
          {rawTableSelection !== null ? (
            rawTableSelection === '' ? (
              <div className="flex items-center justify-center h-full text-text-secondary">
                {rawTables === 'unavailable'
                  ? t('dataTable.rawData.unavailable')
                  : t('dataTable.rawData.loading')}
              </div>
            ) : (
              <RawTableView tableName={rawTableSelection} height={gridHeight} />
            )
          ) : selectedLine ? (
            tableView === 'shots' ? (
              <SpreadsheetGrid<Shot>
                key={selectedLineId ?? 'none'}
                columns={shotColumns}
                rows={gridShotRows}
                rowKey={(s) => s.id}
                rowTestId={(s) => `shot-row-${selectedLine.id}-${s.id}`}
                cellTestId={(s, _rowIndex, colKey) => `shot-cell-${selectedLine.id}-${s.id}-${colKey}`}
                locale={numberLocale}
                height={gridHeight}
                onEdit={onShotEdit}
                onBatchEdit={onShotBatchEdit}
                pasteGrowsRows={shotGrowRows}
                onClearMissing={onShotClearMissing}
                onActiveCellChange={onShotActiveCellChange}
                onRowHover={onShotRowHover}
                onPasteReport={reportPaste}
                pastePreview={shotPastePreview}
                onLockedEdit={notifyIfFileReadOnly}
                selectedRow={shotScrollToRow}
                hoveredRow={shotHoveredRow}
                rowClassName={shotRowClassName}
                cellClassName={shotCellClassName}
                rowLabel={shotRowLabel}
                labels={gridLabels}
                gutterWidth={96}
                onSelectionChange={setGridSel}
                onHeaderContextMenu={(colKey, pos) => setHeaderMenu({ ...pos, colKey })}
                {...(editingBlocked ? {} : { onInsertRows: onShotInsertRows })}
                onDeleteRows={onShotDeleteRows}
                extraContextMenuItems={shotExtraMenuItems}
                hiddenColumns={shotHiddenColumns}
                columnOrder={shotColumnOrder}
                onColumnOrderChange={setShotColumnOrder}
                columnWidths={shotColumnWidths}
                onColumnWidthsChange={setShotColumnWidths}
              />
            ) : lineStations.length === 0 ? (
              <div className="flex items-center justify-center h-full text-text-secondary">
                {t('dataTable.stationsEmpty')}
              </div>
            ) : (
              <SpreadsheetGrid<Station>
                key={`stations-${selectedLineId ?? 'none'}`}
                columns={stationColumns}
                rows={lineStations}
                rowKey={(s) => s.station_ref.station_index}
                rowTestId={(s) => `station-row-${s.station_ref.line_id}-${s.station_ref.station_index}`}
                cellTestId={(s, _rowIndex, colKey) =>
                  `station-cell-${s.station_ref.line_id}-${s.station_ref.station_index}-${colKey}`
                }
                locale={numberLocale}
                height={gridHeight}
                onEdit={onStationEdit}
                onBatchEdit={onStationBatchEdit}
                onPasteReport={reportPaste}
                pastePreview={stationPastePreview}
                allowCellMove={false}
                onLockedEdit={notifyIfFileReadOnly}
                onActiveCellChange={onStationActiveCellChange}
                onRowHover={onStationRowHover}
                selectedRow={stationScrollToRow}
                hoveredRow={stationHoveredRow}
                rowLabel={stationRowLabel}
                labels={stationGridLabels}
                gutterWidth={96}
                onHeaderContextMenu={(colKey, pos) => setHeaderMenu({ ...pos, colKey })}
                hiddenColumns={stationHiddenColumns}
                columnOrder={stationColumnOrder}
                onColumnOrderChange={setStationColumnOrder}
                columnWidths={stationColumnWidths}
                onColumnWidthsChange={setStationColumnWidths}
              />
            )
          ) : (
            <div className="flex items-center justify-center h-full text-text-secondary">
              {t('dataTable.selectSection')}
            </div>
          )}
      </div>
      {connMenu && (
        <div
          ref={connMenuRef}
          data-dropdown-open
          className="fixed z-50 min-w-56 max-w-md w-max overflow-y-auto rounded border border-border bg-panel p-2 text-xs shadow-lg"
          style={connMenuStyle}
          onMouseDown={(e) => e.stopPropagation()}
          data-testid="data-table-conn-menu"
        >
          {connMenu.station.merged_with.length > 0 && (
            <>
              <div className="px-1 pb-1 text-text-secondary">{t('dataTable.connMenu.merged')}</div>
              <ul className="space-y-0.5 pb-1">
                {connMenu.station.merged_with.map((ref) => (
                  <li
                    key={`m-${ref.line_id}-${ref.station_index}`}
                    className="flex items-center gap-1.5"
                  >
                    <DetailLink
                      type="line"
                      target={{ lineId: ref.line_id }}
                      displayText={getLineName(ref.line_id)}
                      pillLabel={getLineName(ref.line_id)}
                      testId={`conn-merged-line-${ref.line_id}-${ref.station_index}-link`}
                      onSelect={() => selectLinkedLine(ref.line_id)}
                      onHoverStart={() => setHoveredLineId(ref.line_id)}
                      onHoverEnd={() => setHoveredLineId(null)}
                    />
                    <DetailLink
                      type="station"
                      target={{ lineId: ref.line_id, position: ref.station_index }}
                      displayText={labels.station(ref, true)}
                      pillLabel={labels.stationPill(ref)}
                      onSelect={() => selectLinkedStation(ref)}
                      onHoverStart={() => setHoveredStation(ref)}
                      onHoverEnd={() => setHoveredStation(null)}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          {connMenu.station.closures_with && connMenu.station.closures_with.length > 0 && (
            <>
              <div className="px-1 pb-1 text-text-secondary">{t('dataTable.connMenu.closures')}</div>
              <ul className="space-y-0.5">
                {connMenu.station.closures_with.map((c) => (
                  <li
                    key={`c-${String(c.closure_id)}-${c.station_ref.line_id}-${c.station_ref.station_index}`}
                    className="flex items-center gap-1.5"
                  >
                    <DetailLink
                      type="line"
                      target={{ lineId: c.station_ref.line_id }}
                      displayText={getLineName(c.station_ref.line_id)}
                      pillLabel={getLineName(c.station_ref.line_id)}
                      testId={`conn-closure-line-${String(c.closure_id)}-${c.station_ref.line_id}-${c.station_ref.station_index}-link`}
                      onSelect={() => selectLinkedLine(c.station_ref.line_id)}
                      onHoverStart={() => setHoveredLineId(c.station_ref.line_id)}
                      onHoverEnd={() => setHoveredLineId(null)}
                    />
                    <DetailLink
                      type="station"
                      target={{ lineId: c.station_ref.line_id, position: c.station_ref.station_index }}
                      displayText={labels.station(c.station_ref, true)}
                      pillLabel={labels.stationPill(c.station_ref)}
                      onSelect={() => selectLinkedStation(c.station_ref)}
                      onHoverStart={() => setHoveredStation(c.station_ref)}
                      onHoverEnd={() => setHoveredStation(null)}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {headerMenu && (
        <div
          ref={headerMenuRef}
          className="fixed z-50 w-44 rounded border border-border bg-panel p-1 text-xs shadow-lg overflow-y-auto"
          style={headerMenuStyle}
          onMouseDown={(e) => e.stopPropagation()}
          data-dropdown-open
          data-testid="data-table-header-menu"
        >
          {headerMenuItems.map((item, index) => (
            <button
              key={item.label}
              data-testid={`data-table-header-menu-item-${index}`}
              className="block w-full rounded px-2 py-0.5 text-left hover:bg-accent-10"
              onClick={() => {
                item.onClick();
                setHeaderMenu(null);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

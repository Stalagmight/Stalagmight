import { useCollaboratorsSync } from '../../store/speleoCollaboratorsStore';
import { lineDisplayName } from '../../utils/stationIdentity';
import { findLineById } from '../../utils/findStation';
import { LeftWorkspace } from './LeftWorkspace';
import { useSpeleoTabState } from './workspaceTabIcons';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useKeyboardShortcuts } from '../../hooks/useKeyboardShortcuts';
import { useOnboardingStep } from '../../hooks/useOnboardingStep';
import { useProject } from '../../hooks/useProject';
import { useAutoSave } from '../../hooks/useAutoSave';
import { SaveStatus } from './SaveStatus';
import { useProjectStore } from '../../store/projectStore';
import { useHeldPasteSteps } from '../../store/pastePreviewStore';
import { selectProjectModified } from '../../store/projectFileStatusActions';
import { useGasPlanStore } from '../../store/gasPlanStore';
import { isEditableMode, PANEL_FIELDS, useUIStore, type PanelId, type PanelMode } from '../../store/uiStore';
import type { LineId } from '../../types/project';
import { useShallow } from 'zustand/react/shallow';
import { ErrorBoundary } from '../common/ErrorBoundary';
import { MapAttribution } from '../Map/MapAttribution';
import Toolbar from './Toolbar';
import { SpeleoBanner } from './SpeleoBanner';
import { publishChromeMetrics } from './chromeMetrics';
import SectionsPanel from './SectionsPanel';
import DetailPanel from './DetailPanel';
import { GasPlanPanel } from './GasPlanPanel';
import { PlanTablesPanel } from './PlanTablesPanel';
import { ExportPanel } from './ExportPanel';
import ExportPreview from '../Dialogs/ExportPreview';
import { useExportStore } from '../../store/exportStore';
import DataTable from './DataTable';
import MapCanvas from '../Map/MapCanvas';
import { useDataWorkspaceStore } from '../DataWorkspace/store';
import { DATA_SPLIT_MIN_WIDTH, DATA_WORKSPACE_MIN_WIDTH, DataModeLayout } from './DataModeLayout';
import { BackToDataChip } from '../DataWorkspace/BackToDataChip';
import { useDataWorkspaceViewPersistence } from '../DataWorkspace/useDataWorkspaceViewPersistence';
import {
  PANEL_SIZE_BOUNDS,
  DETAIL_REVEAL_AUTOCLOSE_MS,
  MAP_MIN_WIDTH,
  MAP_MIN_HEIGHT,
  DATA_DOCK_TAB_INSET,
  DATA_DOCK_TAB_FALLBACK_INSET,
  LEFT_WORKSPACE_MIN_WIDTH,
} from './layoutConstants';
import { useSidePanelSqueeze, useDataPanelSqueeze, resolveResize } from './sidePanelSqueeze';
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, ChevronUpIcon } from '../common/icons';
import { usePanelReveal } from './usePanelReveal';
import { Dock, BAR } from './Dock';
import { inProjectImportFilters } from '../../utils/fileDialogs';
import { pickAndRoute } from '../../utils/openOrImport';
import { useProjectMenuItems } from './useProjectMenuItems';
import { setSource, withTrackingSuppressed, withPersistSuppressed, setProjectActionSource } from '../../utils/telemetry';
import { useTranslation } from 'react-i18next';
import { formatFixed, formatNumber } from '../../i18n/format';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useSatelliteImagery } from '../../hooks/useSatelliteImagery';

// #50: after double-click collapses the side panels, the map grows. fitToLine
// reads the container size at call time, so re-fit once the layout has reflowed
// and MapLibre's ResizeObserver has resized the map (a couple of frames). This
// lives here rather than in SectionsPanel, which unmounts when it collapses.
const LINE_FOCUS_REFIT_DELAY_MS = 180;

// The left dock tab extends one min-w-7 beyond its spacer.
const DATA_TAB_RAIL = 28;

// Top offsets (px) for the side opener tabs, aligning each tab with its panel's
// header/content divider. These track the panel header layout - revisit if the
// header height or the top-left map controls change. (The webview UI zoom scales
// these uniformly with the header, so they stay aligned under zoom.)
const SECTIONS_TAB_TOP = 40; // just below the top-left "Fit to view" button (bottom ≈ 32px)
const DETAILS_TAB_TOP = 79; // aligned to the Details panel's header/content divider

// Opener-tab arrow glyphs. Module-level constant elements (immutable, depend on
// nothing) so their identity is stable across renders - required for the memoized
// <Dock> to skip reconciliation during a sibling's resize drag (a fresh element
// each render would otherwise bust the memo every ~16ms).
const CHEVRON_RIGHT = <ChevronRightIcon size={14} />;
const CHEVRON_LEFT = <ChevronLeftIcon size={14} />;
const CHEVRON_UP = <ChevronUpIcon size={14} />;
const CHEVRON_DOWN = <ChevronDownIcon size={14} />;

/**
 * What a placement adds to a panel's dimmed wrapper. `pointer-events-none` stops
 * the mouse only: a grid cell or a button that kept the focus would still take
 * keys. Constants, so the memoized panels keep their identity.
 */
const INERT = { inert: '' };
const NOT_INERT = {};

export default function SingleSystemView() {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  useKeyboardShortcuts();
  // The linked SpeleoDB project's collaborators, fetched in the background for
  // the surveyor / explorer suggestions.
  useCollaboratorsSync();
  // The Data workspace's persisted view (map pane open + width, columns, tint)
  // is loaded here, for as long as a project view is open - not by the
  // workspace, which mounts only in Data: there the first frame would lay out
  // the map pane (and the toolbar decide on its tools) from the defaults.
  useDataWorkspaceViewPersistence();

  const {
    project,
    stats,
    handleSaveProject: rawSave,
    canUndo,
    canRedo,
    undo,
    redo,
  } = useProject();
  const heldPasteSteps = useHeldPasteSteps();

  const isModified = useProjectStore(selectProjectModified);
  const autoSave = useAutoSave();
  const saveFailed = autoSave.status === 'error';
  // Red wash in the status bar's bottom-right corner only when a save failed -
  // spans the full bar height and fades right→left across ~18% of its width.
  const statusBarGradient = saveFailed
    ? 'linear-gradient(to left, rgba(248, 113, 113, 0.30), transparent 18%)'
    : undefined;
  const placementModeActive = useUIStore((s) => s.placementMode !== null);
  // Top-level workspace mode (#38, the workspace-mode reframe). Survey shows the editable data
  // table + detail panel; Data puts its full-project table over (or beside) the map and shows
  // neither dock; Plan swaps the right Dock for the gas setup sidebar and the bottom Dock for
  // the tabbed plan tables; Export swaps the right Dock for the export panel and hides the
  // bottom table. The carousel owns Survey/Data/Plan; setView()/setColorMode leave a read-only
  // mode. The left Sections Dock is Survey-only (the other modes show SpeleoDB on request).
  const appMode = useUIStore((s) => s.appMode);
  const splitData = useDataWorkspaceStore((s) => appMode === 'data' && s.mapPaneOpen);
  // Undo takes a staged paste back (`takeBackStagedPaste`), history or not.
  const pasteStaged = useDataWorkspaceStore((s) => appMode === 'data' && s.stagedPaste !== null);
  const workspace = useUIStore((s) => s.leftWorkspace);
  const outsideSurvey = useUIStore((s) => s.speleoOutsideSurvey);
  const revealNonce = useUIStore((s) => s.speleoRevealNonce);
  // One floor for both tabs: the panel keeps its width when the tab changes.
  const workspaceMin = LEFT_WORKSPACE_MIN_WIDTH;
  const openPath = project?.file_path;
  const previousPath = useRef(openPath);
  useLayoutEffect(() => {
    if (previousPath.current !== openPath) useUIStore.getState().resetLeftWorkspace();
    previousPath.current = openPath;
  }, [openPath]);
  // R9/R10 (#395): the bottom Cylinders/DPV/Segments/Profile panel belongs to the full rig, which
  // only exists once the diver has answered "Where does this dive start?".
  const gasOriginChosen = useGasPlanStore((s) => s.originChosen);
  // Drives the imagery attribution overlay below; MapCanvas adds and removes the
  // satellite source off this same flag.
  const showSatellite = useUIStore((s) => s.showSatellite);
  const imagery = useSatelliteImagery();
  // Right inset (px) putting the imagery attribution bar flush against the left
  // edge of the Data dock's tab.
  //
  // Measured rather than computed. The tab's own `tabInset` is relative to the
  // Data overlay, which is portaled to Main with its own left/right offsets, so
  // it does not line up with this column's right edge; and the tab's width moves
  // with its contents (label when closed, pin + close icons when open) and with
  // webview text-zoom. Arithmetic on either left a visible gap.
  const mapAreaRef = useRef<HTMLDivElement>(null);
  const dataTabLeftRef = useRef<number | null>(null);
  const [attributionRight, setAttributionRight] = useState(DATA_DOCK_TAB_FALLBACK_INSET);

  const syncAttributionInset = useCallback(() => {
    const host = mapAreaRef.current;
    const tabLeft = dataTabLeftRef.current;
    if (!host || tabLeft === null) return;
    // Both edges in viewport coordinates, so the overlay's own offsets cancel.
    setAttributionRight(Math.max(0, Math.round(host.getBoundingClientRect().right - tabLeft)));
  }, []);

  const handleDataTabBounds = useCallback((rect: DOMRect) => {
    dataTabLeftRef.current = rect.left;
    syncAttributionInset();
  }, [syncAttributionInset]);

  // The tab observer above fires when the TAB changes; this covers the other
  // half - the map column itself resizing as side panels open or drag.
  useEffect(() => {
    const host = mapAreaRef.current;
    if (!host || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncAttributionInset);
    observer.observe(host);
    return () => observer.disconnect();
  }, [syncAttributionInset]);

  // Pin the bottom Dock open the moment the origin is chosen in Plan mode (it is
  // hidden entirely before that - see the Dock render condition below). Inlined
  // setState (not a toggle action) because a mode-forced open is not a user
  // action: it must never persist via savePanelLayout, or the user's real
  // closed-panel preference gets silently overwritten on disk. setAppMode used to
  // do this unconditionally on Plan entry (#241); staged entry moved it here.
  useEffect(() => {
    if (appMode === 'plan' && gasOriginChosen) {
      useUIStore.setState({ dataTableOpen: true, dataTableMode: 'pin' });
    }
  }, [appMode, gasOriginChosen]);

  // Export mode shows a large WYSIWYG export preview over the map area; it
  // mirrors the inline ExportControls options via the shared export store.
  const exportPreviewType = useExportStore((s) => s.exportType);
  const exportImageOptions = useExportStore((s) => s.imageOptions);

  // Opening the message dialog leaves local autosave running.
  const handleSaveProject = rawSave;

  // Toolbar "Import" button - `.dmp` and `.stalx` only (#508, #674), matching the
  // hamburger Import row and Ctrl+I: with a project open, Import means adding
  // data to it. The other survey formats would only ever reach the "import as new
  // project?" confirm and belong to the hamburger's Open / Import row, which
  // keeps the full unified picker. A `.stalx` asks open-or-add. Still routed through
  // the shared router, so the read-only guard and its fix-it prompt apply.
  const handleImportDmp = useCallback(async () => {
    setProjectActionSource('toolbar');
    await pickAndRoute(inProjectImportFilters(), 'Import Failed', { importDoor: true });
  }, []);

  // Hamburger menu items (file/project actions). Built here so it can use the
  // autosave-aware wrapped save.
  const menuItems = useProjectMenuItems({ onSave: handleSaveProject, saveFailed });

  const {
    sectionsPanelWidth,
    detailPanelWidth,
    dataTableHeight,
    dataTableFullScreen,
    focusedLineId,
    exitLineFocus,
    setFocusedLine,
    selection,
    triggerZoomToLine,
    triggerFitToBounds,
    setSectionsPanelWidth,
    setDetailPanelWidth,
    setDataTableHeight,
    savePanelSizes,
  } = useUIStore(useShallow((s) => ({
    sectionsPanelWidth: s.sectionsPanelWidth,
    detailPanelWidth: s.detailPanelWidth,
    dataTableHeight: s.dataTableHeight,
    dataTableFullScreen: s.dataTableFullScreen,
    focusedLineId: s.focusedLineId,
    exitLineFocus: s.exitLineFocus,
    setFocusedLine: s.setFocusedLine,
    selection: s.selection,
    triggerZoomToLine: s.triggerZoomToLine,
    triggerFitToBounds: s.triggerFitToBounds,
    setSectionsPanelWidth: s.setSectionsPanelWidth,
    setDetailPanelWidth: s.setDetailPanelWidth,
    setDataTableHeight: s.setDataTableHeight,
    savePanelSizes: s.savePanelSizes,
  })));

  // The Data panel's overlay is portaled to this Main element so it can span the
  // full width (past the center column's side insets). It stops at a pinned-open
  // side panel's edge; otherwise it fills to the window edge when the Data panel
  // is open (covering the gap left by a compressed side bar), or sits between the
  // closed bars (BAR inset) when the Data panel is itself closed. It is also the
  // element the side-panel squeeze measures (its width IS the row that has to fit
  // both panels plus the map).
  const [mainEl, setMainEl] = useState<HTMLDivElement | null>(null);

  // #260: viewport-driven squeeze. Which panels currently reflow the map is read
  // straight from the PERSISTED mode/open (a hover-floating panel overlays the map
  // and costs no layout width), so this is computable before the reveal hooks run
  // and there is no circular dependency between "am I collapsed" and "am I open".
  const speleoTabState = useSpeleoTabState();
  const sectionsUnuploaded = speleoTabState === 'unuploaded';

  const sectionsPinnedOpen = useUIStore((s) => s.sectionsPanelMode === 'pin' && s.sectionsPanelOpen);
  const detailPinnedOpen = useUIStore((s) => s.detailPanelMode === 'pin' && s.detailPanelOpen);
  const sectionsPresent = isEditableMode(appMode) || outsideSurvey;
  const squeezeSections = useMemo(
    () => ({
      width: Math.max(workspaceMin, sectionsPanelWidth),
      min: workspaceMin,
      present: sectionsPresent,
      pinnedOpen: sectionsPinnedOpen,
    }),
    [sectionsPanelWidth, sectionsPresent, sectionsPinnedOpen, workspaceMin],
  );
  // Data renders no right dock, so it claims no width there either.
  const detailPresent = appMode !== 'data';
  const squeezeDetail = useMemo(
    () => ({
      width: detailPanelWidth,
      min: PANEL_SIZE_BOUNDS.detail.min,
      present: detailPresent,
      pinnedOpen: detailPinnedOpen,
    }),
    [detailPanelWidth, detailPinnedOpen, detailPresent],
  );
  const squeeze = useSidePanelSqueeze(mainEl, {
    // Squeeze the dock before it takes the space needed by the table and map.
    mapMinWidth: appMode === 'data'
      ? DATA_TAB_RAIL + (splitData ? DATA_SPLIT_MIN_WIDTH : DATA_WORKSPACE_MIN_WIDTH)
      : MAP_MIN_WIDTH,
    barWidth: BAR,
    sections: squeezeSections,
    detail: squeezeDetail,
  });
  // Display-only widths: these feed the Docks' rendered size, NEVER the store or
  // savePanelSizes (see sidePanelSqueeze).
  const sectionsDisplayWidth = squeeze.sections.width;
  const detailDisplayWidth = squeeze.detail.width;

  // The same squeeze on the VERTICAL axis (#260). The original fix covered only
  // the width, but `dataTableHeight` has the identical shape: persisted in pixels
  // up to 500, against a Main box that shrinks with the UI zoom, with a
  // `flex-shrink-0` spacer that beats the `flex-1` map wrapper outright - so at
  // 250% zoom (Main ~330 CSS px) the map collapsed to 0px, both side opener bars
  // got height-0 overlays, and the Data tab was clipped above Main's top, leaving
  // no way to close the panel again without zooming back out.
  const dataPinnedOpen = useUIStore((s) => s.dataTableMode === 'pin' && s.dataTableOpen);
  const dataSqueeze = useDataPanelSqueeze(mainEl, {
    height: dataTableHeight,
    min: PANEL_SIZE_BOUNDS['data-table'].min,
    mapMinHeight: MAP_MIN_HEIGHT,
    // Fullscreen is a deliberate, explicit "cover everything" state, so it is
    // exempt: there is no map row to protect while it is on.
    pinnedOpen: dataPinnedOpen && !dataTableFullScreen,
  });
  // Display-only height, used everywhere `dataTableHeight` fed layout: the Dock's
  // own size AND the two side Docks' `closedBottomInset`, which were both passing
  // the unclamped persisted value.
  const dataDisplayHeight = dataSqueeze.height;

  // Two-mode (hover/pin) reveal state for each panel. The store holds the
  // persisted mode/open; these hooks add transient hover visibility + handlers.
  // `forcedClosed` layers the transient viewport collapse on top without touching
  // either persisted field.
  const sectionsReveal = usePanelReveal('sections', { forcedClosed: squeeze.sections.collapsed });
  useEffect(() => {
    useUIStore.setState({ leftWorkspaceVisible: sectionsPresent && sectionsReveal.isOpen });
  }, [sectionsPresent, sectionsReveal.isOpen]);
  const revealLeft = sectionsReveal.revealTemporarily;
  const sectionsOpenRef = useRef(sectionsReveal.isOpen);
  sectionsOpenRef.current = sectionsReveal.isOpen;
  const lastReveal = useRef(revealNonce);
  useLayoutEffect(() => {
    if (lastReveal.current === revealNonce) return;
    lastReveal.current = revealNonce;
    if (!sectionsOpenRef.current) revealLeft();
    const frame = requestAnimationFrame(() => document.getElementById('workspace-tab-speleodb')?.focus());
    return () => cancelAnimationFrame(frame);
  }, [revealNonce, revealLeft]);
  // A New Section row asks for its name in the Sections panel, which a line's
  // menu on the map can be opened without: show the panel while it does.
  // Only a closed panel is revealed: a temporary reveal of an open one would
  // outlive it, floating the panel open again when it is next closed.
  const pendingNewSectionId = useUIStore((s) => s.pendingNewSection?.id ?? null);
  useLayoutEffect(() => {
    if (pendingNewSectionId !== null && !sectionsOpenRef.current) revealLeft();
  }, [pendingNewSectionId, revealLeft]);
  const detailReveal = usePanelReveal('detail', { forcedClosed: squeeze.detail.collapsed });
  const dataReveal = usePanelReveal('data-table', { forcedClosed: dataSqueeze.collapsed });

  // #260: a drag on a SQUEEZED panel is measured against the squeezed rendering,
  // so a size above the clamp is unreachable and must not be persisted - see
  // `resolveResize`, which states the rule next to the display-only one it is the
  // other half of. It CLAMPS rather than refusing: the drag mutates its own inputs,
  // so a shrink-then-grow could end on an unreachable number and a refusal there
  // discarded the reachable part of the same drag too.
  //
  // Read through a ref rather than deps: these props feed useResizeHandle, which
  // re-binds its listeners whenever their identity changes, and the display size
  // moves ~60x/s during an unsqueezed drag.
  const squeezeRef = useRef({
    sections: { display: 0, user: 0 },
    detail: { display: 0, user: 0 },
    data: { display: 0, user: 0 },
  });
  squeezeRef.current = {
    sections: { display: sectionsDisplayWidth, user: Math.max(workspaceMin, sectionsPanelWidth) },
    detail: { display: detailDisplayWidth, user: detailPanelWidth },
    data: { display: dataDisplayHeight, user: dataTableHeight },
  };
  /** The size to write for `size`, clamped to what this drag could reach on screen. */
  const resolveSize = useCallback((axis: 'sections' | 'detail' | 'data', size: number) => {
    const { display, user } = squeezeRef.current[axis];
    return resolveResize(display, user, size);
  }, []);

  // Stable onResizeEnd handlers per Dock so handleProps identity stays stable
  // through a drag (these props feed useResizeHandle, which re-binds listeners
  // when they change). Inline arrows would be re-created every render - including
  // the ~60×/s store-width updates during the drag itself.
  const applySectionsWidth = useCallback(
    (size: number) => {
      setSectionsPanelWidth(resolveSize('sections', size));
    },
    [resolveSize, setSectionsPanelWidth],
  );
  const applyDetailWidth = useCallback(
    (size: number) => {
      setDetailPanelWidth(resolveSize('detail', size));
    },
    [resolveSize, setDetailPanelWidth],
  );
  const applyDataHeight = useCallback(
    (size: number) => {
      setDataTableHeight(resolveSize('data', size));
    },
    [resolveSize, setDataTableHeight],
  );
  const handleSectionsResizeEnd = useCallback(
    (size: number) => {
      savePanelSizes('sections', resolveSize('sections', size));
    },
    [resolveSize, savePanelSizes],
  );
  const handleDetailResizeEnd = useCallback(
    (size: number) => {
      savePanelSizes('detail', resolveSize('detail', size));
    },
    [resolveSize, savePanelSizes],
  );
  // Don't persist the temporary focus-mode height (#50): exit restores the prior
  // height only in memory, so a focus-time drag must not leak to config.
  const handleDataResizeEnd = useCallback(
    (size: number) => {
      if (focusedLineId === null) savePanelSizes('data-table', resolveSize('data', size));
    },
    [resolveSize, savePanelSizes, focusedLineId],
  );

  // Programmatic Details reveal (jump-to-warning from the data table). The store
  // bumps detailRevealNonce ONLY in hover mode (pin mode is revealed by opening
  // the panel in the store directly), so float it open like a hover and arm an
  // auto-close - the reveal isn't driven by a pointer over the panel, so without
  // this it could float open indefinitely. Lives here, not in usePanelReveal, so
  // only the Details panel carries the subscription (the others never need it).
  const detailRevealNonce = useUIStore((s) => s.detailRevealNonce);
  const detailRevealSeen = useRef(detailRevealNonce);
  const { onRegionEnter: revealDetail, scheduleClose: scheduleDetailClose } = detailReveal;
  useEffect(() => {
    if (detailRevealNonce === detailRevealSeen.current) return;
    detailRevealSeen.current = detailRevealNonce;
    revealDetail();
    scheduleDetailClose(DETAIL_REVEAL_AUTOCLOSE_MS);
  }, [detailRevealNonce, revealDetail, scheduleDetailClose]);

  // Which panel (if any) is being resized - at most one at a time, so a single
  // enum replaces three parallel booleans. Drives each panel's edge that follows a
  // sibling so it can track live (no transition lag): the side bars follow the Data
  // panel's height, and the Data overlay's left/right follow the side panels' widths.
  const [resizingPanel, setResizingPanel] = useState<PanelId | null>(null);
  // Stable per-panel callback for a Dock's onResizingChange. Clears only when the
  // panel that set the flag reports it ended, so a stray end-notification from a
  // different Dock can't wipe the active one. Stable identity (the Docks are
  // memoized) so it isn't re-created on the ~60×/s resize-tick re-renders.
  const setPanelResizing = useCallback(
    (panel: PanelId, resizing: boolean) =>
      setResizingPanel((prev) => (resizing ? panel : prev === panel ? null : prev)),
    [],
  );
  const onSectionsResizing = useCallback((r: boolean) => setPanelResizing('sections', r), [setPanelResizing]);
  const onDataResizing = useCallback((r: boolean) => setPanelResizing('data-table', r), [setPanelResizing]);
  const onDetailResizing = useCallback((r: boolean) => setPanelResizing('detail', r), [setPanelResizing]);
  const dataResizing = resizingPanel === 'data-table';
  const sidePanelResizing = resizingPanel === 'sections' || resizingPanel === 'detail';
  // Stop the Data overlay at ANY open side panel's edge - pinned OR hover-floating
  // (both render the full panel at its persisted width); only fill to the window
  // edge when the side is minimized and the Data panel is open, else sit between
  // the closed bars. (isOpen, not isPinnedOpen, or a floating side panel overlaps
  // the Data panel and hides its tab.)
  // Outside Survey the Sections Dock is not rendered at all (see the appMode gate below), so there
  // is neither a panel nor a closed bar on the left to stop at - the bottom panel must reach the
  // window edge. `sectionsReveal.isOpen` still reports the PERSISTED survey-mode state, which is
  // exactly why Plan's cylinders bar used to sit indented by a panel that was not there (#298).
  // Inside Survey it is the display width, i.e. the width each Dock is actually RENDERING at in
  // its current state - squeezed while it reflows the map, and the user's own width (capped at
  // Main, never the raw persisted value) while it floats over it - so the Data overlay stops at
  // the panel edge the user can see rather than at a width nothing on screen has. Note a
  // viewport-collapsed panel still reports that same width: it is what the panel renders at if
  // the user floats it open, and while it is NOT open neither branch below reads it.
  const dataOverlayLeft =
    !sectionsPresent
      ? 0
      : sectionsReveal.isOpen
        ? sectionsDisplayWidth
        : dataReveal.isOpen
          ? 0
          : BAR;
  const dataOverlayRight = detailReveal.isOpen
    ? detailDisplayWidth
    : dataReveal.isOpen
      ? 0
      : BAR;

  // #50: name shown in place of the project name while focused on one line.
  // A single lookup drives both existence (the auto-exit effect) and the name.
  // Memoized: SingleSystemView re-renders ~60×/s during a panel-resize drag (it
  // subscribes to the panel width/height being mutated each tick), so the O(n)
  // .find() must not re-scan project.lines every frame when focus is active.
  const focusedLine = useMemo(
    () =>
      focusedLineId !== null
        ? findLineById(project?.lines, focusedLineId) ?? null
        : null,
    [focusedLineId, project?.lines],
  );
  const focusedLineExists = focusedLine !== null;
  const focusedLineName =
    focusedLineId !== null
      ? lineDisplayName(focusedLine?.name)
      : null;

  // The line that owns the current selection (line / shot / station) - the
  // same mapping the data table uses to pick its line.
  const selectedLineId: LineId | undefined =
    selection?.type === 'line' || selection?.type === 'shot'
      ? selection.lineId
      : selection?.type === 'station'
        ? selection.stationRef?.line_id
        : undefined;

  // #50: adjust the map once the layout settles, after the side panels collapse
  // (entry) or return (exit). ENTRY (null -> id) frames the focused line in the
  // enlarged map; EXIT (id -> null) returns to a neutral whole-map overview
  // (fit-to-bounds) rather than staying zoomed into the line. NOT on a follow
  // (id -> id'), so clicking another line never re-zooms - consistent with
  // single-click no longer moving the map. Lives here (not in SectionsPanel,
  // which unmounts on collapse) so the timer survives the panel mount/unmount.
  const prevFocusedRef = useRef<LineId | null>(null);
  const focusedLineIdRef = useRef<LineId | null>(focusedLineId);
  focusedLineIdRef.current = focusedLineId;
  const refitTimerRef = useRef<number | null>(null);
  useEffect(() => {
    const prev = prevFocusedRef.current;
    prevFocusedRef.current = focusedLineId;
    const transition =
      prev === null && focusedLineId !== null
        ? 'enter'
        : prev !== null && focusedLineId === null
          ? 'exit'
          : null; // follow / no transition
    // A follow (id -> id') deliberately doesn't re-frame the map, and crucially
    // must NOT cancel a still-pending ENTER re-fit either: the entry timer reads
    // the latest focused id at fire time, so a quick follow during the settle
    // window still frames the line the user landed on instead of dropping the
    // zoom. So leave any pending timer untouched on a follow.
    if (transition === null) return;
    if (refitTimerRef.current !== null) window.clearTimeout(refitTimerRef.current);
    refitTimerRef.current = window.setTimeout(() => {
      refitTimerRef.current = null;
      setSource('sections-panel');
      const id = focusedLineIdRef.current;
      if (transition === 'enter' && id !== null) {
        triggerZoomToLine(id);
      } else {
        triggerFitToBounds();
      }
    }, LINE_FOCUS_REFIT_DELAY_MS);
  }, [focusedLineId, triggerZoomToLine, triggerFitToBounds]);
  // The effect above no longer returns a per-change cleanup (so a follow can't
  // cancel an in-flight entry zoom); clear any pending re-fit on unmount instead.
  useEffect(
    () => () => {
      if (refitTimerRef.current !== null) window.clearTimeout(refitTimerRef.current);
    },
    [],
  );

  // #50: while focused, follow the selected line so the toolbar heading tracks
  // the data table (clicking another line on the map updates both).
  useEffect(() => {
    if (
      focusedLineId !== null &&
      selectedLineId !== undefined &&
      selectedLineId !== focusedLineId
    ) {
      setFocusedLine(selectedLineId);
    }
  }, [focusedLineId, selectedLineId, setFocusedLine]);

  // #50: if the focused line disappears (e.g. deleted while focused), exit
  // focus mode rather than stay in the collapsed layout showing a stale name.
  useEffect(() => {
    if (focusedLineId !== null && project && !focusedLineExists) {
      exitLineFocus();
    }
  }, [focusedLineId, focusedLineExists, project, exitLineFocus]);

  // Fullscreen data table: the overlay's top edge tracks the live toolbar's
  // bottom edge (its height changes with wrapping/zoom, and a banner above it
  // moves it down), published as CSS vars on the root so the fixed-position
  // wrapper can reference them (`publishChromeMetrics`). useLayoutEffect so
  // the vars are set before the overlay's first paint. A banner appearing or
  // growing above shrinks the root, so observing the root catches the move.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const projectLoaded = project != null;
  useLayoutEffect(() => {
    if (!projectLoaded) return undefined;
    const root = rootRef.current;
    const toolbar = root?.querySelector<HTMLElement>('[data-testid="toolbar"]');
    const statusBar = root?.querySelector<HTMLElement>('[data-testid="status-bar"]');
    if (!root || !toolbar) return undefined;
    // Expose the chrome heights so floating menus (e.g. data-table dropdowns) can
    // stay clear of the top toolbar and the bottom status bar when they flip.
    const apply = () => publishChromeMetrics(root, toolbar, statusBar ?? null);
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(toolbar);
    ro.observe(root);
    if (statusBar) ro.observe(statusBar);
    return () => ro.disconnect();
  }, [projectLoaded]);

  // Snapshot of a panel's persisted {mode, open} captured when onboarding forced
  // it open, so exiting the step restores the user's exact preference (including
  // hover mode) instead of leaving it pinned. Null when onboarding isn't holding it.
  type PanelSnapshot = { mode: PanelMode; open: boolean };
  const sectionsOnboardingSnapRef = useRef<PanelSnapshot | null>(null);
  const detailOnboardingSnapRef = useRef<PanelSnapshot | null>(null);
  const dataTableOnboardingSnapRef = useRef<PanelSnapshot | null>(null);

  // The active onboarding step (DOM-published by OnboardingOverlay), observed once
  // via the shared hook. Only this view's flow drives the panel reveals here.
  const onboarding = useOnboardingStep();
  const singleViewOnboardingStepId =
    onboarding.flowId === 'workspace-basics' ? onboarding.stepId : null;

  // Reveal the right panel during late SURVEY WORKSPACE steps (avoids a visible
  // tooltip jump when entering a panel step), without clobbering the user's
  // persisted panel mode: pin-open on entry, restore the snapshot on exit. Driven
  // by the observed step id, so it runs only when the step actually changes.
  useEffect(() => {
    // Onboarding's transient panel toggles must produce NO telemetry AND NO
    // config write (the user's saved layout must survive the temporary reveal),
    // so suppress both concerns together - withTrackingSuppressed gates telemetry
    // and withPersistSuppressed gates savePanelLayout's persist.
    const withOnboardingSuppressed = (fn: () => void) =>
      withTrackingSuppressed(() => withPersistSuppressed(fn));

    const syncOnboardingPanel = (
      panel: PanelId,
      shouldShow: boolean,
      snapRef: { current: PanelSnapshot | null },
    ) => {
      const ui = useUIStore.getState();
      const mode = ui[PANEL_FIELDS[panel].mode];
      const open = ui[PANEL_FIELDS[panel].open];
      const pinnedOpen = mode === 'pin' && open;

      if (shouldShow) {
        // Reveal it (pin-open) and remember the prior state - unless it's already
        // pinned-open, in which case there's nothing to reveal or restore.
        if (snapRef.current === null && !pinnedOpen) {
          snapRef.current = { mode, open };
          withOnboardingSuppressed(() => ui.setPanelMode(panel, 'pin'));
        }
      } else if (snapRef.current !== null) {
        const snap = snapRef.current;
        snapRef.current = null;
        // Only restore if the panel is still in the pinned-open state onboarding
        // forced it into. If the user changed it during the step (e.g. un-pinned or
        // closed it), that's a deliberate choice - honor it instead of reverting to
        // the pre-step snapshot.
        if (pinnedOpen) {
          withOnboardingSuppressed(() => {
            // setPanelMode forces open = (mode === 'pin'); fix up open if it differed
            // (e.g. the user had pinned-but-closed).
            ui.setPanelMode(panel, snap.mode);
            if (snap.open !== (snap.mode === 'pin')) ui.setPanelOpen(panel, snap.open);
          });
        }
      }
    };

    // One merged "docks" step (#331) spotlights all three panels at once, so all
    // three reveal together instead of one per step.
    const onDocksStep = singleViewOnboardingStepId === 'docks';
    syncOnboardingPanel('sections', onDocksStep, sectionsOnboardingSnapRef);
    syncOnboardingPanel('detail', onDocksStep, detailOnboardingSnapRef);
    syncOnboardingPanel('data-table', onDocksStep, dataTableOnboardingSnapRef);

    // Restore on unmount too, not just on the next step. The reveal is a pinned
    // override of the user's saved layout, and unmounting mid-step (project
    // closed from the app menu while the tour is up) would otherwise strand all
    // three panels pinned open with the real layout lost.
    return () => {
      syncOnboardingPanel('sections', false, sectionsOnboardingSnapRef);
      syncOnboardingPanel('detail', false, detailOnboardingSnapRef);
      syncOnboardingPanel('data-table', false, dataTableOnboardingSnapRef);
    };
  }, [singleViewOnboardingStepId]);

  // Shared panel content - each rendered in exactly ONE place (its Dock), so the
  // heavy instance is never duplicated/remounted across pin/unpin/hover. Memoized
  // so a panel-resize re-render (which fires ~60×/s as the store width/height
  // updates during a drag) doesn't reconcile the heavy DataTable / Sections /
  // Details subtrees: the Docks receive the SAME element reference and React bails
  // out of the child render. Dimmed during placement (dim wraps content only,
  // never the tab/handle).
  // NOTE: the `grayscale` filter establishes a containing block for
  // `position:fixed` descendants - which would re-trap the data-table sub-header
  // dropdowns inside the Dock's clip box (the exact #162 bug). It is safe ONLY
  // because the same wrapper is `pointer-events-none`, so those triggers can't be
  // clicked to open a dropdown while the filter is live. Keep `grayscale` paired
  // with `pointer-events-none` (or move the dim to an overlay) - don't dim the
  // panel subtree with a filter while leaving it interactive.
  const dimCls = placementModeActive ? 'pointer-events-none select-none opacity-45 grayscale' : '';
  const shut = placementModeActive ? INERT : NOT_INERT;
  const lines = project?.lines;
  const sectionsContent = useMemo(
    () =>
      lines ? (
        <ErrorBoundary panelName="Sections">
          <SectionsPanel lines={lines} />
        </ErrorBoundary>
      ) : null,
    [lines],
  );
  const detailContent = useMemo(
    () => (
      <div
        {...shut}
        className={`h-full ${dimCls}`}
        // A programmatic hover-mode reveal (jump-to-warning) arms a timed auto-close
        // that otherwise only cancels on pointer-enter. Treat keyboard focus / typing
        // inside the panel as engagement too (onRegionEnter clears the grace), so a
        // keyboard-only user resolving a warning doesn't have it close mid-task.
        onFocusCapture={revealDetail}
        onKeyDownCapture={revealDetail}
      >
        <ErrorBoundary panelName="Details">
          {appMode === 'plan' ? (
            <GasPlanPanel />
          ) : appMode === 'export' ? (
            <ExportPanel />
          ) : (
            <DetailPanel />
          )}
        </ErrorBoundary>
      </div>
    ),
    [shut, dimCls, revealDetail, appMode],
  );
  const dataInner = useMemo(
    () =>
      appMode === 'plan' ? (
        gasOriginChosen ? (
          <div className="h-full">
            <ErrorBoundary panelName="Plan Tables">
              <PlanTablesPanel />
            </ErrorBoundary>
          </div>
        ) : null
      ) : lines ? (
        <div {...shut} className={`h-full ${dimCls}`}>
          <ErrorBoundary panelName="Data Table">
            <DataTable lines={lines} />
          </ErrorBoundary>
        </div>
      ) : null,
    [appMode, gasOriginChosen, lines, shut, dimCls],
  );

  // Memoized on `t` (changes only on locale switch): each Dock's `label` and
  // `tabLabels` props must keep a stable identity so the memoized <Dock> can skip
  // reconciliation during a sibling's resize drag - a fresh object per render
  // would bust the memo every tick.
  const panelLabels = useMemo(() => {
    const name = {
      sections: t('singleView.panels.sectionsName'),
      detail: t('singleView.panels.detailName'),
      // In Plan mode the bottom Dock holds the Cylinders/DPV/Segments/Profile tables,
      // so its tab says "Gear" rather than "Data" (#395).
      data: appMode === 'plan' ? t('singleView.panels.gearName') : t('singleView.panels.dataName'),
    };
    const labels = (n: string) => ({
      open: t('singleView.panels.open', { name: n }),
      pin: t('singleView.panels.pin'),
      unpin: t('singleView.panels.unpin'),
      close: t('singleView.panels.close', { name: n }),
    });
    return {
      name,
      sections: labels(name.sections),
      detail: labels(name.detail),
      data: labels(name.data),
    };
  }, [t, appMode]);

  if (!project) {
    return (
      <div className="flex-1 min-h-0 flex items-center justify-center">
        <div className="text-text-secondary">{t('singleView.empty')}</div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col" data-testid="single-system-view">
      {/* Page heading for screen readers. The toolbar center now shows the
          active tool name (#51), so the project/focused-line name - the real
          page heading - lives here, visually hidden but still in the heading
          outline (follows the focused line in focus mode, per #50). */}
      <h1 className="sr-only" data-testid="page-heading">
        {focusedLineName ?? project.name}
      </h1>
      {/* Toolbar */}
      <Toolbar
        menuItems={menuItems}
        saveFailed={saveFailed}
        onImport={handleImportDmp}
        onUndo={undo}
        onRedo={redo}
        // A held paste on screen takes Undo and Redo first, with or without a
        // project history behind it.
        canUndo={heldPasteSteps ? heldPasteSteps.undo : canUndo || pasteStaged}
        canRedo={heldPasteSteps ? heldPasteSteps.redo : canRedo}
        placementModeActive={placementModeActive}
        dataTableFullScreen={dataTableFullScreen}
      />
      {/* SpeleoDB status banner (#200 seam) - renders only when the store has a
          banner (push-unconfirmed / concurrent-session); otherwise nothing. */}
      <div {...shut} className={dimCls}>
        <SpeleoBanner />
      </div>

      {/* Main content - the `relative` here is the positioning context for the
          side Docks' overlays + tabs. Each Dock renders a flow spacer (the only
          thing that reflows the map) plus a single absolute panel instance. */}
      <div ref={setMainEl} className="relative flex-1 min-h-0 flex overflow-hidden">
        <div className="contents" style={!sectionsPresent ? { display: 'none' } : undefined}>
        <Dock
          reveal={sectionsReveal}
          edge="left"
          // Display width: squeezed down when the viewport can't afford the user's
          // own width without starving the map (#260). The store keeps the user's
          // value, so zooming back out restores it.
          size={sectionsDisplayWidth}
          minSize={workspaceMin}
          maxSize={PANEL_SIZE_BOUNDS.sections.max}
          onResize={applySectionsWidth}
          onResizeEnd={handleSectionsResizeEnd}
          label={workspace === 'speleodb' ? 'SpeleoDB' : panelLabels.name.sections}
          openArrow={CHEVRON_RIGHT}
          closeArrow={CHEVRON_LEFT}
          keepMounted
          testId="sections"
          tabLabels={panelLabels.sections}
          indicatorDot={sectionsUnuploaded}
          indicatorLabel={sectionsUnuploaded ? t('speleodb.workspaceTab.unuploaded') : undefined}
          tabTop={SECTIONS_TAB_TOP}
          // When the Data panel is open (pinned OR hover-floating), compress this
          // bar (if minimized) so it stops at the Data panel's top instead of
          // running alongside it.
          closedBottomInset={appMode !== 'data' && dataReveal.isOpen ? dataDisplayHeight : 0}
          suspendSiblingTransition={dataResizing}
          onResizingChange={onSectionsResizing}
        >
          {/* Both tabs: the SpeleoDB one can upload, reload or close the project. */}
          <div {...shut} className={`h-full ${dimCls}`}>
            <LeftWorkspace key={openPath} sections={sectionsContent} />
          </div>
        </Dock>
        </div>

        {/* Keep the Sections tab clear of the grid and search controls. */}
        {appMode === 'data' && <div className="shrink-0 bg-panel" style={{ width: DATA_TAB_RAIL }} />}
        {/* Map + data table. `min-w-0` lets this column shrink when both side
            panels dock (otherwise flex refuses and push behavior breaks). */}
        <div className="relative flex-1 flex flex-col min-w-0 overflow-hidden">
          {/* The map area. DataModeLayout keeps the map (everything below) at one
              stable tree position in every mode - MapCanvas is never remounted by a
              mode or Data map-pane change - and, in Data, lays the Data workspace out
              to its left. The children keep their indentation so diffs stay small. */}
          <div ref={mapAreaRef} className={`flex-1 relative min-h-0 ${appMode === 'data' ? 'isolate' : ''}`}>
          <DataModeLayout>
            <ErrorBoundary panelName="Map">
              <MapCanvas />
            </ErrorBoundary>
            {/* After "Open in Survey" from Data: the way back to the same table row.
                Hidden during placement so clicking it cannot abandon placement mode. */}
            {appMode === 'survey' && !placementModeActive && <BackToDataChip />}
            {/* Esri requires the imagery's source names to stay visible for as
                long as the imagery is drawn, so this tracks the satellite layer
                rather than the map. Mounted here rather than inside MapCanvas,
                which is map chrome's usual home in this view - see the
                OfflineIndicator above.

                Sits on the map's bottom edge, flush against the left edge of the
                Data dock's tab, so the tab is to its right and neither obstructs
                the other (a provider's terms forbid covering the credit, and the
                tab drew over it before this inset existed). The ScaleControl
                holds the other end of the same edge, bottom-left. */}
            <MapAttribution
              visible={showSatellite}
              provider={imagery.providerId}
              unavailable={imagery.available ? null : imagery.problem}
              className="absolute bottom-0 z-10"
              // Data has no bottom dock tab to stay clear of.
              style={{ right: appMode === 'data' ? 0 : attributionRight }}
            />
            {/* Export mode: large WYSIWYG preview of the image export, overlaid
                on the (still-mounted) map. Only for the image export type -
                data exports keep the map visible. */}
            {appMode === 'export' && exportPreviewType === 'image' && (
              <div
                className="absolute inset-0 z-20 bg-background flex items-center justify-center p-6"
                data-testid="export-mode-preview"
              >
                <ErrorBoundary panelName="Export Preview">
                  <ExportPreview options={exportImageOptions} fill />
                </ErrorBoundary>
              </div>
            )}
          </DataModeLayout>
          </div>

          {/* Data (bottom) - inside the center column so docked side panels push
              it (and its tab) for free. Fullscreen renders without reparenting. In
              Plan mode it holds the tabbed plan tables ("Gear"); Export hides it
              (map only), and Plan hides it too until an origin is chosen - the
              staged entry screen is the question card plus the map, nothing else
              (#395). */}
          {appMode !== 'export' && appMode !== 'data' && !(appMode === 'plan' && !gasOriginChosen) && (
          <Dock
            reveal={dataReveal}
            edge="bottom"
            size={dataDisplayHeight}
            minSize={PANEL_SIZE_BOUNDS['data-table'].min}
            maxSize={PANEL_SIZE_BOUNDS['data-table'].max}
            onResize={applyDataHeight}
            onResizeEnd={handleDataResizeEnd}
            label={panelLabels.name.data}
            openArrow={CHEVRON_UP}
            closeArrow={CHEVRON_DOWN}
            testId="data"
            tabLabels={panelLabels.data}
            // Keep the Data tab clear of the Details tab on the right (it can
            // ride up to the same height when the Data panel is tall). Shared
            // with the imagery attribution bar, which butts against this tab.
            tabInset={DATA_DOCK_TAB_INSET}
            onTabBoundsChange={handleDataTabBounds}
            fullscreen={dataTableFullScreen}
            // Portal the overlay to Main so it can span the full width (the
            // reflow spacer stays in the center column to push the map up).
            overlayContainer={mainEl}
            overlayLeft={dataOverlayLeft}
            overlayRight={dataOverlayRight}
            onResizingChange={onDataResizing}
            suspendSiblingTransition={sidePanelResizing}
          >
            {dataInner}
          </Dock>
          )}
        </div>

        {/* Details (right) - not in Data, whose table replaces both docks. */}
        {detailPresent && (
        <Dock
          reveal={detailReveal}
          edge="right"
          // See the Sections Dock: display-only squeeze, never persisted.
          size={detailDisplayWidth}
          minSize={PANEL_SIZE_BOUNDS.detail.min}
          maxSize={PANEL_SIZE_BOUNDS.detail.max}
          onResize={applyDetailWidth}
          onResizeEnd={handleDetailResizeEnd}
          label={panelLabels.name.detail}
          openArrow={CHEVRON_LEFT}
          closeArrow={CHEVRON_RIGHT}
          testId="detail"
          tabLabels={panelLabels.detail}
          tabTop={DETAILS_TAB_TOP}
          closedBottomInset={dataReveal.isOpen ? dataDisplayHeight : 0}
          suspendSiblingTransition={dataResizing}
          onResizingChange={onDetailResizing}
        >
          {detailContent}
        </Dock>
        )}
      </div>

      {/* Status bar. It sits just below the Data panel, so treat it as part of
          the Data hover region: keep an already-open (hover) Data panel open
          while the pointer rests here, but don't open it from closed. */}
      <footer
        onMouseEnter={() => {
          if (dataReveal.isFloatingOpen) dataReveal.onRegionEnter();
        }}
        onMouseLeave={dataReveal.onRegionLeave}
        className="px-4 py-2 border-t border-border text-sm text-text-secondary flex justify-between"
        style={{ backgroundImage: statusBarGradient }}
        data-testid="status-bar"
      >
        <span>
          {t('singleView.status.summary', {
            sections: formatNumber(stats?.line_count ?? 0),
            shots: formatNumber(stats?.shot_count ?? 0),
            length: formatLength(stats?.total_length ?? 0, precision.length),
          })}
          {focusedLineName !== null && (
            <span data-testid="status-focused-line" className="ml-2 text-accent">
              {' | '}
              {t('singleView.status.focusedSection', { name: focusedLineName })}
            </span>
          )}
        </span>
        <SaveStatus
          status={autoSave.status}
          countdownStore={autoSave.countdownStore}
          isDirty={isModified}
          retryDisabled={placementModeActive}
          onSave={() => void useProjectStore.getState().saveProject()}
        />
      </footer>
    </div>
  );
}

function formatLength(meters: number, lengthPrecision: number): string {
  if (meters >= 1000) {
    return `${formatFixed(meters / 1000, undefined, lengthPrecision)} km`;
  }
  return `${formatFixed(meters, undefined, lengthPrecision)} m`;
}

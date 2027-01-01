import { SpeleoReadOnlyNotice } from './components/Dialogs/SpeleoReadOnlyNotice';
import { SpeleoReloadConfirmDialog } from './components/Dialogs/SpeleoReloadConfirmDialog';
import { useEffect, useCallback, useState, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { getCurrentWebview, type DragDropEvent } from '@tauri-apps/api/webview';
import { useProjectStore } from './store/projectStore';
import { selectProjectModified } from './store/projectFileStatusActions';
import { isDmpImportUnderWay, useUIStore } from './store/uiStore';
import { useSpeleoStore } from './store/speleoStore';
import { useGasPlanStore, selectIsPlanDirty } from './store/gasPlanStore';
import { useShallow } from 'zustand/react/shallow';
import { invokeIpc, getErrorMessage } from './utils/ipc';
import {
  surfaceSaveFailure,
  completeImportToSingleView,
  finishImportWithoutOrphanSuggestions,
} from './utils/saveFeedback';
import { extractFilename } from './utils/path';
import { applyWindowTitle } from './utils/windowTitle';
import { routeOpenedFile } from './utils/openOrImport';
import { useLaunchWithFile } from './utils/launchWithFile';
import { guardQuit } from './utils/quit';
import SpeleoExitDialog from './components/Dialogs/SpeleoExitDialog';
import QuitWaitDialog from './components/Dialogs/QuitWaitDialog';
import SpeleoSignOutDialog from './components/Dialogs/SpeleoSignOutDialog';
import ExitConfirmDialog from './components/Dialogs/ExitConfirmDialog';
import SpeleoReleaseFailedDialog from './components/Dialogs/SpeleoReleaseFailedDialog';
import { isDroppableFilePath } from './utils/fileDialogs';
import { useBeforeUnload, useLoadingProgress, useTheme, useSyntacticHighlighting, useWarningsAutoDisplay, useNetworkStatus, useUiScale, useAppUpdate, useHelpMenu } from './hooks';
import { useOnboarding } from './hooks/useOnboarding';
import { registerOnboardingRestart } from './hooks/useOnboardingRestart';
import { ORIENTATION_FLOW_ID } from './onboarding/flows';
import i18n from './i18n';
import { setNumberFormatLocale, setDateFormatLocale } from './i18n/format';
import GlobalView from './components/GlobalView/GlobalView';
import SingleSystemView from './components/SingleSystemView/SingleSystemView';
import SplashScreen from './components/SplashScreen/SplashScreen';
import OnboardingOverlay from './components/Onboarding/OnboardingOverlay';
import { ImportDialog, NewProjectDialog, NewProjectForImportDialog, DmpSelectionDialog, DmpNewImportDialog, ZeroDatumSelectionDialog, ZeroDatumConfigDialog, TmlImportDialog, CompassImportDialog, WallsImportDialog, GpxSelectionDialog, GpxPlacementDialog, ConfirmDialog, ReverseLineDialog, DeleteShotsDialog, MergeDialog, ClosureDialog, MergeProjectsDialog, DrawShotDialog, EditLineDialog, EditShotDialog, EditStationDialog, UnmergeStationsDialog, SaveConflictDialog, RemoveClosureDialog, ShownIdentityEditDialog, UnsavedChangesDialog, ErrorDialog, ImportBlockedDialog, SavePermissionDialog, OverwriteConfirmDialog, DeleteProjectDialog, LineAdjustDialog, SettingsDialog, ProjectSettingsDialog, SplitLineHereDialog, MnemoImportDialog, CombineLinesDialog, InsertStationDialog, CorruptionRecoveryDialog, DebugDialog, SwapCommentsDialog, OrphanPlacementDialog, KeyboardShortcutsDialog, TelemetryOptInDialog, OpenFromSpeleoDbDialog, PublishToSpeleoDbDialog, SpeleoDoneDialog, SpeleoDivergenceDialog, SpeleoRestoreDialog, SpeleoUnwoundPushDialog, SpeleoDiscardChangesDialog, SpeleoRevertDialog, SpeleoNoPermissionDialog, HeldLockResumeDialog, UnrecognisedShotKindDialog, SpeleoUnpushedLocalDialog, SpeleoManagedFileDialog, ImportReceiptDialog, ImportAsNewProjectDialog, AddOrOpenProjectDialog, LaunchOpenConfirmDialog } from './components/Dialogs';
import { initTelemetry, flushTelemetry, setProjectActionSource } from './utils/telemetry';
import { ContextMenu, ToastStack } from './components/common';
import { UpdateBanner } from './components/UpdateBanner';
import { RunLocationBanner } from './components/RunLocationBanner';
import { ConversionNoticeBanner } from './components/ConversionNoticeBanner';
import { MemoryProbe } from './components/MemoryProbe/MemoryProbe';
import type { DmpSelectionConfig } from './components/Dialogs/DmpSelectionDialog';
import type { ZeroDatumConfigResult } from './components/Dialogs/ZeroDatumConfigDialog';
import type { OrphanPlacementSuggestion } from './types/commands';
import { ZERO_DATUM_CARRY_KEY, readCarriedZeroDatumConfig, carryZeroDatumConfig } from './utils/zeroDatumCarry';

function App() {
  const { t } = useTranslation();
  const { project, stations, loading, loadConfig, config, isModified, setConfig } = useProjectStore(
    useShallow((s) => ({
      project: s.project,
      stations: s.stations,
      loading: s.loading,
      loadConfig: s.loadConfig,
      config: s.config,
      isModified: selectProjectModified(s),
      setConfig: s.setConfig,
    })),
  );
  const historyDiscarded = useProjectStore((s) => s.historyDiscarded);
  const historyDiscardedEarlierVersion = useProjectStore((s) => s.historyDiscardedEarlierVersion);
  const historyDiscardedDismissed = useProjectStore((s) => s.historyDiscardedDismissed);
  const checkHistoryDiscarded = useProjectStore((s) => s.checkHistoryDiscarded);
  const dismissHistoryDiscarded = useProjectStore((s) => s.dismissHistoryDiscarded);
  const fileReadOnlyReason = useProjectStore((s) => s.fileReadOnlyReason);
  const conversionNotice = useProjectStore((s) => s.conversionNotice);
  const checkFileStatus = useProjectStore((s) => s.checkFileStatus);
  const checkUnrecognisedShotKinds = useProjectStore((s) => s.checkUnrecognisedShotKinds);
  const dismissConversionNotice = useProjectStore((s) => s.dismissConversionNotice);
  const autosaveFailure = useProjectStore((s) => s.autosaveFailure);
  const clearAutosaveFailure = useProjectStore((s) => s.clearAutosaveFailure);
  const saveProject = useProjectStore((s) => s.saveProject);
  const {
    view,
    setView,
    activeDialog,
    dialogData,
    dmpImportWizardPhase,
    placing,
    placementPurpose,
    dmpImportUnderWay,
    closeDialog,
    openDialog,
    initPanels,
    triggerFitToBounds,
    selectionAnnouncement,
  } = useUIStore(useShallow((s) => ({
    view: s.view,
    setView: s.setView,
    activeDialog: s.activeDialog,
    dialogData: s.dialogData,
    dmpImportWizardPhase: s.dmpImportWizardPhase,
    // Primitives: `placementMode` itself is replaced on every pointer move.
    placing: s.placementMode !== null,
    placementPurpose: s.placementMode?.purpose ?? null,
    dmpImportUnderWay: isDmpImportUnderWay(s),
    closeDialog: s.closeDialog,
    openDialog: s.openDialog,
    initPanels: s.initPanels,
    triggerFitToBounds: s.triggerFitToBounds,
    selectionAnnouncement: s.selectionAnnouncement,
  })));

  // #198/fix 3: whenever a SpeleoDB hand-off verb (start/update/push/done, from the
  // SpeleoDB tab OR a close dialog) reports a divergence, surface the resolution
  // dialog from ONE place - so no entry point can leave the user with no next step.
  // App is the only always-mounted host (the SpeleoDB tab is not on screen in
  // Plan/Export). SpeleoDivergenceDialog clears `divergence` on resolve/cancel.
  const speleoDivergence = useSpeleoStore((s) => s.divergence);
  const speleoCanEdit = useSpeleoStore(
    (s) => s.projectLinkKind === 'local' || s.link?.editState === 'editing',
  );
  useEffect(() => {
    // Fire only on the transition to a pending divergence - deps intentionally OMIT
    // `activeDialog`. Re-running on every active-dialog change let an unresolved
    // divergence re-open ON TOP of an unrelated dialog the user had since navigated
    // to (e.g. Settings), trapping them (N1). If they leave it unresolved, the SpeleoDB
    // tab offers "Resolve synchronization conflict" whenever the status reports the
    // conflict (`remoteState === 'conflict'`). No re-open loop: `openDialog` doesn't
    // touch `divergence`, so this only runs when the divergence itself changes.
    // An action refused over a lost lock may have opened the prompt itself, with the
    // form to come back to: opening it again would drop that (#840 S9).
    if (speleoDivergence !== null && useUIStore.getState().activeDialog !== 'speleodb-divergence') {
      openDialog('speleodb-divergence');
    }
  }, [speleoDivergence, openDialog]);

  // #201 (B1): the held-lock resume/release prompt is an INDEPENDENT overlay (see
  // `heldLockPromptOpen`), not the single `activeDialog` slot, so a login done from
  // inside another dialog (e.g. the Settings account panel) layers the prompt OVER
  // it instead of replacing it - the underlying dialog stays mounted and intact.
  // The store opens it only on prompt-worthy scans (login / first app-open with held
  // locks); routine badge refreshes never do.
  const heldLockPromptOpen = useSpeleoStore((s) => s.heldLockPromptOpen);

  // The credential-storage question is raised by the same event, from the same
  // place, and so gets the same treatment: an independent overlay, because the
  // login that raises it is usually made from inside the Settings account panel.

  // Apply theme from config (resolves auto mode, sets data-theme attribute)
  useTheme();

  // Apply syntactic-highlighting colors (sets --sh-* vars + data-sh-level)
  useSyntacticHighlighting();
  useWarningsAutoDisplay();

  // Listen for loading progress events from backend
  useLoadingProgress();

  // Event-driven network status orchestrator (tile transport events + offline polling)
  useNetworkStatus();

  // macOS Help menu > Keyboard Shortcuts (#665)
  useHelpMenu();

  // Whole-UI zoom via Ctrl+= / Ctrl+- / Ctrl+0 (persisted)
  useUiScale();

  // In-app updater (#579): background launch check + download-progress events.
  useAppUpdate();

  // Splash screen state - visible until config loads, then fades out and unmounts
  const [showSplash, setShowSplash] = useState(true);
  const [splashMounted, setSplashMounted] = useState(true);

  // Files the OS handed us (#424): double-click / "Open with" / a second launch
  // forwarded by the running instance. Routed through the same open/import
  // router as every other entry point, but not before config has loaded AND the
  // splash has actually finished unmounting - not just started fading. Readiness
  // tied to `config` alone fired while the splash was still on screen (it unmounts
  // on `onTransitionEnd`, one render tick later), so a cold launch with an argv
  // file could raise `launch-open-confirm` / an import dialog while the splash was
  // still visible (#445 review). `splashMounted` is the same signal onboarding's
  // auto-start already waits on (`splashVisible` below), for the same reason.
  useLaunchWithFile(config != null && !splashMounted);

  // Track whether we're hovering with a valid import file (DMP/TML/TMLU)
  const [isDraggingImport, setIsDraggingImport] = useState(false);

  // Determine if import dialog is open and has placed lines
  // This is used to show a confirmation when closing the app
  const isImportInProgress = useMemo(() => {
    // Also block during DMP selection if we have a parsed file
    if (activeDialog === 'dmp-selection' && dialogData.dmpFile) {
      return true;
    }
    // Block for the whole DMP wizard, its map placements included - it holds
    // un-finalized lines that an OS window-close would otherwise drop.
    if (dmpImportUnderWay) {
      return true;
    }
    // Block during GPX selection/placement dialog
    if ((activeDialog === 'gpx-selection' || activeDialog === 'gpx-placement') && dialogData.gpxFile) {
      return true;
    }
    // Block during new project for import dialog
    if (activeDialog === 'new-project-for-import' && (dialogData.dmpFile || dialogData.tmlFile || dialogData.gpxFile || dialogData.compassFile || dialogData.wallsFile)) {
      return true;
    }
    return false;
  }, [activeDialog, dialogData, dmpImportUnderWay]);

  // Guard the app close during an import, OR with unsaved dive-plan edits (#244).
  // The gas store persists across mode switches now, so a dirty (loaded + diverged)
  // plan stays dirty in any mode - closing loses those edits regardless of the current
  // mode, so the close guard is correct without an appMode check.
  // The OS window X lands here as `tauri://close-requested`, so this is also the
  // only seam that can put it through the app's own exit guards (#270): without
  // `guardQuit` the X destroyed the window whenever neither of the two states
  // above was set, silently dropping unsaved-to-disk work and unpushed SpeleoDB
  // edits that the menu Quit has always prompted for. X and Quit now share one
  // guard.
  const planDirty = useGasPlanStore(selectIsPlanDirty);
  useBeforeUnload(
    isImportInProgress || planDirty,
    isImportInProgress
      ? 'Import is in progress. Discard all import data and close?'
      : 'You have unsaved changes to this dive plan. Discard and close?',
    undefined,
    guardQuit
  );

  useEffect(() => {
    // Load config on startup
    loadConfig();

    // Flush telemetry on page unload (best-effort)
    const handleUnload = () => { void flushTelemetry(); };
    window.addEventListener('beforeunload', handleUnload);
    return () => window.removeEventListener('beforeunload', handleUnload);
  }, [loadConfig]);

  // Initialize telemetry once config is loaded (only collects if user opted in)
  useEffect(() => {
    if (config != null) {
      void initTelemetry(config.general.telemetry_enabled);
    }
  }, [config?.general.telemetry_enabled]);

  // [#473] After a project loads, ask whether that load could read the
  // project's edit history at all. Keyed on the file and the end of the load:
  // it describes the file that just finished loading, and asking before it
  // settles would describe the previous one.
  //
  // The backend can also reopen a project WITHOUT a frontend load - the SpeleoDB
  // replace/pull/revision paths close and reopen internally - and neither dep here
  // changes when it does. Those routes are covered, but NOT all by this effect:
  //   - The adopt and update flows finish with a real `loadProject`
  //     (`useSpeleoActions.ts`), which toggles `isLoading` and re-fires this effect.
  //   - The in-place REVISION swap does not, and cannot: it reopens different bytes at
  //     the SAME path, and `loadProject` would short-circuit on the already-open
  //     project. It re-asks through `applySpeleoTreeReplacement` instead, which is the
  //     chokepoint every in-place tree replacement passes through.
  //   - The adopt reopen (`speleodb_pull.rs`, right after the staged file is renamed
  //     over the destination) is NEW bytes, not a rollback - it is covered because
  //     adoption ends in a full `loadProject`, not because the bytes are unchanged.
  //   - The ROLLBACK reopens are byte-identical and owe nothing, and there are FOUR of
  //     them, not one: `speleodb_cache.rs` x3 (after the staged download is deleted,
  //     `dest` never having been touched) and `speleodb_pull.rs` x2 - the post-promote
  //     arm that reopens `previous` when the adopt failed to open, and
  //     `adopt_abandon_staging`, which runs only before or instead of the promote. An
  //     earlier version of this comment said "only `speleodb_cache.rs`" and silently
  //     omitted the latter two, which is the same shape of enumeration error that let
  //     the `discardChanges` route go unnoticed.
  // A future path that reopens DIFFERENT bytes with no frontend load must re-ask, and
  // the tree-replacement seam is where it should do it.
  useEffect(() => {
    if (project?.file_path && !loading.isLoading) {
      void checkHistoryDiscarded();
    }
  }, [project?.file_path, loading.isLoading, checkHistoryDiscarded]);

  useEffect(() => {
    if (project?.file_path && !loading.isLoading) {
      // The file's own status (`.stalx` v2): read-only because a newer
      // Stalagmight made it, and the old-format conversion notice (taken once).
      void checkFileStatus();
    }
  }, [project?.file_path, loading.isLoading, checkFileStatus]);

  useEffect(() => {
    if (speleoCanEdit && project?.file_path && !loading.isLoading) {
      // Surface any deferred unrecognised-shot-kind prompt once editing unlocks,
      // without draining `take_conversion_notice`.
      void checkUnrecognisedShotKinds();
    }
  }, [speleoCanEdit, project?.file_path, loading.isLoading, checkUnrecognisedShotKinds]);

  // Hide splash once config has loaded (or immediately if splash is disabled)
  useEffect(() => {
    if (config != null) {
      if (!config.general.splash_screen) {
        // Splash disabled: skip animation, unmount immediately
        setShowSplash(false);
        setSplashMounted(false);
      } else {
        setShowSplash(false);
      }
    }
  }, [config]);

  // Sync i18n language with config locale setting
  useEffect(() => {
    const locale = config?.general?.locale;
    if (!locale) return;
    if (locale === 'system') {
      void i18n.changeLanguage();
      return;
    }
    if (i18n.language !== locale) {
      void i18n.changeLanguage(locale);
    }
  }, [config?.general?.locale]);

  // Sync number format locale with config
  useEffect(() => {
    setNumberFormatLocale(config?.general?.number_format ?? 'locale');
  }, [config?.general?.number_format]);

  // Sync date format locale with config
  useEffect(() => {
    setDateFormatLocale(config?.general?.date_format ?? 'locale');
  }, [config?.general?.date_format]);

  // Initialize panel sizes from config ONCE at startup. Config reloads happen
  // live (saving any panel/view preference re-fetches it); re-initializing on
  // each would snap user-dragged panel sizes back to their persisted values.
  const panelSizesInitialized = useRef(false);
  useEffect(() => {
    if (config?.panels && !panelSizesInitialized.current) {
      panelSizesInitialized.current = true;
      initPanels(config.panels);
    }
  }, [config, initPanels]);

  // Update window title based on project state
  useEffect(() => {
    const updateTitle = async () => {
      let title = 'Stalagmight';
      if (project) {
        if (project.file_path) {
          // Extract filename from path
          const filename = extractFilename(project.file_path);
          title = `Stalagmight - ${filename}`;
        } else {
          title = `Stalagmight - ${project.name} (unsaved)`;
        }
        if (isModified) {
          title = `${title} *`;
        }
      }
      await applyWindowTitle(title);
    };
    updateTitle();
  }, [project, project?.file_path, project?.name, isModified]);

  /**
   * Handle file drop events for importable files (DMP/TML/TMLU/Compass/GPX)
   * and `.stalx` projects. Delegates to the shared open/import router (same as
   * the toolbar Import button, Ctrl+I, and native file-open), which dispatches
   * by extension: a `.stalx` is routed as a plain OPEN (with its own
   * unsaved-changes/SpeleoDB guards), everything else as an import, applying
   * the read-only/closure-adjusted and "close the current project first"
   * guards.
   */
  const handleDroppedFile = useCallback(async (filePath: string) => {
    // Tag the entry point so the routed import command (import_lines /
    // create_project_full / execute*Import) is attributed to drag-drop, like the
    // toolbar / menu / keyboard paths all set their source. routeOpenedFile clears
    // it on every terminal/abandon path.
    setProjectActionSource('drag-drop');
    // 'Open Failed', not 'Import Failed': since F11 the drop route also covers
    // a dropped `.stalx` (a plain OPEN, not an import). Most `.stalx` open
    // failures are handled inside `loadProject` with their own dialog title,
    // but an unexpected throw falls into `routeOpenedFile`'s own catch and
    // uses this title - same neutral choice `launchWithFile.ts` already made
    // for the OS-launch channel, which faces the identical dual-purpose
    // ambiguity.
    await routeOpenedFile(filePath, 'Open Failed');
  }, []);

  // Set up drag-drop event listener for importable files (DMP/TML/TMLU/Compass/GPX)
  // and `.stalx` projects.
  useEffect(() => {
    let unlisten: (() => void) | undefined;

    const setupDragDrop = async () => {
      try {
        const webview = getCurrentWebview();
        unlisten = await webview.onDragDropEvent((event) => {
          const payload = event.payload as DragDropEvent;

          if (payload.type === 'enter') {
            const hasDroppableFile = payload.paths?.some((path: string) => isDroppableFilePath(path));
            setIsDraggingImport(hasDroppableFile ?? false);
          } else if (payload.type === 'drop') {
            setIsDraggingImport(false);
            const droppedPath = payload.paths?.find((path: string) => isDroppableFilePath(path));
            if (droppedPath) {
              handleDroppedFile(droppedPath);
            }
          } else if (payload.type === 'leave') {
            setIsDraggingImport(false);
          }
        });
      } catch (e) {
        console.warn('Drag-drop not available:', e);
      }
    };

    setupDragDrop();

    return () => {
      if (unlisten) {
        unlisten();
      }
    };
  }, [handleDroppedFile]);

  const persistCompletedOnboardingFlows = useCallback((flowIds: string[]) => {
    const normalized = Array.from(
      new Set(flowIds.map((flowId) => flowId.trim()).filter((flowId) => flowId.length > 0))
    );
    const currentConfig = useProjectStore.getState().config;
    if (!currentConfig) {
      return;
    }

    const currentCompleted = currentConfig.general.onboarding_completed_flows ?? [];
    const unchanged =
      normalized.length === currentCompleted.length &&
      normalized.every((flowId, idx) => flowId === currentCompleted[idx]);
    if (unchanged) {
      return;
    }

    void useProjectStore.getState().updateConfig({
      ...currentConfig,
      general: {
        ...currentConfig.general,
        onboarding_completed_flows: normalized,
      },
    });
  }, []);

  // The one-shot rule applies to the ORIENTATION tour only (#331). It used to
  // gate the shared `enabled` switch, which also suppressed the contextual
  // DMP/placement guides - so a surveyor who imported their first DMP in week
  // three never saw its guide. Those repeat-suppress per flow via
  // `onboarding_completed_flows` instead.
  //
  // The decision is held in session state so that burning the flag (below) does
  // not tear down the tour currently on screen, and is re-taken when "Restart
  // onboarding" clears the flag mid-session.
  const [orientationConsumed, setOrientationConsumed] = useState(false);
  const orientationDecidedRef = useRef(false);
  const firstLaunchBurnedRef = useRef(false);
  useEffect(() => {
    if (!config) {
      return;
    }
    if (!config.general.onboarding_first_launch_done) {
      // Fresh install, or re-armed from Settings.
      orientationDecidedRef.current = true;
      firstLaunchBurnedRef.current = false;
      setOrientationConsumed(false);
      return;
    }
    if (!orientationDecidedRef.current) {
      orientationDecidedRef.current = true;
      setOrientationConsumed(true);
    }
  }, [config]);

  // Memoized on the primitive values it is built from, not recreated fresh
  // every App render: an unstable reference here re-ran `useOnboarding`'s
  // effects on every App render (e.g. on every `loading-progress` event
  // during an import) instead of only on a real change to one of these
  // values. That churn is only ever wasted work, not the source of the
  // #368 thrash itself - a real, sustained `shouldStart` transition (a
  // project load, a dialog) still reaches these effects either way, new
  // object or not. The fix for THAT is `useOnboarding`'s remembered-step
  // resume; this memo only keeps unrelated re-renders from mattering.
  const onboardingContext = useMemo(
    () => ({
      view,
      hasProject: project !== null,
      activeDialog,
      dmpImportWizardPhase,
      placementModeActive: placing,
      placementPurpose,
      loadingProject: loading.isLoading,
      splashVisible: splashMounted,
      configLoaded: config !== null,
      orientationConsumed,
    }),
    [
      view,
      project !== null,
      activeDialog,
      dmpImportWizardPhase,
      placing,
      placementPurpose,
      loading.isLoading,
      splashMounted,
      config !== null,
      orientationConsumed,
    ]
  );

  const onboarding = useOnboarding(onboardingContext, {
    enabled: config?.general?.onboarding_enabled ?? true,
    completedFlowIds: config?.general?.onboarding_completed_flows ?? [],
    onCompletedFlowIdsChange: persistCompletedOnboardingFlows,
  });

  // Lets Settings > General > Restart onboarding reach `clearRememberedProgress`
  // without prop-drilling it through SettingsDialog and every settings
  // category (#368) - see useOnboardingRestart.ts for why the config write
  // Restart stages cannot be relied on to signal this on its own.
  useEffect(() => {
    registerOnboardingRestart(onboarding.clearRememberedProgress);
    return () => registerOnboardingRestart(null);
  }, [onboarding.clearRememberedProgress]);

  // Burn the flag once the orientation tour is actually on screen - not when
  // config loads (a first launch has no project, so the tour cannot start yet
  // and the one chance would be spent on a session that showed nothing), and
  // not on any other flow (they are not what the flag governs). The config is
  // re-read from the store rather than closed over, so this merges against the
  // live value instead of the snapshot the effect was scheduled with.
  useEffect(() => {
    if (onboarding.activeFlowId !== ORIENTATION_FLOW_ID || firstLaunchBurnedRef.current) {
      return;
    }
    const store = useProjectStore.getState();
    const currentConfig = store.config;
    if (!currentConfig || currentConfig.general.onboarding_first_launch_done) {
      return;
    }
    firstLaunchBurnedRef.current = true;
    const nextConfig = {
      ...currentConfig,
      general: { ...currentConfig.general, onboarding_first_launch_done: true },
    };
    store.setConfig(nextConfig);
    void store.updateConfig(nextConfig);
  }, [onboarding.activeFlowId]);

  const disableOnboardingGuides = useCallback(() => {
    const store = useProjectStore.getState();
    const currentConfig = store.config;
    if (!currentConfig) {
      return;
    }
    if (!currentConfig.general.onboarding_enabled) {
      return;
    }
    const nextConfig = {
      ...currentConfig,
      general: {
        ...currentConfig.general,
        onboarding_enabled: false,
      },
    };
    store.setConfig(nextConfig);
    void store.updateConfig(nextConfig);
  }, []);

  return (
    <div className="h-full bg-background text-text-primary flex flex-col relative" style={{ paddingTop: 'env(safe-area-inset-top)' }}>
      {/* [#473] Discarded-history banner. A history table the backend could not read
          is replaced by an empty stack so the project still opens - the right call -
          but that silently costs the user every undo AND redo entry they had, which
          docs/notifications.md names as a "silent state change" and forbids. Banner
          rather than toast because it is an ongoing condition (the project has no
          history for as long as it is open), and it carries no action button: there
          is nothing the user can do about it, only something they must know. */}
      {historyDiscarded && !historyDiscardedDismissed && project && !loading.isLoading && (
        <div
          className="bg-warning-10 border-b border-warning-20 px-4 py-2 flex items-center gap-3 text-sm"
          role="status"
          data-testid="history-discarded-banner"
        >
          <span className="text-warning-text font-medium flex-1 min-w-0">
            {t(historyDiscardedEarlierVersion ? 'banners.historyDiscarded.earlierVersionLead' : 'banners.historyDiscarded.lead')}{' '}
            <span className="text-text-secondary font-normal">
              {t(historyDiscardedEarlierVersion ? 'banners.historyDiscarded.earlierVersionDetail' : 'banners.historyDiscarded.detail')}
            </span>
          </span>
          <button
            onClick={dismissHistoryDiscarded}
            className="px-2 py-1 text-text-secondary hover:text-text text-xs"
            data-testid="history-discarded-dismiss-button"
          >
            {t('banners.historyDiscarded.dismiss')}
          </button>
        </div>
      )}

      {/* Read-only file banner (`.stalx` v2, plan 6.4): the file was made with a
          newer Stalagmight (a feature or survey field this build does not know),
          so edits, undo and saves are refused and the editing controls are
          gated (useEditingBlocked). An ongoing condition with nothing to do
          here but update, so a banner with no button and no dismiss: it stays
          as long as the project is open, like the reason. */}
      {fileReadOnlyReason !== null && project && !loading.isLoading && (
        <div
          className="bg-warning-10 border-b border-warning-20 px-4 py-2 flex items-center gap-3 text-sm"
          role="status"
          data-testid="read-only-file-banner"
        >
          <span className="text-warning-text font-medium flex-1 min-w-0">
            {t('banners.readOnlyFile.lead')}{' '}
            <span className="text-text-secondary font-normal">{t('banners.readOnlyFile.detail')}</span>
          </span>
          <span
            className="text-text-secondary text-xs truncate max-w-[40%]"
            title={fileReadOnlyReason}
            data-testid="read-only-file-reason"
          >
            {t('banners.readOnlyFile.reasonLabel')}: {fileReadOnlyReason.replace(/^made with a newer Stalagmight; /, '')}
          </span>
        </div>
      )}

      {/* Conversion notice (plan 7.2.10, demo issue I-5): an old-format
          (SQLite) file whose conversion changed what a line shows. The backend
          hands it over once; the banner follows the converting save and stays
          until dismissed (ConversionNoticeBanner). */}
      {conversionNotice !== null && project && !loading.isLoading && (
        <ConversionNoticeBanner notice={conversionNotice} onDismiss={dismissConversionNotice} />
      )}

      {/* Autosave-failure banner (docs/notifications.md: an ongoing "your latest
          changes are not on disk" condition is banner-class, not modal and not a
          repeating toast). */}
      {autosaveFailure !== null && project && !loading.isLoading && (
        <div
          className="bg-warning-10 border-b border-warning-20 px-4 py-2 flex items-center gap-3 text-sm"
          role="status"
          data-testid="autosave-banner"
        >
          <span className="text-warning-text font-medium flex-1 min-w-0">
            {t('banners.autosave.lead')} {autosaveFailure}
          </span>
          <button
            onClick={() => {
              void (async () => {
                const result = await saveProject().catch((e: unknown) => {
                  surfaceSaveFailure(getErrorMessage(e, t('banners.autosave.genericFailure')), openDialog);
                  return null;
                });
                // A manual retry that still fails gets the full user-initiated
                // treatment (permission guidance / save prompt / error dialog).
                if (result && !result.success) {
                  surfaceSaveFailure(result.error, openDialog);
                }
              })();
            }}
            // Mid-placement the project may hold part of an import.
            disabled={placing}
            className="px-3 py-1 rounded bg-accent text-white text-xs disabled:opacity-50 disabled:cursor-not-allowed"
            data-testid="autosave-save-button"
          >
            {t('banners.autosave.saveNow')}
          </button>
          <button
            onClick={clearAutosaveFailure}
            className="px-2 py-1 text-text-secondary hover:text-text text-xs"
            data-testid="autosave-dismiss-button"
          >
            {t('banners.autosave.dismiss')}
          </button>
        </div>
      )}

      {/* The app was opened without installing it (macOS): updates cannot work
          and its disk image must not go away. */}
      <RunLocationBanner />

      {/* In-app update banner (#579): available / downloading / ready to restart. */}
      <UpdateBanner />

      {/* Splash screen overlay */}
      {splashMounted && (
        <SplashScreen
          visible={showSplash}
          onTransitionEnd={() => setSplashMounted(false)}
        />
      )}

      {/* Drop indicator overlay */}
      {isDraggingImport && (
        <div
          className="absolute inset-0 z-50 bg-accent-20 border-4 border-dashed border-accent flex items-center justify-center pointer-events-none"
          data-testid="import-drop-indicator"
        >
          <div className="bg-panel p-6 rounded-lg shadow-xl text-center">
            <div className="text-4xl mb-2">📥</div>
            <div className="text-lg font-semibold">{t('app.dropOverlay.title')}</div>
            <div className="text-sm text-text-secondary mt-1">
              {project ? t('app.dropOverlay.existingProject') : t('app.dropOverlay.newProject')}
            </div>
          </div>
        </div>
      )}

      {view === 'global' || !project ? (
        <GlobalView />
      ) : (
        <SingleSystemView />
      )}

      <MemoryProbe />

      {/* Dialogs */}
      {activeDialog === 'import' && <ImportDialog />}
      {activeDialog === 'new-project' && <NewProjectDialog />}
      {activeDialog === 'open-from-speleodb' && <OpenFromSpeleoDbDialog />}
      {activeDialog === 'publish-to-speleodb' && <PublishToSpeleoDbDialog />}
      <SpeleoReadOnlyNotice />
      <SpeleoReloadConfirmDialog />
      {activeDialog === 'speleodb-done' && <SpeleoDoneDialog />}
      {activeDialog === 'speleodb-divergence' && <SpeleoDivergenceDialog />}
      {activeDialog === 'speleodb-restore' && <SpeleoRestoreDialog />}
      {activeDialog === 'speleodb-unwound-push' && <SpeleoUnwoundPushDialog />}
      {activeDialog === 'speleodb-discard-changes' && <SpeleoDiscardChangesDialog />}
      {activeDialog === 'speleodb-revert' && <SpeleoRevertDialog />}
      {activeDialog === 'speleodb-no-permission' && <SpeleoNoPermissionDialog />}
      {activeDialog === 'speleodb-unpushed-local' && <SpeleoUnpushedLocalDialog />}
      {activeDialog === 'speleodb-managed-file' && <SpeleoManagedFileDialog />}
      {activeDialog === 'new-project-for-import' && <NewProjectForImportDialog />}
      {activeDialog === 'dmp-selection' && dialogData.dmpFile ? (
        <DmpSelectionDialog
          dmpFile={dialogData.dmpFile as import('./types/commands').DmpFile}
          filePath={dialogData.filePath as string}
          onCancel={closeDialog}
          onContinue={(selectionCfg) => {
            // Continue to the new workflow
            const hasZeroDatums = (project?.zero_datums?.length ?? 0) > 0;
            openDialog(hasZeroDatums ? 'dmp-import-new' : 'zero-datum-selection', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
              selectionConfig: selectionCfg,
            });
          }}
        />
      ) : null}
      {activeDialog === 'dmp-import-new' && dialogData.dmpFile && dialogData.selectionConfig ? (
        <DmpNewImportDialog
          dmpFile={dialogData.dmpFile as import('./types/commands').DmpFile}
          selectionConfig={dialogData.selectionConfig as DmpSelectionConfig}
          project={project}
          stations={stations}
          zeroDatumConfig={dialogData.zeroDatumConfig as ZeroDatumConfigResult | undefined}
          savedManualPlacingState={dialogData.savedManualPlacingState as import('./components/Dialogs/DmpNewImportDialog').SavedManualPlacingState | undefined}
          autoStartManualPlacement={Boolean(dialogData.autoStartManualPlacement)}
          onCancel={closeDialog}
          onBack={() => {
            if (dialogData.zeroDatumConfig) {
              // Came through zero datum flow - go back to zero datum config.
              //
              // The config the user already entered rides along (#394 F10): the
              // wizard withdrew what it imported before calling this, so the
              // forward pass re-imports the anchor from scratch, and asking for
              // the GPS/name/shot edits a second time is the difference between
              // "step back and adjust one field" and "start over". Consumed by
              // ZeroDatumConfigDialog as its initial values.
              openDialog('zero-datum-config', {
                dmpFile: dialogData.dmpFile,
                filePath: dialogData.filePath,
                selectionConfig: dialogData.selectionConfig,
                zeroDatumLineIndex: (dialogData.zeroDatumConfig as ZeroDatumConfigResult).lineIndex,
                [ZERO_DATUM_CARRY_KEY]: dialogData.zeroDatumConfig,
              });
            } else {
              openDialog('dmp-selection', {
                dmpFile: dialogData.dmpFile,
                filePath: dialogData.filePath,
              });
            }
          }}
          onComplete={async (newLineIds?: number[], receipt?: import('./types/ipc/ImportReceipt').ImportReceipt) => {
            // Persist the freshly-imported project before anything else (#92) -
            // including before handing off to orphan placement - so the import
            // can never be lost. If the save failed, an error/permission dialog is
            // now showing; leave it up instead of dismissing it via closeDialog.
            if (!(await useProjectStore.getState().saveAfterImport())) {
              return;
            }
            const importUi = {
              closeDialog,
              setView,
              triggerFitToBounds,
              openDialog,
              showToast: useUIStore.getState().showToast,
            };
            // The suggest call is the ONLY thing wrapped in try/catch here
            // (non-fatal - a failed lookup just skips the suggestion step);
            // `finishImportWithoutOrphanSuggestions` sits outside it and
            // completes the import exactly once, so a throw partway through
            // IT can never fall through to a duplicate completion.
            if (newLineIds?.length) {
              let suggestions: OrphanPlacementSuggestion[] = [];
              try {
                suggestions = await invokeIpc<OrphanPlacementSuggestion[]>(
                  'suggest_orphan_placements',
                  { newlyImportedLineIds: newLineIds },
                  { purpose: 'suggest orphan placements after DMP import' }
                );
              } catch {
                // Non-fatal: proceed without orphan detection
              }
              if (suggestions.length > 0) {
                openDialog('orphan-placement', { suggestions, receipt });
                return;
              }
              await finishImportWithoutOrphanSuggestions('dmp-import-new', importUi, newLineIds, receipt);
              return;
            }
            // The shared exit, not a hand-rolled copy of it (#477). The inline
            // version this replaces did the same four things in the same order
            // and omitted the fifth - `setImportContext(null)` - so a completed
            // DMP import left its context set while every other importer
            // (TML/Compass/Walls/GPX, and both failure paths via
            // `surfaceImportFailure`) dropped it. The sibling branch had already
            // been fixed for exactly that reason: `OrphanPlacementDialog.finish`
            // clears it explicitly and points at #435 for this duplication.
            // Runs AFTER `saveAfterImport` above, which reads the context.
            completeImportToSingleView('dmp-import-new', importUi, receipt);
          }}
        />
      ) : null}
      {activeDialog === 'zero-datum-selection' && dialogData.dmpFile && dialogData.selectionConfig ? (
        <ZeroDatumSelectionDialog
          dmpFile={dialogData.dmpFile as import('./types/commands').DmpFile}
          selectionConfig={dialogData.selectionConfig as DmpSelectionConfig}
          filePath={dialogData.filePath as string}
          onCancel={closeDialog}
          onBack={() => {
            openDialog('dmp-selection', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
            });
          }}
          onSkip={() => {
            openDialog('dmp-import-new', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
              selectionConfig: dialogData.selectionConfig,
            });
          }}
          onSelectLine={(lineIndex) => {
            // Re-seed the carry (#534) only when the re-picked line matches
            // the one it was entered for - `carryZeroDatumConfig` owns that
            // decision so App.tsx and the routing tests share one expression.
            openDialog('zero-datum-config', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
              selectionConfig: dialogData.selectionConfig,
              zeroDatumLineIndex: lineIndex,
              [ZERO_DATUM_CARRY_KEY]: carryZeroDatumConfig(
                readCarriedZeroDatumConfig(dialogData),
                lineIndex
              ),
            });
          }}
        />
      ) : null}
      {activeDialog === 'zero-datum-config' && dialogData.dmpFile && dialogData.selectionConfig ? (
        <ZeroDatumConfigDialog
          dmpFile={dialogData.dmpFile as import('./types/commands').DmpFile}
          selectionConfig={dialogData.selectionConfig as DmpSelectionConfig}
          lineIndex={dialogData.zeroDatumLineIndex as number}
          filePath={dialogData.filePath as string}
          // Set by the wizard's Back handler above (one hop), OR relayed
          // through zero-datum-selection's own Back/forward pass when the
          // same line is re-picked (#534). A first visit, or a different
          // line pick, has no previous answers and the dialog falls back
          // to its defaults.
          initialConfig={readCarriedZeroDatumConfig(dialogData)}
          onCancel={closeDialog}
          onBack={(current) => {
            // Hand back the dialog's LIVE state, not just what it opened with
            // (#534) - a first-visit Back (no prior carry at all) still has
            // something worth restoring on a same-line forward pass.
            openDialog('zero-datum-selection', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
              selectionConfig: dialogData.selectionConfig,
              [ZERO_DATUM_CARRY_KEY]: current,
            });
          }}
          onConfirm={(result) => {
            openDialog('dmp-import-new', {
              dmpFile: dialogData.dmpFile,
              filePath: dialogData.filePath,
              selectionConfig: dialogData.selectionConfig,
              zeroDatumConfig: result,
            });
          }}
        />
      ) : null}
      {activeDialog === 'tml-import' && dialogData.tmlFile ? (
        <TmlImportDialog
          tmlFile={dialogData.tmlFile as import('./types/commands').TmlFile}
          filePath={dialogData.filePath as string}
        />
      ) : null}
      {activeDialog === 'compass-import' && dialogData.compassFile ? (
        <CompassImportDialog
          compassFile={dialogData.compassFile as import('./types/commands').CompassFile}
          filePath={dialogData.filePath as string}
        />
      ) : null}
      {activeDialog === 'walls-import' && dialogData.wallsFile ? (
        <WallsImportDialog
          wallsFile={dialogData.wallsFile as import('./types/commands').WallsFile}
          filePath={dialogData.filePath as string}
        />
      ) : null}
      {activeDialog === 'gpx-selection' && dialogData.gpxFile ? (
        <GpxSelectionDialog
          gpxFile={dialogData.gpxFile as import('./types/commands').GpxFile}
          filePath={dialogData.filePath as string}
        />
      ) : null}
      {activeDialog === 'gpx-placement' && dialogData.gpxFile ? (
        <GpxPlacementDialog />
      ) : null}
      {activeDialog === 'confirm-delete' && <ConfirmDialog />}
      {activeDialog === 'reverse-line' && <ReverseLineDialog />}
      {(activeDialog === 'delete-shot-choice' || activeDialog === 'bulk-delete') && <DeleteShotsDialog />}
      {activeDialog === 'merge' && <MergeDialog />}
      {activeDialog === 'closure' && <ClosureDialog />}
      {activeDialog === 'merge-projects' && <MergeProjectsDialog />}
      {activeDialog === 'draw-shot' && <DrawShotDialog />}
      {activeDialog === 'edit-line' && <EditLineDialog />}
      {activeDialog === 'edit-shot' && <EditShotDialog />}
      {activeDialog === 'edit-station' && <EditStationDialog />}
      {activeDialog === 'unmerge-stations' && <UnmergeStationsDialog />}
      {activeDialog === 'remove-closure' && <RemoveClosureDialog />}
      {activeDialog === 'shown-identity-edit' && <ShownIdentityEditDialog />}
      {activeDialog === 'unsaved-changes' && <UnsavedChangesDialog />}
      {activeDialog === 'error' && <ErrorDialog />}
      {activeDialog === 'import-blocked' && <ImportBlockedDialog />}
      {activeDialog === 'save-permission' && <SavePermissionDialog />}
      {activeDialog === 'confirm-overwrite' && <OverwriteConfirmDialog />}
      {activeDialog === 'save-conflict' && <SaveConflictDialog />}
      {activeDialog === 'delete-project' && <DeleteProjectDialog />}
      {activeDialog === 'context-menu' && <ContextMenu />}
      {activeDialog === 'line-adjust' && <LineAdjustDialog />}
      {activeDialog === 'settings' && <SettingsDialog />}
      {activeDialog === 'project-settings' && <ProjectSettingsDialog />}
      {activeDialog === 'split-line-here' && <SplitLineHereDialog />}
      {activeDialog === 'mnemo-import' && <MnemoImportDialog />}
      {activeDialog === 'combine-lines' && <CombineLinesDialog />}
      {activeDialog === 'insert-station' && <InsertStationDialog />}
      {activeDialog === 'corruption-recovery' && <CorruptionRecoveryDialog />}
      {activeDialog === 'debug' && <DebugDialog />}
      {activeDialog === 'swap-comments' && <SwapCommentsDialog />}
      {activeDialog === 'unrecognised-shot-kind' && <UnrecognisedShotKindDialog />}
      {activeDialog === 'orphan-placement' && (
        <OrphanPlacementDialog
          suggestions={(dialogData.suggestions ?? []) as OrphanPlacementSuggestion[]}
          receipt={dialogData.receipt as import('./types/ipc/ImportReceipt').ImportReceipt | undefined}
        />
      )}
      {activeDialog === 'keyboard-shortcuts' && <KeyboardShortcutsDialog />}
      {activeDialog === 'import-receipt' && <ImportReceiptDialog />}
      {activeDialog === 'import-as-new-project' && <ImportAsNewProjectDialog />}
      {activeDialog === 'add-or-open-project' && <AddOrOpenProjectDialog />}
      {activeDialog === 'launch-open-confirm' && <LaunchOpenConfirmDialog />}

      {onboarding.activeStep && (
        <OnboardingOverlay
          step={onboarding.activeStep}
          stepIndex={onboarding.stepIndex}
          stepCount={onboarding.stepCount}
          canGoBack={onboarding.canGoBack}
          onBack={onboarding.back}
          onNext={onboarding.next}
          onSkipCurrent={onboarding.skip}
          onSkipAll={disableOnboardingGuides}
        />
      )}

      {/* Telemetry opt-in (shown once on first launch when feature is available, deferred during onboarding) */}
      {config && !onboarding.activeStep && (
        <TelemetryOptInDialog config={config} onConfigChanged={setConfig} />
      )}

      {/* Held-lock resume/release prompt (#201): an INDEPENDENT top-layer overlay
          (rendered last so its portal sits above any open dialog), so a login done
          from inside another dialog - e.g. the Settings account panel - layers it
          OVER that dialog instead of replacing it, leaving Settings intact. */}
      {heldLockPromptOpen && <HeldLockResumeDialog />}

      {/* The exit prompts: independent overlays (own stores, awaited by their
          callers) so they layer over the dialog that raised them - the SpeleoDB
          browser, Settings during a sign-out, an import wizard at quit - instead
          of evicting it from the single dialog slot. See utils/speleoExit. */}
      <SpeleoSignOutDialog />
      <SpeleoExitDialog />
      {/* A quit waiting for a SpeleoDB transfer (lock#6): after the exit prompts so
          it layers over the upload progress it is waiting on. */}
      <QuitWaitDialog />
      <ExitConfirmDialog />
      {/* "Couldn't hand back the lock" (utils/speleoReleaseFailure): raised by the
          close, project switch or quit it interrupts, possibly from inside another
          dialog, so it layers over all of the exit prompts above. */}
      <SpeleoReleaseFailedDialog />

      {/* [#258] "Which file is the survey?" - raised when a SpeleoDB dump holds
          more than one openable file. Independent and mounted LAST so it layers
          over whichever surface asked: this question comes from the Open-from-
          SpeleoDB browser, GlobalView, the refused-open prompt and the revision
          history alike, and three of those already hold the single dialog slot. */}

      {/* Toast stack (portals itself for z-index reliability). Mounted
          unconditionally: its screen-reader live regions must exist before their
          content changes, or the first toast of a run goes unannounced. */}
      <ToastStack />

      {/* ARIA live region for selection announcements (mounted permanently) */}
      <div
        id="selection-announcer"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {selectionAnnouncement}
      </div>
    </div>
  );
}

export default App;

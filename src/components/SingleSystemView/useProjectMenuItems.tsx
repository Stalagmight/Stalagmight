import { useSpeleoStore } from '../../store/speleoStore';
/**
 * Builds the in-project hamburger (AppMenu) items for SingleSystemView.
 *
 * Reuses the shared GlobalView rows (New/Open/Settings/Debug/Quit) from
 * appMenuItems and adds the project-specific actions (Save, Save As, Save and
 * Close, Close Project, Export / Close export, Local settings, Project Details). Item ids
 * reuse the GlobalView/legacy test-ids for matching actions so existing e2e
 * selectors/helpers keep working.
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useProject } from '../../hooks/useProject';
import { useUIStore } from '../../store/uiStore';
import { useExportStore } from '../../store/exportStore';
import { useProjectStore } from '../../store/projectStore';
import { selectFileReadOnly } from '../../hooks/useEditingBlocked';
import { setSource } from '../../utils/telemetry';
import { MENU_ICON_COLORS } from '../common/menuColors';
import {
  leadingMenuItems,
  serviceMenuItems,
  quitMenuItem,
  importMenuItem,
  mnemoImportMenuItem,
} from '../common/appMenuItems';
import type { AppMenuItem } from '../common/AppMenu';
import {
  SaveIcon,
  CloseIcon,
  ChevronLeftIcon,
  ExportIcon,
  SlidersIcon,
  InfoIcon,
  DatabaseIcon,
  LayersIcon,
  MapIcon,
  TargetIcon,
} from '../common/icons';
import { readOnlyFileNoticeKey } from '../../utils/readOnlyFileKind';

/** The rows that open, replace, relocate or close the project, or import into it:
 *  none may run under an export being written (it exports THIS project's file
 *  and preview), so they are disabled meanwhile, like the Close export row. */
const PROJECT_LIFECYCLE_ROWS: ReadonlySet<string> = new Set([
  'app-menu-new-project',
  'global-open-project-button',
  'project-menu-save-as',
  'project-menu-save-and-close',
  'global-import-menu-button',
  'app-menu-import-from-mnemo',
  'back-button',
]);

interface UseProjectMenuItemsArgs {
  /** The SingleSystemView-wrapped save (cancels autosave, then saves). */
  onSave: (opts?: { closeAfterSave?: boolean }) => Promise<{ success: boolean } | null | undefined>;
  /** A save (auto or manual) failed - flag the Save row with a dark-red bg. */
  saveFailed?: boolean;
}

export function useProjectMenuItems({ onSave, saveFailed = false }: UseProjectMenuItemsArgs): AppMenuItem[] {
  const { t } = useTranslation();
  const {
    handleNewProject,
    handleSaveProjectAs,
    handleCloseProject,
  } = useProject();
  const openDialog = useUIStore((s) => s.openDialog);
  const inExport = useUIStore((s) => s.appMode === 'export');
  const enterExport = useUIStore((s) => s.enterExport);
  const closeExport = useUIStore((s) => s.closeExport);
  // An export being written keeps the Export workspace open (closeExport refuses).
  const exportRunning = useExportStore((s) => s.exporting);
  const showDevStats = useUIStore((s) => s.showDevStats);
  const showMemoryStats = useUIStore((s) => s.showMemoryStats);
  const showMapStats = useUIStore((s) => s.showMapStats);
  const showZoomStats = useUIStore((s) => s.showZoomStats);
  const toggleDisplay = useUIStore((s) => s.toggleDisplay);

  const speleoLink = useSpeleoStore((s) => s.link);
  // A file made with a newer Stalagmight (demo issue N-1): this version saves
  // it nowhere and adds nothing to it, so the rows that would try are off and
  // say why (on hover, and a click shows the read-only notice). Open, Export
  // and Close Project stay.
  const fileReadOnly = useProjectStore(selectFileReadOnly);
  return useMemo(() => {
    const sz = 18;
    const readOnlyOff: Partial<AppMenuItem> = fileReadOnly
      ? { disabled: true, disabledReason: t(readOnlyFileNoticeKey()) }
      : {};

    const saveAndClose = async () => {
      // Nothing of the user's can be unsaved in a read-only file: just close
      // (its row is off, but a close must never route through a save that can
      // only be refused).
      if (selectFileReadOnly(useProjectStore.getState())) {
        await handleCloseProject();
        return;
      }
      // Pass the close intent so a deferred Save-As (the overwrite-confirm dialog)
      // still closes the project after it saves. A direct save returns the result
      // and we close here; a save routed to the overwrite dialog returns null and
      // that dialog finishes the close once the user confirms.
      const result = await onSave({ closeAfterSave: true });
      // Only leave the project if the save actually succeeded (a cancelled
      // Save As returns null; an integrity/permission block returns success:false).
      // handleCloseProject now owns the held-lock close guard (fix 1), so the T2d
      // "push & release before closing" prompt fires here too.
      if (result && result.success) {
        await handleCloseProject();
      }
    };

    // "Project Details" = clear the selection so the Details panel shows
    // <ProjectStats>, then reveal the panel. revealDetailPanel (not
    // toggleDetailPanel) so a hover-mode user's reveal preference isn't silently
    // overwritten with 'pin' just to view stats.
    const showProjectDetails = () => {
      const ui = useUIStore.getState();
      ui.clearSelection();
      ui.revealDetailPanel();
    };

    const items: AppMenuItem[] = [
      ...leadingMenuItems(t, { onNewProject: handleNewProject }, 'hamburger'),
      { id: 'project-menu-sep-1', label: '', separator: true },
      {
        id: 'toolbar-save-button',
        label: t('common.actions.save'),
        icon: <SaveIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.save,
        dangerBg: saveFailed,
        action: 'save',
        // Tag the save with the toolbar/menu entry point (the old toolbar Save
        // button did this; the menu must too, or save_project loses its source).
        onClick: () => { setSource('toolbar'); void onSave(); },
        ...readOnlyOff,
      },
      {
        id: 'project-menu-save-as',
        // A SpeleoDB-managed project has one working copy (the cache file), so an
        // explicit destination writes a detached UNLINKED copy and the session
        // stays put - the label says so. The action is unchanged: the backend
        // decides copy-vs-relocate from the link, not from which label was shown.
        label: speleoLink ? t('singleView.menu.saveACopy') : t('singleView.menu.saveAs'),
        icon: <SaveIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.save,
        action: 'save_as',
        onClick: () => { void handleSaveProjectAs(); },
        // Off too: a copy is written by this version's encoder, which would
        // drop what the newer version stored (the backend refuses it).
        ...readOnlyOff,
      },
      {
        id: 'project-menu-save-and-close',
        label: t('singleView.menu.saveAndClose'),
        icon: <SaveIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.save,
        onClick: () => { void saveAndClose(); },
        ...readOnlyOff,
        // Off too, but what the user wants here is to close: the reason
        // points to the row that does (demo finding V-4).
        ...(fileReadOnly ? { disabledReason: t('singleView.menu.saveAndCloseReadOnly') } : {}),
      },
      { id: 'project-menu-sep-2', label: '', separator: true },
      // Import means "add MNemo data to THIS project" (#508), so it offers a
      // .dmp-only picker - the one format that is additive to an open project.
      // Switching projects stays on the Open row above, which keeps the full
      // unified picker and its replacement guards. No editingBlocked disable:
      // the router rejects exactly the additive DMP case, with a tailored
      // message naming the read-only cause. A read-only FILE is the exception:
      // nothing can be added to it whatever is picked, and no switch fixes it.
      { ...importMenuItem(t), ...readOnlyOff },
      ...mnemoImportMenuItem(t, { onOpen: () => openDialog('mnemo-import') }).map((item) => ({
        ...item,
        ...readOnlyOff,
      })),
      // Export is a workspace, not a dialog: this row enters it, and inside it
      // the same row (and its Ctrl+E hint) closes it again, back to the mode it
      // was entered from - so the menu never offers an action that does nothing.
      {
        id: 'toolbar-export-button',
        label: inExport ? t('exportPanel.close') : t('common.actions.export'),
        icon: inExport ? <ChevronLeftIcon size={sz} /> : <ExportIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.export,
        action: 'export',
        ...(inExport && exportRunning ? { disabled: true, title: t('exportPanel.inProgress') } : {}),
        onClick: () => {
          setSource('toolbar');
          if (inExport) closeExport();
          else enterExport();
        },
      },
      { id: 'project-menu-sep-3', label: '', separator: true },
      {
        id: 'project-menu-project-settings',
        label: t('singleView.menu.projectSettings'),
        icon: <SlidersIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.projectSettings,
        onClick: () => openDialog('project-settings'),
      },
      {
        id: 'project-menu-project-details',
        label: t('singleView.menu.projectDetails'),
        icon: <InfoIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.projectDetails,
        onClick: showProjectDetails,
      },
      { id: 'project-menu-sep-4', label: '', separator: true },
      ...serviceMenuItems(t, { onSettings: () => openDialog('settings'), onDebug: () => openDialog('debug') }, [
        {
          id: 'display-toggle-showDevStats',
          label: t('singleView.menu.devStats'),
          icon: <DatabaseIcon size={sz} />,
          iconColor: MENU_ICON_COLORS.debug,
          checked: showDevStats,
          onClick: () => toggleDisplay('showDevStats'),
        },
        {
          id: 'display-toggle-showMemoryStats',
          label: t('singleView.menu.memoryStats'),
          icon: <LayersIcon size={sz} />,
          iconColor: MENU_ICON_COLORS.debug,
          checked: showMemoryStats,
          onClick: () => toggleDisplay('showMemoryStats'),
        },
        {
          id: 'display-toggle-showMapStats',
          label: t('singleView.menu.mapStats'),
          icon: <MapIcon size={sz} />,
          iconColor: MENU_ICON_COLORS.debug,
          checked: showMapStats,
          onClick: () => toggleDisplay('showMapStats'),
        },
        {
          id: 'display-toggle-showZoomStats',
          label: t('singleView.menu.zoomStats'),
          icon: <TargetIcon size={sz} />,
          iconColor: MENU_ICON_COLORS.debug,
          checked: showZoomStats,
          onClick: () => toggleDisplay('showZoomStats'),
        },
      ]),
      { id: 'project-menu-sep-5', label: '', separator: true },
      {
        id: 'back-button',
        label: t('singleView.menu.closeProject'),
        icon: <CloseIcon size={sz} />,
        iconColor: MENU_ICON_COLORS.close,
        // handleCloseProject now routes a lock-held close through the speledb-close
        // guard itself (fix 1).
        onClick: () => { void handleCloseProject(); },
      },
      quitMenuItem(t),
    ];
    if (!exportRunning) return items;
    const busy = { disabled: true, title: t('exportPanel.inProgress') };
    return items.map((item) => (PROJECT_LIFECYCLE_ROWS.has(item.id) ? { ...item, ...busy } : item));
  }, [t, openDialog, inExport, exportRunning, enterExport, closeExport, showDevStats, showMemoryStats, showMapStats, showZoomStats, toggleDisplay, onSave, saveFailed, handleNewProject, handleSaveProjectAs, handleCloseProject, speleoLink, fileReadOnly]);
}

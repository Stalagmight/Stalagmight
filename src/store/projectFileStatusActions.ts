import type { StoreApi } from 'zustand';
import { invokeIpc } from '../utils/ipc';
import type { ProjectStore } from './projectStore';
import type { ConversionFile } from '../types/ipc/ConversionFile';
import type { ConversionNoticeView } from '../types/ipc/ConversionNoticeView';
import type { ConversionSource } from '../types/ipc/ConversionSource';
import type { FormatUpgradeView } from '../types/ipc/FormatUpgradeView';
import type { ReadOnlyReasonView } from '../types/ipc/ReadOnlyReasonView';
import type { AcceptedFormatUpgrade } from '../types/ipc/AcceptedFormatUpgrade';
import { setReadOnlyFileAwaitingUpgrade } from '../utils/readOnlyFileKind';
import { useUIStore } from './uiStore';
import i18n from '../i18n';
import { TOAST_KEYS } from '../utils/toastKeys';

/**
 * What the open project's FILE says about it, beside the survey (`.stalx` v2,
 * plan 6.4 and 7.2.10): whether it was made with a newer Stalagmight (so it is
 * open read-only), and the one-time notice a legacy file's conversion left.
 *
 * Split out of `projectStore.ts` for the reason `projectHistoryBannerActions.ts`
 * gives (that file is held by the TS file-size ratchet). Same `(set, get)` shape,
 * spread into `create<ProjectStore>`. The STATE is the store's: it resets it on
 * load, create and close by spreading {@link FILE_STATUS_CLEARED}.
 */
export interface ProjectFileStatusState {
  /** Why the open file is read-only ("made with a newer Stalagmight": a feature
   *  or survey field this build does not know), or null when the file allows
   *  edits. The backend refuses every edit, undo and save of such a file with
   *  `READ_ONLY_FILE: ...`; the frontend gates its editing controls on it
   *  (`useEditingBlocked`) and shows a banner. */
  fileReadOnlyReason: string | null;
  /** The open file is in an older format and read-only until the user
   *  accepts its upgrade (docs/plans/2026-12-30_upgrade-gate.md): what the
   *  prompt and the banner show. Null otherwise. Asked again on every open:
   *  nothing about the choice is remembered. */
  formatUpgrade: FormatUpgradeView | null;
  /** Where the original of the upgrade the user just accepted is kept, for
   *  the banner that names it (with Show) until dismissed. */
  formatUpgradeKept: string | null;
  /** The notice a legacy (SQLite) open leaves when the conversion changed
   *  what a line shows: the changes, a renamed-stations list for Details, and
   *  the file's state, which a converting save moves on
   *  (`noteLegacyConverted`). Shown as a banner until dismissed. The backend
   *  hands it over once. */
  conversionNotice: ConversionNoticeView | null;
  /** The file on disk is still the 0.6.0 file the project was opened from:
   *  no save has converted it yet, so the status bar says so instead of
   *  "Saved" (demo issue N-6). True for a conversion that raised no notice
   *  too. A converting save clears it (`noteLegacyConverted`). */
  legacyFileOnDisk: boolean;
  /** Opening the 0.6.0 file changed its survey (a merge became a loop
   *  closure, a line moved: `ConversionNoticeView.unsaved`), so the project is
   *  modified although nobody edited it. Read it through
   *  {@link selectProjectModified}, which ends it with the converting save.
   *  Kept apart from `isDirty` on purpose: that flag arms autosave, which would
   *  convert a file the user has only looked at. */
  conversionUnsaved: boolean;
}

/**
 * Whether the open project holds something no save has written: the user's
 * edits, or a change the open itself made to an old file's survey. For what the
 * user SEES (status bar, window title); whether an exit asks is
 * `askOpenProjectUnsaved`'s answer, which knows both.
 */
export function selectProjectModified(
  s: Pick<ProjectStore, 'isDirty' | 'conversionUnsaved' | 'legacyFileOnDisk'>,
): boolean {
  return s.isDirty || selectOnlyConversionUnsaved(s);
}

/** Modified by the open alone: no edit of the user's is unsaved. */
export function selectOnlyConversionUnsaved(
  s: Pick<ProjectStore, 'isDirty' | 'conversionUnsaved' | 'legacyFileOnDisk'>,
): boolean {
  return !s.isDirty && s.conversionUnsaved && s.legacyFileOnDisk;
}

export interface ProjectFileStatusActions {
  /** Ask the backend for the open file's status: the read-only reason and
   *  whether it is still a 0.6.0 file (peeks), and the conversion notice
   *  (taken once). */
  checkFileStatus: () => Promise<void>;
  /** Read the read-only reason again (the upgrade banner, while SpeleoDB has
   *  not said it accepts the new format). */
  refreshReadOnlyReason: () => Promise<void>;
  /** Accept the open older-format project's upgrade: the backend keeps the
   *  original and makes it editable. Resolves with the kept path (null when
   *  the original's unfinished changes cannot be folded in, so its own save
   *  refuses to replace it); rejects with the backend's refusal. */
  acceptFormatUpgrade: (acknowledgeMismatch: boolean) => Promise<string | null>;
  /** Hide the banner that names the kept original. */
  dismissFormatUpgradeKept: () => void;
  /** Hide the conversion notice for the open project. */
  dismissConversionNotice: () => void;
  /** A save converted the open project from a 0.6.0 file
   *  (`CommandResult.legacy_converted`, demo issue I-5): the banner, when it
   *  shows, now says it was saved; with none showing, a toast says so (one
   *  event, one surface: docs/notifications.md). */
  noteLegacyConverted: (file: ConversionFile, from?: ConversionSource) => void;
}

/** The cleared state, as ONE spreadable value (see `HISTORY_BANNER_CLEARED`). */
export const FILE_STATUS_CLEARED = {
  fileReadOnlyReason: null,
  formatUpgrade: null,
  formatUpgradeKept: null,
  conversionNotice: null,
  legacyFileOnDisk: false,
  conversionUnsaved: false,
} as const;

/** Last-issued-wins, as for the other post-load checks. */
let fileStatusCheckSeq = 0;

/** The dialog that asks before an older-format project is upgraded. */
export const FORMAT_UPGRADE_DIALOG = 'format-upgrade';

/** The store fields a read-only reason sets. */
function readOnlyFields(view: ReadOnlyReasonView | null | undefined) {
  const formatUpgrade = view?.awaiting_upgrade ?? null;
  setReadOnlyFileAwaitingUpgrade(formatUpgrade !== null);
  return { fileReadOnlyReason: view?.text ?? null, formatUpgrade };
}

export function createProjectFileStatusActions(
  set: StoreApi<ProjectStore>['setState'],
  get: StoreApi<ProjectStore>['getState'],
): ProjectFileStatusActions {
  return {
    checkFileStatus: async () => {
      // Correlated with the project open when the check STARTED, exactly as
      // checkHistoryDiscarded does: a reply that lands after a switch or a
      // close must not paint the previous file's status over the new one.
      const pathAtStart = get().project?.file_path ?? null;
      const opAtStart = get().loading.clientOpId;
      const mySeq = ++fileStatusCheckSeq;
      const stale = () => {
        const cur = get();
        return (
          mySeq !== fileStatusCheckSeq ||
          cur.project === null ||
          (cur.project.file_path ?? null) !== pathAtStart ||
          cur.loading.clientOpId !== opAtStart
        );
      };
      try {
        const readOnly = await invokeIpc<ReadOnlyReasonView | null>('project_read_only_reason', undefined, {
          purpose: 'learn whether the open file is read-only: made with a newer Stalagmight, or awaiting its upgrade',
        });
        if (!stale()) {
          const asked = get().formatUpgrade !== null;
          const fields = readOnlyFields(readOnly);
          set(fields);
          // Every open of an older-format file asks; the banner keeps the
          // question open when another dialog owns the screen.
          const ui = useUIStore.getState();
          if (fields.formatUpgrade !== null && !asked && ui.activeDialog === null) {
            ui.openDialog(FORMAT_UPGRADE_DIALOG);
          }
        }
      } catch (e) {
        console.error('Failed to read the project read-only reason:', e);
      }
      try {
        const legacy = await invokeIpc<boolean>('project_file_is_legacy', undefined, {
          purpose: 'say in the status bar that the file on disk is still the old format',
        });
        if (!stale()) set({ legacyFileOnDisk: legacy === true });
      } catch (e) {
        console.error('Failed to read whether the project file is the old format:', e);
      }
      try {
        // A take: the backend answers it once per open. A second check (React
        // StrictMode runs the effect twice) gets null and must not clear it.
        const notice = await invokeIpc<ConversionNoticeView | null>('take_conversion_notice', undefined, {
          purpose: 'show the old-format conversion notice once',
        });
        if (notice && !stale()) set({ conversionNotice: notice, conversionUnsaved: notice.unsaved === true });
      } catch (e) {
        console.error('Failed to read the conversion notice:', e);
      }
    },

    refreshReadOnlyReason: async () => {
      const pathAtStart = get().project?.file_path ?? null;
      const readOnly = await invokeIpc<ReadOnlyReasonView | null>('project_read_only_reason', undefined, {
        purpose: 'learn whether SpeleoDB now accepts the upgrade of the open older-format project',
      });
      if ((get().project?.file_path ?? null) === pathAtStart) set(readOnlyFields(readOnly));
    },

    acceptFormatUpgrade: async (acknowledgeMismatch) => {
      const accepted = await invokeIpc<AcceptedFormatUpgrade>(
        'accept_format_upgrade',
        { acknowledgeMismatch },
        { purpose: 'upgrade an older-format project the user chose to upgrade' },
      );
      setReadOnlyFileAwaitingUpgrade(false);
      const notice = get().conversionNotice;
      set({
        fileReadOnlyReason: null,
        formatUpgrade: null,
        formatUpgradeKept: accepted.kept_path,
        conversionUnsaved: accepted.conversion_unsaved,
        // Shown while read-only, the notice said nothing would be saved; now
        // the next save writes the new format.
        ...(notice?.file === 'read_only' ? { conversionNotice: { ...notice, file: 'not_yet_saved' as const } } : {}),
      });
      return accepted.kept_path;
    },

    dismissFormatUpgradeKept: () => set({ formatUpgradeKept: null }),

    dismissConversionNotice: () => set({ conversionNotice: null }),

    noteLegacyConverted: (file, from) => {
      // Either way the open project now lives in a version 2 file.
      set({ legacyFileOnDisk: false });
      // An earlier 0.6 file's own build cannot open what this save wrote: the
      // toast says so even when the banner follows the save.
      const earlier = from === 'earlier_version_2' && file === 'saved';
      const notice = get().conversionNotice;
      if (notice !== null) set({ conversionNotice: { ...notice, file } });
      if (earlier) {
        useUIStore.getState().showToast(i18n.t('saveNotices.earlierVersion2Upgraded'), TOAST_KEYS.LEGACY_CONVERTED, 'success');
        return;
      }
      if (notice !== null) return;
      const key = file === 'saved_as_new_file' ? 'saveNotices.legacyConvertedNewFile' : 'saveNotices.legacyConverted';
      useUIStore.getState().showToast(i18n.t(key), TOAST_KEYS.LEGACY_CONVERTED, 'success');
    },
  };
}

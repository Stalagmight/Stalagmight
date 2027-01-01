import type { StoreApi } from 'zustand';
import { invokeIpc } from '../utils/ipc';
import type { ProjectStore } from './projectStore';
import type { ConversionFile } from '../types/ipc/ConversionFile';
import type { ConversionNoticeView } from '../types/ipc/ConversionNoticeView';
import { useUIStore } from './uiStore';
import i18n from '../i18n';
import { TOAST_KEYS } from '../utils/toastKeys';
import { askAboutUnrecognisedShotKinds } from './unrecognisedShotKinds';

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
  /** Ask the backend only for any deferred unrecognised-shot-kind prompt
   *  (never drains `take_conversion_notice`). */
  checkUnrecognisedShotKinds: () => Promise<void>;
  /** Hide the conversion notice for the open project. */
  dismissConversionNotice: () => void;
  /** A save converted the open project from a 0.6.0 file
   *  (`CommandResult.legacy_converted`, demo issue I-5): the banner, when it
   *  shows, now says it was saved; with none showing, a toast says so (one
   *  event, one surface: docs/notifications.md). */
  noteLegacyConverted: (file: ConversionFile) => void;
}

/** The cleared state, as ONE spreadable value (see `HISTORY_BANNER_CLEARED`). */
export const FILE_STATUS_CLEARED = {
  fileReadOnlyReason: null,
  conversionNotice: null,
  legacyFileOnDisk: false,
  conversionUnsaved: false,
} as const;

/** Last-issued-wins, as for the other post-load checks. */
let fileStatusCheckSeq = 0;

function isSameProject(
  get: StoreApi<ProjectStore>['getState'],
  pathAtStart: string | null,
  opAtStart: number,
): boolean {
  const cur = get();
  return (
    cur.project !== null &&
    (cur.project.file_path ?? null) === pathAtStart &&
    cur.loading.clientOpId === opAtStart
  );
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
      const sameProject = () => isSameProject(get, pathAtStart, opAtStart);
      const stale = () => mySeq !== fileStatusCheckSeq || !sameProject();
      try {
        const readOnly = await invokeIpc<string | null>('project_read_only_reason', undefined, {
          purpose: 'learn whether the open file was made with a newer Stalagmight',
        });
        if (!stale()) set({ fileReadOnlyReason: readOnly ?? null });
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
      // Guard the one-shot take on project path + clientOpId only, so two
      // overlapping checks for the same project never drop a consumed reply.
      if (!sameProject()) return;
      await askAboutUnrecognisedShotKinds(0, sameProject);
    },

    checkUnrecognisedShotKinds: async () => {
      const pathAtStart = get().project?.file_path ?? null;
      const opAtStart = get().loading.clientOpId;
      if (pathAtStart === null) return;
      await askAboutUnrecognisedShotKinds(0, () => isSameProject(get, pathAtStart, opAtStart));
    },

    dismissConversionNotice: () => set({ conversionNotice: null }),

    noteLegacyConverted: (file) => {
      // Either way the open project now lives in a version 2 file.
      set({ legacyFileOnDisk: false });
      const notice = get().conversionNotice;
      if (notice !== null) {
        set({ conversionNotice: { ...notice, file } });
        return;
      }
      const key = file === 'saved_as_new_file' ? 'saveNotices.legacyConvertedNewFile' : 'saveNotices.legacyConverted';
      useUIStore.getState().showToast(i18n.t(key), TOAST_KEYS.LEGACY_CONVERTED, 'success');
    },
  };
}

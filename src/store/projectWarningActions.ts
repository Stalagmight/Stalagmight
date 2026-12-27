import type { StoreApi } from 'zustand';
import i18n from '../i18n';
import { invokeIpc } from '../utils/ipc';
import type { ProjectWarning } from '../types/commands';
import { useSpeleoStore } from './speleoStore';
import { useUIStore } from './uiStore';
import { captureCommandSession, sessionChanged } from './projectSession';
import type { ProjectStore } from './projectStore';
import { notifyIfEditingBlocked } from '../hooks/useEditingBlocked';
import { showBlockedNotice, showReadOnlyFileNotice } from '../utils/blockedNotice';
import {
  isEditDisabledError,
  isReadOnlyFileError,
  isReverifyDivergedError,
  READ_ONLY_EDIT_NOTICE,
} from '../utils/editErrors';
import { TOAST_KEYS } from '../utils/toastKeys';

/**
 * The validation warnings and their ignores (resolve / unresolve).
 *
 * Split out of `projectStore.ts` (held by the TS file-size ratchet) at the API
 * boundary, the way `projectHistoryBannerActions.ts` is.
 *
 * On the station-graph model an ignore is survey content (plan 6.5): the
 * backend keeps it in memory, marks the project dirty and writes it with the
 * next save, with no undo entry. It used to be written into the file at once,
 * so the frontend never dirtied the project for one. Now it must, or autosave
 * would not save the ignore and the exit prompt would let "Don't save" pass
 * without asking. The backend's own flag (`has_unsaved_changes`) is the
 * authority; asking it covers a resolve and unresolve that cancel out too.
 *
 * An ignore also moves `projectTreeGeneration`, as every edit does: a save in
 * flight clears `isDirty` only when the tree is the one it was issued for, so
 * an ignore that reached the backend after that save stays unsaved here too.
 */
export interface ProjectWarningActions {
  refreshWarnings: () => Promise<void>;
  resolveWarning: (lineId: number, shotId: number, warningCode: string, comment?: string) => Promise<boolean>;
  unresolveWarning: (lineId: number, shotId: number, warningCode: string) => Promise<boolean>;
}

export function createProjectWarningActions(
  set: StoreApi<ProjectStore>['setState'],
  get: StoreApi<ProjectStore>['getState'],
  nextTreeGeneration: () => number,
): ProjectWarningActions {
  const captureProjectSession = () => {
    const issued = get();
    const project = issued.project;
    if (project === null) return null;
    const pathAtStart = project.file_path ?? null;
    const createdAtStart = project.created_at ?? null;
    const opAtStart = issued.loading.clientOpId;
    return () => {
      const cur = get();
      return (
        cur.project !== null &&
        (cur.project.file_path ?? null) === pathAtStart &&
        (cur.project.created_at ?? null) === createdAtStart &&
        cur.loading.clientOpId === opAtStart
      );
    };
  };

  /**
   * Follow the backend's dirty flag after an ignore changed (see above).
   *
   * The reply belongs to the project open when the ignore was issued: the same
   * file, the same `created_at` AND the same load (`loading.clientOpId`, which
   * every open bumps), as `checkFileStatus` correlates. `created_at` alone let a
   * reopen of the same file during the round trip take the reply, and a false
   * `isDirty` on a 0.6.0 file the user had only reopened would arm autosave,
   * which converts it.
   */
  const syncDirtyAfterIgnore = async (isSameSession: () => boolean): Promise<void> => {
    if (!isSameSession()) return;
    set({ projectTreeGeneration: nextTreeGeneration() });
    try {
      const dirty = await invokeIpc<boolean>('has_unsaved_changes', undefined, {
        purpose: 'keep the unsaved-changes state in step after a warning ignore',
      });
      // Only ever SET it from here: a cleared backend flag says nothing about
      // edits the frontend is still tracking (a save in flight clears both).
      if (dirty && isSameSession()) set({ isDirty: true });
    } catch (e) {
      // The ignore itself landed; failing safe means assuming it is unsaved.
      console.error('Failed to read the unsaved-changes flag:', e);
      if (isSameSession()) set({ isDirty: true });
    }
  };

  /**
   * Surface a backend warning-ignore refusal or error through ONE channel:
   * re-verify divergence opens the divergence prompt, read-only refusals show
   * the shared blocked-edit warning toast, and any other error shows one
   * localized failure toast (no duplicate messaging from callers).
   */
  const surfaceWarningMutationError = (e: unknown, fallbackKey: string, logLabel: string): void => {
    const message = typeof e === 'string' ? e : e instanceof Error ? e.message : String(e);
    if (isReverifyDivergedError(message)) {
      useSpeleoStore.getState().notifyReverifyDivergence();
      return;
    }
    if (isEditDisabledError(message)) {
      showBlockedNotice(READ_ONLY_EDIT_NOTICE());
      return;
    }
    if (isReadOnlyFileError(message)) {
      showReadOnlyFileNotice();
      return;
    }
    console.error(`${logLabel}:`, e);
    useUIStore.getState().showToast(i18n.t(fallbackKey), TOAST_KEYS.WARNING_RESOLVE, 'error');
  };

  return {
    refreshWarnings: async () => {
      const issued = captureCommandSession(get());
      try {
        const warnings = await invokeIpc<ProjectWarning[]>('get_project_warnings', undefined, {
          purpose: 'refresh validation warnings',
        });
        if (!sessionChanged(issued, get())) {
          set({ warnings });
        }
      } catch (e) {
        console.error('Failed to refresh warnings:', e);
        if (!sessionChanged(issued, get())) {
          set({ warnings: [] });
        }
      }
    },

    resolveWarning: async (lineId, shotId, warningCode, comment) => {
      if (notifyIfEditingBlocked()) return false;
      const isSameSession = captureProjectSession();
      try {
        await invokeIpc(
          'resolve_warning',
          { lineId, shotId, warningCode, comment },
          { purpose: 'acknowledge validation warning', fields: { lineId, shotId, warningCode } },
        );
        if (isSameSession !== null && !isSameSession()) return false;
        useSpeleoStore.getState().markForwardEdit();
        if (isSameSession !== null) await syncDirtyAfterIgnore(isSameSession);
        if (isSameSession === null || isSameSession()) {
          await get().refreshWarnings();
        }
        return true;
      } catch (e) {
        if (isSameSession !== null && !isSameSession()) return false;
        // Surface failure once here (including read-only and re-verify refusals)
        // and leave isDirty untouched.
        surfaceWarningMutationError(e, 'detailPanel.warnings.resolveFailed', 'Failed to resolve warning');
        return false;
      }
    },

    unresolveWarning: async (lineId, shotId, warningCode) => {
      if (notifyIfEditingBlocked()) return false;
      const isSameSession = captureProjectSession();
      try {
        await invokeIpc(
          'unresolve_warning',
          { lineId, shotId, warningCode },
          { purpose: 'reopen validation warning', fields: { lineId, shotId, warningCode } },
        );
        if (isSameSession !== null && !isSameSession()) return false;
        useSpeleoStore.getState().markForwardEdit();
        if (isSameSession !== null) await syncDirtyAfterIgnore(isSameSession);
        if (isSameSession === null || isSameSession()) {
          await get().refreshWarnings();
        }
        return true;
      } catch (e) {
        if (isSameSession !== null && !isSameSession()) return false;
        surfaceWarningMutationError(e, 'detailPanel.warnings.unresolveFailed', 'Failed to unresolve warning');
        return false;
      }
    },
  };
}

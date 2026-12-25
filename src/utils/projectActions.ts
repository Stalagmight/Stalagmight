/**
 * Shared, React-free project actions (New / Save As) invoked from BOTH the
 * hamburger menu (the `useProject` hook handlers) and the keyboard dispatchers
 * (`fileShortcutActions` / `useKeyboardShortcuts`).
 *
 * Centralizing them keeps the New-project unsaved-changes guard and the Save-As
 * + overwrite-confirm flow in exactly one place so the menu and keyboard paths
 * can't drift - they previously each had their own copy (the New-project guard
 * existed only on the menu path, and Save-As's `closeAfterSave` handling was
 * added to the menu copy but not the keyboard one).
 *
 * Stores are read via `getState()` so these are callable from raw keydown
 * handlers (outside React). Callers tag the telemetry entry-point source before
 * calling.
 */
import { exists } from '@tauri-apps/plugin-fs';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { useSpeleoStore } from '../store/speleoStore';
import { askSpeleoExit, openProjectNeedsSpeleoExitPrompt } from './speleoExit';
import { confirmWorkspaceDrafts, hasWorkspaceDrafts } from './workspaceDrafts';
import { surfaceSaveFailure } from './saveFeedback';
import { notifyIfFileReadOnly } from '../hooks/useEditingBlocked';
import i18n from '../i18n';
import { getErrorMessage, invokeIpc } from './ipc';
import { describeSpeleoError } from './speleoError';
import {
  ensureExtension,
  projectSaveFilters,
  saveDialog,
  PROJECT_EXTENSION,
} from './fileDialogs';
import { extractFilename } from './path';
import { askOpenProjectUnsaved } from './unsavedChanges';
import { TOAST_KEYS } from './toastKeys';
import type { CommandResult } from '../types/commands';

/**
 * Open the New Project dialog, guarding a dirty open project: defer to the
 * unsaved-changes dialog (which opens new-project on discard) instead of letting
 * `createProject` silently clobber unsaved edits. Mirrors the `.stalx`-open guard
 * in `routeOpenedFile`. In GlobalView no project is open, so this falls straight
 * through to the new-project dialog.
 *
 * #270: it also mirrors that guard's SpeleoDB half, which it was missing. Starting
 * a new project is one of the four ways to leave an open one, and gating on the
 * DISK-dirty bit alone let a remote project that was saved but still held a lock -
 * or still had edits SpeleoDB has never seen - be swapped out with no notice, while
 * closing the same project prompted. SpeleoDB first for the same reason `guardQuit`
 * orders it that way: that prompt subsumes the disk one (it has its own "save
 * changes locally" checkbox), and the reverse order would let "Discard Changes"
 * walk straight past the lock. The prompt reopens the new-project dialog itself
 * once resolved, so the user's New Project is not swallowed by the prompt.
 */
export async function newProjectGuarded(): Promise<void> {
  const { openDialog } = useUIStore.getState();
  const ps = useProjectStore.getState();
  if (ps.project && hasWorkspaceDrafts()) {
    // Unsent SpeleoDB input is asked about first; then the guards below run as usual.
    void confirmWorkspaceDrafts().then((discarded) => { if (discarded) void newProjectGuarded(); });
    return;
  }
  if (!ps.project) {
    openDialog('new-project');
  } else if (openProjectNeedsSpeleoExitPrompt()) {
    // The exit prompt closes the project per the user's answer; only then does
    // the New Project they asked for open.
    void askSpeleoExit('switch').then((closed) => {
      if (closed) useUIStore.getState().openDialog('new-project');
    });
  } else {
    // The frontend's edits, or changes only the backend tracks (a 0.6.0 file's
    // SpeleoDB bookkeeping), asked as every exit asks. A project that moved
    // during the ask is decided again for what is open now.
    const asked = await askOpenProjectUnsaved();
    if (!asked.stillOpen) return newProjectGuarded();
    if (asked.unsaved) openDialog('unsaved-changes', { pendingNewProject: true });
    else openDialog('new-project');
  }
}

/**
 * Save As: pick a path, then either defer to the overwrite-confirm dialog (the
 * file already exists) or save directly. Carries the caller's "close after a
 * successful save" intent (Save and Close) through the deferred overwrite flow.
 *
 * A failed save is routed through `surfaceSaveFailure` (a file changed on disk
 * opens the save prompt; permission denials already surfaced their own guidance
 * dialog). The guard is `!success`, NOT "has an error string", so a failure
 * that carries no message is never mistaken for a clean save.
 *
 * A file made with a newer Stalagmight gets no save dialog: this version
 * cannot write it anywhere without dropping what it does not understand (the
 * backend refuses every destination, `READ_ONLY_FILE`), so the worded
 * read-only notice says so before a path is picked for nothing (demo issue
 * N-1).
 */
export async function saveProjectAs(opts?: {
  closeAfterSave?: boolean;
  refreshRecents?: boolean;
}): Promise<CommandResult | null> {
  const { openDialog } = useUIStore.getState();
  if (useProjectStore.getState().project && notifyIfFileReadOnly()) return null;
  try {
    const selected = await saveDialog({ filters: projectSaveFilters() });
    if (!selected) return null;

    const finalPath = ensureExtension(selected, PROJECT_EXTENSION);
    try {
      if (await exists(finalPath)) {
        // The overwrite-confirm dialog performs the actual save. Carry the
        // close-after-save intent so the deferred flow still closes the project.
        openDialog('confirm-overwrite', {
          path: finalPath,
          fileName: extractFilename(finalPath),
          closeAfterSave: opts?.closeAfterSave ?? false,
          refreshRecents: opts?.refreshRecents ?? false,
        });
        return null;
      }
    } catch {
      // exists() failed - proceed with the save (the backend reports real errors).
    }

    const result = await useProjectStore.getState().saveProject(finalPath);
    if (result && !result.success) {
      surfaceSaveFailure(result.error, openDialog);
    } else if (result?.success && opts?.refreshRecents) {
      void useProjectStore.getState().loadRecentProjects();
    }
    return result;
  } catch (e) {
    // store.saveProject rejects only on an IPC-transport failure (real save
    // failures resolve as CommandResult{success:false}, handled above). Surface
    // it here rather than letting it escape as an unhandled rejection - the
    // keyboard (`void saveProjectAs()`) and menu (`void handleSaveProjectAs()`)
    // call sites don't catch. Return null (not a failure result) so the
    // delegating handleSaveProject doesn't surface a second dialog and
    // saveAndClose treats it as "not saved" and keeps the project open.
    surfaceSaveFailure(getErrorMessage(e, 'Failed to save project'), openDialog);
    return null;
  }
}

/**
 * Detach the open SpeleoDB project from SpeleoDB, keeping the user's work as a
 * plain unmanaged `.stalx` at a path they pick (#204 - the shared action behind
 * the no-permission prompt (10) and the divergence "keep my copy" path (11)).
 *
 * Order is the data-safety argument:
 *
 * 1. Save first. On a linked project an explicit destination writes a detached
 *    UNLINKED copy (`unlinked_copy_path`; the session stays on the managed
 *    file). The copy carries the survey data, settings and undo history - the
 *    user's work is durable at `finalPath` before anything is given up. If the
 *    dialog is cancelled or the save fails, nothing is given up. Unsaved edits
 *    go into the managed copy too, so step 4 can tell the two files agree.
 * 2. Only then `speleodb_unlink`: the ABANDONING lock release + gate reset for
 *    the open (managed) project. Its link-row delete lands on the cache copy.
 * 3. Load the copy, so the session actually lands on the file the user chose
 *    (the save no longer relocates it there).
 * 4. Remove the cache copy, a second local project from here on, in the one place
 *    the next open from SpeleoDB writes to. The backend removes it only while the
 *    file just opened holds the same survey; one it keeps is asked about before
 *    it is ever replaced, so nothing here needs the user.
 *
 * Returns true once converted; the caller keys only on the boolean.
 */
export async function convertToUnmanagedStalx(): Promise<boolean> {
  const { openDialog } = useUIStore.getState();
  const managedPath = useProjectStore.getState().project?.file_path ?? null;
  let finalPath: string;
  let wroteDetachedCopy: boolean;
  try {
    const selected = await saveDialog({ filters: projectSaveFilters() });
    if (!selected) return false;
    finalPath = ensureExtension(selected, PROJECT_EXTENSION);
    const result = await useProjectStore.getState().saveProject(finalPath, false, { leavingForCopy: true });
    if (!result || !result.success) {
      surfaceSaveFailure(result?.error ?? null, openDialog);
      return false;
    }
    wroteDetachedCopy = Boolean(result.unlinked_copy_path);
  } catch (e) {
    surfaceSaveFailure(getErrorMessage(e, 'Failed to save a local copy'), openDialog);
    return false;
  }

  // The project turned out not to be linked: the save was an ordinary Save As
  // that already relocated the session to finalPath, and there is nothing to
  // detach. Degenerate, but keep the old contract for it.
  if (!wroteDetachedCopy) {
    await useSpeleoStore.getState().refreshLinkStatus();
    return true;
  }

  // Best effort, and quiet: the edits are safe in the copy already.
  if (useProjectStore.getState().isDirty) await useProjectStore.getState().saveProject(undefined, true).catch(() => null);

  // The copy is safe on disk - now drop the SpeleoDB link and re-seed the shell as
  // a plain local project (link_status returns is_remote:false → link cleared). The
  // unlink can still reject (e.g. a poisoned database lock); guard it so it can't
  // escape as an unhandled rejection that leaves the dialog open while the project is
  // silently still SpeleoDB-linked though the user was told it converted (fix 6).
  try {
    await invokeIpc('speleodb_unlink');
  } catch (e) {
    surfaceSaveFailure(
      describeSpeleoError(e, 'The local copy was saved, but detaching from SpeleoDB failed'),
      openDialog,
      { title: i18n.t('dialogs.saveFailure.detachTitle') },
    );
    return false;
  }
  await useSpeleoStore.getState().refreshLinkStatus();
  // Land the session on the file the user chose. A failed load surfaces its own
  // error through loadProject; the conversion itself already happened, so still
  // report success (the copy exists and the project is detached).
  const loaded = await useProjectStore.getState().loadProject(finalPath);
  useUIStore.getState().showToast(
    i18n.t(loaded.success ? 'speleodb.managedFile.converted' : 'speleodb.managedFile.copyWritten', { path: finalPath }),
    TOAST_KEYS.SPELEODB_UNLINKED_COPY, loaded.success ? 'success' : 'warning');
  if (loaded.success && managedPath) await removeDetachedCopy(managedPath);
  return true;
}

/** Step 4 of {@link convertToUnmanagedStalx}. */
async function removeDetachedCopy(path: string): Promise<void> {
  try {
    if (await invokeIpc<boolean>('speleodb_remove_detached_copy', { path })) {
      await useProjectStore.getState().loadRecentProjects();
    }
  } catch (e) {
    console.warn('The cached copy of a converted project was kept:', getErrorMessage(e));
  }
}

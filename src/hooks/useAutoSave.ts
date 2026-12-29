import { useEffect, useRef, useCallback, useState } from 'react';
import { createStore, type StoreApi } from 'zustand';
import { useProjectStore, type ProjectStore } from '../store/projectStore';
import { isDmpImportStarting, isDmpImportUnderWay, useUIStore } from '../store/uiStore';
import type { CommandResult } from '../types/commands';
import { accountChangeUnderWay } from '../utils/accountChangeState';
import { classifySaveError, type SaveErrorKind } from '../utils/saveErrors';
import { unsavedDiscardUnderWay } from '../utils/unsavedDiscard';

export type AutoSaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error';

export interface AutoSaveState {
  status: AutoSaveStatus;
  /** Only the status bar subscribes to the one-second ticks. */
  countdownStore: StoreApi<number>;
  cancelPending: () => void;
}

/**
 * Debounced auto-save hook.
 *
 * Watches `isDirty` in the project store and, when auto-save is enabled and the
 * project has a file path, starts a debounce timer. Repeated changes reset the
 * timer.  Manual saves (isDirty going false externally) cancel the timer and
 * briefly show "Saved".
 */
/** Save failures that pause auto-save until the user resolves them. */
function isPausingFailure(kind: SaveErrorKind | null): boolean {
  return kind === 'externally-modified' || kind === 'read-only-file';
}

export function useAutoSave(): AutoSaveState {
  const [status, setStatus] = useState<AutoSaveStatus>(() => {
    const initial = useProjectStore.getState();
    return initial.isDirty && initial.autosaveFailure !== null ? 'error' : 'idle';
  });
  const [countdownStore] = useState(() => createStore<number>(() => 0));
  const setCountdown = countdownStore.setState;

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const countdownRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const flashRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Track whether we initiated the save so we can distinguish our own
  // isDirty->false from a manual Ctrl+S save.
  const savingRef = useRef(false);
  // Paused after a failure no retry can fix (externally modified / read-only):
  // retrying on every edit is futile and noisy, so stop attempting until the
  // failure clears (save lands, replacement session commits, or banner dismissed).
  const pausedRef = useRef(isPausingFailure(useProjectStore.getState().autosaveFailureKind));

  const clearAllTimers = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    if (countdownRef.current) {
      clearInterval(countdownRef.current);
      countdownRef.current = null;
    }
    if (flashRef.current) {
      clearTimeout(flashRef.current);
      flashRef.current = null;
    }
    setCountdown(0);
  }, [setCountdown]);

  const cancelPending = useCallback(() => {
    clearAllTimers();
    setStatus((prev) => (prev === 'pending' ? 'idle' : prev));
  }, [clearAllTimers]);

  // Flash a transient status then return to idle.
  const flash = useCallback(
    (s: 'saved' | 'error', durationMs: number) => {
      setStatus(s);
      if (flashRef.current) clearTimeout(flashRef.current);
      flashRef.current = setTimeout(() => {
        flashRef.current = null;
        setStatus('idle');
      }, durationMs);
    },
    [],
  );

  useEffect(() => {
    // The actual save. `flush` is the one made as a DMP import starts.
    const fire = async (flush = false) => {
      // Sign-out or a SpeleoDB reopen may discard these edits. Wait
      // until the decision settles and save only what is still dirty.
      if (accountChangeUnderWay() || unsavedDiscardUnderWay()) {
        debounceRef.current = setTimeout(() => void fire(), 1000);
        return;
      }
      debounceRef.current = null;
      if (countdownRef.current) {
        clearInterval(countdownRef.current);
        countdownRef.current = null;
      }
      setCountdown(0);

      const store = useProjectStore.getState();
      // Re-check guards at fire time
      if (
        store.loading.isLoading ||
        isPausingFailure(store.autosaveFailureKind) ||
        saveConflictPromptOpen() ||
        (!flush && isDmpImportUnderWay(useUIStore.getState())) ||
        !store.isDirty ||
        !store.project?.file_path ||
        !store.config?.general?.auto_save
      ) {
        setStatus((prev) => (prev === 'pending' ? 'idle' : prev));
        return;
      }

      const openGen = store.projectOpenGeneration;
      const clientOpId = store.loading.clientOpId;
      savingRef.current = true;
      setStatus('saving');
      let result: CommandResult;
      try {
        result = await store.saveProject(undefined, true);
      } catch {
        const after = useProjectStore.getState();
        if (after.projectOpenGeneration !== openGen) return;
        savingRef.current = false;
        setStatus(after.isDirty && after.autosaveFailure !== null ? 'error' : 'idle');
        return;
      }
      const after = useProjectStore.getState();
      // A project switch, tree replacement, or close landed while this
      // autosave was in flight: its result belongs to the previous session
      // and must not touch this one.
      if (after.projectOpenGeneration !== openGen) {
        return;
      }
      savingRef.current = false;
      // A load/reload/create started while this autosave was in flight, so
      // `saveProject` dropped its reply on `loading.clientOpId`. Restore
      // status from live store state instead of stranding 'saving' or
      // painting 'error' with no recorded banner.
      if (after.loading.clientOpId !== clientOpId) {
        setStatus(after.isDirty && after.autosaveFailure !== null ? 'error' : 'idle');
        return;
      }
      // saveProject sets isDirty=false on success, which triggers the
      // subscriber below to flash "saved". If the project stayed dirty
      // (e.g. an edit landed mid-save or a detached copy was written),
      // leave 'saving' cleanly.
      if (result.success) {
        if (after.isDirty) {
          setStatus('idle');
          // The subscriber starts no countdown during a save, so an edit that
          // landed in one (an import that began as this save ran) needs its own.
          if (after.projectTreeGeneration !== store.projectTreeGeneration) arm(after);
        }
        return;
      }
      // Surface that auto-save did NOT run *persistently* (not a transient
      // flash) so the user knows their changes are not on disk (the
      // autosave banner says why).
      // PAUSE auto-save rather than retry on every edit for a file another
      // program changed, or a read-only one: retrying would fail the same
      // way until the user decides. It resumes via the check at the top of
      // the subscriber once that failure clears - which needs the store to
      // hold it. The save action records it only while the project is
      // still dirty (a save that landed meanwhile made it moot), so pause
      // only on what it recorded: a pause with nothing recorded showed no
      // banner and never resumed, for the rest of the session.
      if (
        isPausingFailure(classifySaveError(result.error)) &&
        isPausingFailure(after.autosaveFailureKind)
      ) {
        pausedRef.current = true;
      }
      if (flashRef.current) {
        clearTimeout(flashRef.current);
        flashRef.current = null;
      }
      // A save that landed WHILE this one was in flight (a manual Ctrl+S,
      // a Save As to a working folder) already put the changes on disk,
      // so this failure is moot - and painting it red anyway leaves the
      // Save menu item red with nothing to save, for as long as the
      // project stays clean.
      setStatus(after.isDirty ? 'error' : 'idle');
    };

    /** Start (or restart) the countdown for a dirty project, if nothing forbids it. */
    const arm = (state: ProjectStore) => {
      const filePath = state.project?.file_path ?? null;
      const autoSave = state.config?.general?.auto_save ?? false;
      const seconds = state.config?.general?.auto_save_interval_seconds ?? 30;

      // Guard: skip if auto-save disabled, no project, or never saved
      if (!autoSave || !filePath) return;

      // If we're already executing a save, don't restart timers
      if (savingRef.current) return;

      // Already paused on a previous pausing failure.
      if (pausedRef.current) return;
      // The save prompt for a changed, moved or deleted file is open: the user
      // is deciding where the changes go, so no countdown runs behind it.
      if (saveConflictPromptOpen()) return;
      // Part of the file is in the project, and each `import_lines` marks every
      // selected line as imported: a save now could leave a file that turns the
      // missing ones away as duplicates. The UI subscription below resumes.
      if (isDmpImportUnderWay(useUIStore.getState())) {
        setStatus((prev) => (prev === 'saved' ? 'idle' : prev));
        return;
      }

      // Cancel existing debounce timer (reset on every change)
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
      if (flashRef.current) {
        clearTimeout(flashRef.current);
        flashRef.current = null;
      }

      setStatus('pending');
      setCountdown(seconds);

      // 1-second countdown interval
      countdownRef.current = setInterval(() => {
        setCountdown((c) => {
          if (c <= 1) return 0;
          return c - 1;
        });
      }, 1000);

      debounceRef.current = setTimeout(() => void fire(), seconds * 1000);
    };

    // Zustand v4 subscribe(listener) - listener receives (state, prevState).
    const unsub = useProjectStore.subscribe((state, prevState) => {
      const isDirty = state.isDirty;
      const wasDirty = prevState.isDirty;
      const hasProject = state.project != null;

      // --- Resume after a pausing failure clears ---
      // Auto-save pauses itself after a failure no retry can fix (see the fire
      // handler above). Resume once that failure is gone: a file another program
      // changed (the `.stalx` v2 guard, resolved in the save prompt) or a
      // read-only file. A save that lands, a committed replacement session, or
      // dismissing the banner clears `autosaveFailureKind`.
      if (pausedRef.current && !isPausingFailure(state.autosaveFailureKind)) {
        pausedRef.current = false;
      }

      // --- Project closed or replaced ---
      // A committed open, reload, new project, close, or in-place tree swap
      // advances `projectOpenGeneration` (failed loads never do), so clear
      // timers, pause state, and any error status from the previous session
      // without flashing "Saved" over discarded edits.
      if (!hasProject || state.projectOpenGeneration !== prevState.projectOpenGeneration) {
        pausedRef.current = false;
        clearAllTimers();
        savingRef.current = false;

        setStatus('idle');
        return;
      }

      // --- isDirty went false (save completed) ---
      if (wasDirty && !isDirty) {
        clearAllTimers();
        savingRef.current = false;

        flash('saved', 2000);
        return;
      }

      // --- isDirty is true (change happened) ---
      if (isDirty) {
        // Suspend autosave while a load, reload, or new-project transition is
        // in flight: drop any armed countdown so no retry fires behind the
        // transition, while keeping an existing `'error'` status intact.
        if (state.loading.isLoading) {
          clearAllTimers();
          setStatus((prev) => (prev === 'pending' ? 'idle' : prev));
          return;
        }

        // Paused after a failure no retry can fix - stop any armed countdown
        // immediately (even when another caller recorded the failure directly)
        // and reflect the error status rather than letting a timer tick down.
        if (isPausingFailure(state.autosaveFailureKind)) {
          pausedRef.current = true;
          clearAllTimers();
          if (!savingRef.current) {
            setStatus(state.autosaveFailure !== null ? 'error' : 'idle');
          }
          return;
        }

        arm(state);
      }
    });

    // A DMP import holds autosave from the wizard's opening to its end.
    let importing = isDmpImportUnderWay(useUIStore.getState());
    const unsubUi = useUIStore.subscribe((ui) => {
      const now = isDmpImportUnderWay(ui);
      if (now === importing) return;
      importing = now;
      if (!now) {
        const state = useProjectStore.getState();
        if (state.isDirty && !state.loading.isLoading) arm(state);
      } else if (debounceRef.current && isDmpImportStarting(ui) && !accountChangeUnderWay() && !unsavedDiscardUnderWay()) {
        // Edits still counting down are not part of the import: save them ahead
        // of it instead of leaving them unsaved until the wizard is done. Only for
        // a new import: one that comes back has lines in the project already.
        clearTimeout(debounceRef.current);
        void fire(true);
      } else if (debounceRef.current) {
        // Only a countdown: the same call would strand a "Saved" flash.
        cancelPending();
      }
    });

    return () => {
      unsub();
      unsubUi();
      clearAllTimers();
    };
  }, [clearAllTimers, cancelPending, flash, setCountdown]);

  return { status, countdownStore, cancelPending };
}

/** Whether the save prompt for a changed, moved or deleted file is open. */
function saveConflictPromptOpen(): boolean {
  return useUIStore.getState().activeDialog === 'save-conflict';
}

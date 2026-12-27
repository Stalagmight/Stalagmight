/**
 * The cell editor that is open right now, for the controls that would step the
 * project's history from under it.
 *
 * A press on the toolbar's Undo blurs the editor, which closes it, and the
 * click that follows then undid the edit BEFORE the one on screen (#918). So
 * the history buttons ask here first: an open editor is what Undo resolves, and
 * the project's history is left for the next press. Ctrl+Z goes to the focused
 * editor itself; only holding the keys down could carry it on into the history,
 * from the grid or from an open Undo list, so both ask `isHeldUndoRepeat`.
 *
 * At most one editor is open at a time: it holds the keyboard focus, and losing
 * the focus closes it.
 */
import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setEditor(cancel: (() => void) | null): void {
  cancelOpen = cancel;
  for (const listener of listeners) listener();
}

/** The first edit of a project can be cancelled even with no undo history. */
export function useOpenCellEdit(): boolean {
  return useSyncExternalStore(subscribe, hasOpenCellEdit);
}

let cancelOpen: (() => void) | null = null;
let undoHeld = false;

/** A Ctrl+Z just closed an editor: its key repeats are not another Undo. */
export function holdUndoRepeats(): void {
  undoHeld = true;
}

/** True for those repeats, while the keys stay down; any new key press ends it. */
export function isHeldUndoRepeat(event: { repeat: boolean }): boolean {
  if (!event.repeat) undoHeld = false;
  return undoHeld;
}

/** Register the open editor's cancel; returns the unregister. */
export function trackOpenCellEdit(cancel: () => void): () => void {
  setEditor(cancel);
  return () => {
    if (cancelOpen === cancel) setEditor(null);
  };
}

export function hasOpenCellEdit(): boolean {
  return cancelOpen !== null;
}

/** Close the open editor without writing its draft. False when none is open. */
export function cancelOpenCellEdit(): boolean {
  const cancel = cancelOpen;
  if (!cancel) return false;
  setEditor(null);
  cancel();
  return true;
}

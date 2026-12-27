/**
 * Held pastes (#917): what the survey tables were given to paste and could not
 * write as it is, until it is fixed or cancelled. Kept here, not in the grids,
 * so leaving a table (another mode, another line, a closed dock) keeps the
 * paste; coming back shows it as it was.
 *
 * One per table: `data` (the Data workspace), `shots:<line>` and
 * `stations:<line>` (Survey's data table). A paste belongs to the project it
 * was made in (`projectOpenGeneration`); one of another project counts for
 * nothing and is dropped on the next change.
 *
 * Closing, switching and quitting ask first while one is open, with the unsent
 * SpeleoDB input (`utils/workspaceDrafts`).
 */
import { create } from 'zustand';
import i18n from '../i18n';
import { registerWorkspaceDraft } from '../utils/workspaceDrafts';
import { redoPastePreview, undoPastePreview, type PastePreview } from '../components/common/SpreadsheetGrid/pastePreview';
import { useProjectStore } from './projectStore';

/** The Data workspace's paste. */
export const DATA_PASTE_ID = 'data';

interface HeldPaste {
  project: number;
  value: PastePreview;
}

interface PastePreviewState {
  held: Readonly<Record<string, HeldPaste>>;
  /** The table on screen that can hold one, or null. */
  shown: string | null;
}

export const usePastePreviewStore = create<PastePreviewState>(() => ({ held: {}, shown: null }));

const openProject = (): number | null => {
  const s = useProjectStore.getState();
  return s.project ? s.projectOpenGeneration : null;
};

/** The paste a table holds in the open project. */
export const heldPaste = (s: PastePreviewState, id: string, project: number | null): PastePreview | null => {
  const entry = s.held[id];
  return entry && entry.project === project ? entry.value : null;
};

/** `project`: the project the paste belongs to. A write that settles after
 *  another one was opened changes nothing. */
export function setHeldPaste(id: string, value: PastePreview | null, project = openProject()): void {
  if (project !== openProject()) return;
  usePastePreviewStore.setState((s) => {
    const held = Object.fromEntries(Object.entries(s.held).filter(([k, e]) => k !== id && e.project === project));
    if (value && project !== null) held[id] = { project, value };
    return { held };
  });
}

/** Whether a table holds a paste right now, outside React. */
export const hasHeldPaste = (id: string): boolean => heldPaste(usePastePreviewStore.getState(), id, openProject()) !== null;

/** A table off screen holds a paste that waits for the user. */
export const isPasteWaiting = (id: string): boolean => {
  const s = usePastePreviewStore.getState();
  const value = s.shown === id ? null : heldPaste(s, id, openProject());
  return value !== null && !value.writing;
};

const anyHeldPaste = (): boolean => {
  const project = openProject();
  return project !== null && Object.values(usePastePreviewStore.getState().held).some((e) => e.project === project);
};

/** Drop every held paste: its rows are about to be other rows. Returns whether
 *  there was one, so the caller can say so. */
export function dropHeldPastes(): boolean {
  const had = anyHeldPaste();
  usePastePreviewStore.setState({ held: {} });
  return had;
}

/** What Undo and Redo can do to the paste held on screen, or null for none:
 *  the buttons then follow the project's own history. */
export function useHeldPasteSteps(): { undo: boolean; redo: boolean } | null {
  const project = useProjectStore((s) => (s.project ? s.projectOpenGeneration : null));
  const value = usePastePreviewStore((s) => (s.shown === null ? null : heldPaste(s, s.shown, project)));
  return value && { undo: !value.writing, redo: !value.writing && value.future.length > 0 };
}

/**
 * Undo or Redo while the table on screen holds a paste steps through that paste
 * (and Undo, with no correction left, drops it) instead of changing the project
 * behind it; while the paste is being written, nothing happens. False = nothing
 * held on screen: the project's own undo runs.
 */
export function stepHeldPaste(dir: 'undo' | 'redo'): boolean {
  const { shown } = usePastePreviewStore.getState();
  const value = shown === null ? null : heldPaste(usePastePreviewStore.getState(), shown, openProject());
  if (shown === null || !value) return false;
  if (!value.writing) setHeldPaste(shown, dir === 'undo' ? undoPastePreview(value) : redoPastePreview(value));
  return true;
}

registerWorkspaceDraft({
  label: () => '',
  sentence: () => i18n.t('grid.held.exitSentence'),
  // Bound to no SpeleoDB account: signing in or out leaves the project, and the
  // paste, open.
  dirty: (account) => account === undefined && anyHeldPaste(),
  discard: () => { dropHeldPastes(); },
});

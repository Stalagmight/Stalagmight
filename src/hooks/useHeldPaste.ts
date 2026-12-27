/**
 * A survey table's place for a held paste (`store/pastePreviewStore`), as the
 * grid's `pastePreview` config takes it. `id` names the table; when the table
 * leaves the screen with a paste still open, `waiting` says so once, since
 * nothing else on screen would.
 */
import { useCallback, useEffect, useMemo } from 'react';
import type { PastePreview } from '../components/common/SpreadsheetGrid';
import { heldPaste, isPasteWaiting, setHeldPaste, usePastePreviewStore } from '../store/pastePreviewStore';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { TOAST_KEYS } from '../utils/toastKeys';
import { notifyIfEditingBlocked, useEditingBlockedNotice } from './useEditingBlocked';

export function useHeldPaste(id: string, waiting: () => string) {
  const project = useProjectStore((s) => (s.project ? s.projectOpenGeneration : null));
  const value = usePastePreviewStore((s) => heldPaste(s, id, project));
  const blocked = useEditingBlockedNotice();

  // Keeps the `waiting` that came with `id`: by the time it speaks, the current
  // one names the table that replaced this one.
  const say = useCallback(() => {
    if (isPasteWaiting(id)) useUIStore.getState().showToast(waiting(), TOAST_KEYS.PASTE_WAITING, 'info');
  }, [id]);
  const onChange = useCallback(
    (next: PastePreview | null) => {
      setHeldPaste(id, next, project);
      say(); // a write that was refused after the table left the screen
    },
    [id, project, say],
  );
  useEffect(() => {
    usePastePreviewStore.setState({ shown: id });
    return () => {
      if (usePastePreviewStore.getState().shown === id) usePastePreviewStore.setState({ shown: null });
      // After the table that replaces this one has mounted (or this one again).
      queueMicrotask(say);
    };
  }, [id, say]);

  return useMemo(() => ({ value, onChange, blocked, onBlocked: notifyIfEditingBlocked }), [value, onChange, blocked]);
}

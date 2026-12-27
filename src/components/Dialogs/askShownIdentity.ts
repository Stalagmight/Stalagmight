import { useUIStore } from '../../store/uiStore';

const DIALOG_ID = 'shown-identity-edit';

/**
 * Ask "whose station is this?" (`ShownIdentityEditDialog`) about edits that wait
 * for the answer. True = go on. The dialog closes just before it calls
 * `onProceed`; Escape, dismissal or another dialog cancel instead.
 */
export function askShownIdentity(data: Record<string, unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const unsubscribe = useUIStore.subscribe((state) => {
      if (state.activeDialog === DIALOG_ID) return;
      unsubscribe();
      queueMicrotask(() => resolve(false));
    });
    useUIStore.getState().openDialog(DIALOG_ID, { ...data, onProceed: () => resolve(true) });
  });
}

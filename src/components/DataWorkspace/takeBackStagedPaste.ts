import { useUIStore } from '../../store/uiStore';
import { useDataWorkspaceStore } from './store';

/**
 * Undo in Data while a paste is staged takes the paste back: it is the last
 * thing the user did, and the edit before it must not go in its place. False
 * when there is none here (or it is being written), so the caller undoes as
 * usual.
 */
export function takeBackStagedPaste(): boolean {
  if (useUIStore.getState().appMode !== 'data') return false;
  const { stagedPaste, setStagedPaste } = useDataWorkspaceStore.getState();
  if (!stagedPaste || stagedPaste.applying) return false;
  setStagedPaste(null);
  return true;
}

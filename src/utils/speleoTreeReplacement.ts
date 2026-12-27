import i18n from '../i18n';
import { useGasPlanStore } from '../store/gasPlanStore';
import { nextProjectOpenGeneration, useProjectStore } from '../store/projectStore';
import {
  speleoProjectSessionStillCurrent,
  type SpeleoProjectSessionIdentity,
  useSpeleoStore,
} from '../store/speleoStore';
import { useUIStore } from '../store/uiStore';
import { runTreeReplacement } from './projectTransition';
import { HISTORY_BANNER_CLEARED } from '../store/projectHistoryBannerActions';
import { TOAST_KEYS } from './toastKeys';
import { dropHeldPastes } from '../store/pastePreviewStore';
import { FILE_STATUS_CLEARED } from '../store/projectFileStatusActions';
import { AUTOSAVE_FAILURE_CLEARED } from '../store/projectSaveActions';

/**
 * Reconcile every frontend store after the backend replaces the open survey tree in place.
 * Returns false when the request belongs to a project or login session that is no longer current.
 *
 * [#473] `treeReplaced` says whether the bytes on disk actually changed. Only then is the
 * discarded-history flag re-read, because that re-read also clears the user's dismissal:
 * doing it on a caller that swapped nothing would resurrect a banner they had dismissed
 * for a project whose history is exactly as it was.
 *
 * **Every current caller passes `true`** - the last one that did not,
 * `discardChanges`, was wrong to: its backend fast-forwards to the server tip BEFORE
 * deciding whether to release the lock, so even its `null` result means the tree moved.
 * Determine this from the BACKEND verb, never from what the frontend result looks like.
 *
 * The parameter stays REQUIRED, with no default, precisely because it is currently
 * constant. A `= false` default would read like the safe choice and be the opposite:
 * unreachable today, so its only possible effect is to let a FUTURE caller omit it and
 * silently skip the re-read - the silent history loss this issue exists to prevent,
 * reintroduced with no type error to catch it.
 */
export async function applySpeleoTreeReplacement(
  issuedFor: SpeleoProjectSessionIdentity | undefined,
  treeReplaced: boolean,
): Promise<boolean> {
  return runTreeReplacement(async () => {
    if (issuedFor && !speleoProjectSessionStillCurrent(issuedFor)) return false;

    const ui = useUIStore.getState();
    // The reset below ends a placement: say so, or the line just vanishes.
    if (ui.placementMode !== null) {
      ui.showToast(i18n.t('speleodb.divergence.workDropped'), TOAST_KEYS.SPELEODB_WORK_DROPPED, 'warning');
    }
    ui.clearSelection();
    ui.resetToolTransientsForProjectSwitch();
    ui.setDistanceGradientOrigin(null);
    useGasPlanStore.getState().reset();
    ui.setView('single');

    await useProjectStore.getState().refreshProjectState();
    if (issuedFor && !speleoProjectSessionStillCurrent(issuedFor)) return false;

    // Re-ask whether the SWAPPED tree could read its history.
    //
    // This seam is the reason the check belongs here rather than in the App effect that
    // normally drives it. That effect keys on `file_path` + `isLoading`, and an in-place
    // revision swap changes NEITHER: the backend closes and reopens DIFFERENT bytes at
    // the SAME path (`speleodb_revisions.rs`), and the frontend deliberately does not
    // call `loadProject` (it would short-circuit on the already-open project, and
    // its `cancel_loading` would move the backend's session on and end the edit
    // session the reload kept), so the effect never re-fires. Without this a restored revision with an unreadable history
    // showed no banner at all, and restoring a clean revision left the previous tree's
    // banner standing over a healthy project.
    //
    // All per-session state resets in ONE synchronous write, before the async re-read,
    // advancing `projectOpenGeneration` on a real replacement so autosave drops any
    // pre-swap timers/saves and returns to idle without flashing "Saved" over
    // discarded edits.
    if (treeReplaced) {
      // A revision from SpeleoDB replaced the copy: the open's offline-open toast
      // no longer describes what is on screen.
      ui.dismissToastsByKey(TOAST_KEYS.SPELEODB_OFFLINE_OPEN);
      // A held paste names shots by session ids, and the new copy deals its own.
      if (dropHeldPastes()) ui.showToast(i18n.t('grid.held.projectReplaced'), TOAST_KEYS.PASTE_WAITING, 'warning');
      useProjectStore.setState({
        projectOpenGeneration: nextProjectOpenGeneration(),
        isDirty: false,
        ...AUTOSAVE_FAILURE_CLEARED,
        ...HISTORY_BANNER_CLEARED,
        ...FILE_STATUS_CLEARED,
      });
      void useProjectStore.getState().checkHistoryDiscarded();
      // The new bytes may be a version 2 file a newer Stalagmight wrote, or an
      // old-format revision the backend converted: ask about them as a load does.
      void useProjectStore.getState().checkFileStatus();
    } else {
      useProjectStore.setState({ isDirty: false, ...AUTOSAVE_FAILURE_CLEARED });
    }
    await useSpeleoStore.getState().refreshLinkStatus();
    if (issuedFor && !speleoProjectSessionStillCurrent(issuedFor)) return false;
    return true;
  });
}

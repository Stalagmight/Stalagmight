import {
  forgetLastKnownLockIfMayBeHeld,
  showLockRefusedNotice,
  showSpeleoReadOnlyNotice,
  startEditingFailureNotice,
} from '../utils/autoAcquireSpeleoLock';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore } from '../store/uiStore';
import { useProjectStore } from '../store/projectStore';
import {
  useSpeleoStore,
  asPushKind,
  asDoneKind,
  isUnwoundNotEdited,
  markOwnReleaseEnded,
  speleoProjectSessionIssuedFor,
  speleoProjectSessionStillCurrent,
} from '../store/speleoStore';
import { invokeIpc } from '../utils/ipc';
import { openExitPrompt, type PendingExit } from '../utils/quit';
import { describeSpeleoError, speleoErrorAction, humanizeSpeleoError } from '../utils/speleoError';
import { projectChangedSinceAsked, readDiscardConsent } from '../utils/speleoDiscardConsent';
import { askReleaseFailure } from '../utils/speleoReleaseFailure';
import { reportedHolder } from '../utils/speleoLockHolder';
import { replacedRevisionsOf } from '../utils/speleoReplacedRevisions';
import { applySpeleoTreeReplacement } from '../utils/speleoTreeReplacement';
import { editingStoppedMessage, ownSpeleoRelease } from '../utils/speleoLockLost';
import { confirmSpeleoReloadDiscard } from '../utils/speleoReloadConfirm';
import { TOAST_KEYS } from '../utils/toastKeys';
import type {
  DiscardResult,
  DoneResult,
  EditingStopped,
  PushResult,
  SpeleoReleaseContext,
  StartEditingResult,
  TakeRemoteResult,
  UpdateResult,
} from '../types/ipc.generated';

/**
 * How a Discard ended. A thrown error, `diverged` (the divergence dialog is up) and
 * `stale` (the user moved on) aside, the changes are gone in every one of them, and
 * the outcome says what became of the write lock. The two that left it other than
 * asked have already said so: `discarded_without_lock` in the read-only notice,
 * `hand_back_failed` in "Couldn't hand back the lock".
 */
export type DiscardOutcome =
  | 'editing' | 'released' | 'not_held' | 'discarded_without_lock' | 'hand_back_failed'
  | 'diverged' | 'stale';

/** How Take the SpeleoDB version ended; `changed` is the refusal to ask again over. */
export type TakeRemoteOutcome = 'taken' | 'changed' | 'failed';

/**
 * The changes are discarded, but the lock could not be handed back: ask, with the
 * same prompt a close raises. Not awaited by the discard, which is over.
 */
async function askAboutLockAfterDiscard(
  issuedFor: ReturnType<typeof speleoProjectSessionIssuedFor>,
  detail: string,
): Promise<void> {
  const { projectId } = issuedFor;
  if (!projectId) return;
  await askReleaseFailure('discard', detail, async () => {
    // Another project or account by now: the lock is its close's to settle.
    if (!speleoProjectSessionStillCurrent(issuedFor)) return { ok: true };
    try {
      await useSpeleoStore.getState().releaseLock(projectId);
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: describeSpeleoError(error) };
    }
  });
}

/**
 * The single-writer hand-off verbs (#204), with backend-result routing. Keeps
 * the SpeleoEditBar / SpeleoDoneDialog presentational: each verb invokes the IPC,
 * feeds the result to the shared `speleoStore` (which owns the edit-state
 * transitions + #198 divergence / #200 banner seams), reloads the project on a
 * fast-forward (the backend swapped the tree in place), and surfaces outcomes as
 * toasts. A `ReLogin` error drops the session so the bar collapses to read-only.
 */
export interface SpeleoActions {
  busy: boolean;
  /** Acquire the write lock + reconcile. Resolves `true` only when we actually
      hold the lock afterwards AND the view is showing it (`editing`, or
      `fast_forwarded` whose reload landed and whose re-read status says
      editing); `false` on a contended lock, a reported divergence, a reload that
      was superseded or left the project read-only, or a thrown call - all of
      which already surface their own toast / notice / routing. Callers that
      hand the shell over on success (the held-lock prompt) MUST check it:
      treating a refusal as success there dismisses the prompt and discards the
      remaining locks. */
  startEditing: () => Promise<boolean>;
  /** Discard the local copy and route the optional Start Editing result returned
      when the caller asks to keep editing. The discard error is left to the caller. */
  discardChanges: (
    keepLock: boolean,
    expected: SpeleoReleaseContext | null,
  ) => Promise<DiscardOutcome>;
  update: () => Promise<void>;
  /** Push edits without releasing the lock (T2d); uploading UI requires a message.
      Returns the backend outcome (or `null` if the call threw) so callers can keep
      a dialog open on a `divergence_needed` / `push_unconfirmed` result. */
  push: (
    message?: string | null,
    opts?: { acceptOlderVersion?: boolean; isCurrent?: () => boolean },
  ) => Promise<PushResult | null>;
  /** The backend outcome, or `null` if the call threw. Callers key off `.kind`
      (e.g. the close flow only leaves once the lock is actually `released`).
      [#303] Also `null` - having raised its own confirmation instead - when the copy is
      dirty only because a chain step walked it back to an older version, since pushing
      that publishes a revert rather than saving work. `acceptOlderVersion` is that
      confirmation reporting the user chose it knowingly.
      [#303] `pendingExit` is for the callers whose CONTINUATION is the thing at risk when
      that happens: an exit prompt reads the `null` as "did not release" and stays put,
      but it has already been evicted from uiStore's single dialog slot, so the quit or
      close the user asked for is simply gone. Handing the intent over lets the
      confirmation finish it. */
  done: (
    message?: string | null,
    opts?: { acceptOlderVersion?: boolean; pendingExit?: PendingExit; isCurrent?: () => boolean },
  ) => Promise<DoneResult | null>;
  /** #198 "Take remote": DISCARD local unpushed edits and reset to the server
      tip, keeping the lock (an edit session goes on editing the server version).
      The caller must gate this behind a destroy-confirmation, and `expected` is
      what that confirmation was about (`useDiscardConsent`): `changed` means the
      project is not that any more, nothing was taken, and the caller asks again. */
  takeRemote: (expected: SpeleoReleaseContext | null) => Promise<TakeRemoteOutcome>;
}

export function useSpeleoActions(): SpeleoActions {
  const { t } = useTranslation();
  // Shared busy so every SpeleoDB entry point gates on the same in-flight lock and
  // can't double-issue a verb (fix 12).
  const busy = useSpeleoStore((s) => s.busy);
  // Claim/release rather than a bare `setBusy(false)`: a close or a rolled-back
  // remote open resets the shared flag out of band, and an unowned release in a
  // verb's `finally` would clear it for whatever started after (#270).
  const beginBusy = useSpeleoStore((s) => s.beginBusy);
  const endBusy = useSpeleoStore((s) => s.endBusy);
  const showToast = useUIStore((s) => s.showToast);
  const openDialog = useUIStore((s) => s.openDialog);
  const applyStartEditing = useSpeleoStore((s) => s.applyStartEditing);
  const applyUpdate = useSpeleoStore((s) => s.applyUpdate);
  const applyDone = useSpeleoStore((s) => s.applyDone);
  const applyPush = useSpeleoStore((s) => s.applyPush);
  const clearSession = useSpeleoStore((s) => s.clearSession);
  const refreshLinkStatus = useSpeleoStore((s) => s.refreshLinkStatus);
  const raiseNoAnchorBanner = useSpeleoStore((s) => s.raiseNoAnchorBanner);
  const raisePushFailedBanner = useSpeleoStore((s) => s.raisePushFailedBanner);
  const clearPushFailedBanner = useSpeleoStore((s) => s.clearPushFailedBanner);

  // #200 (D2): a push/unlock of a survey with NO georeferenced zero datum means the
  // server generates no new web-viewer GeoJSON. Surface the non-blocking notice; the
  // push itself already succeeded and is never blocked. Checked from the local
  // project (the same zero-datum set export_tml roots the .tml anchor on).
  const noteNoAnchorIfNeeded = useCallback(() => {
    if ((useProjectStore.getState().project?.zero_datums.length ?? 0) === 0) {
      raiseNoAnchorBanner();
    }
  }, [raiseNoAnchorBanner]);

  // A confirmed push/unlock already flushed the survey to disk (the backend's
  // speleodb_upload runs save_project before the upload), but the projectStore's
  // `isDirty` flag is a separate concept that stays set until the FE saves. Left
  // alone it clears only on the 30s autosave debounce, so exiting in that window
  // fires a false "Unsaved Changes" prompt for edits that are already on disk (and
  // pushed to SpeleoDB). Re-flush from the FE now to clear `isDirty` immediately;
  // saveProject writes the current in-memory state, so a late edit is captured too.
  // Best-effort and quiet (autosave semantics): a failed flush leaves `isDirty` set,
  // which is the safe direction since the push already persisted the same edits.
  const flushToDiskAfterPush = useCallback(async () => {
    try {
      await useProjectStore.getState().saveProject(undefined, true);
    } catch {
      /* best-effort; isDirty stays set, which safely re-prompts on exit */
    }
  }, []);

  /** Humanize the failure and apply its session side effect (a dead token
      collapses the shell to read-only) WITHOUT toasting - for push/done, whose
      failures get a durable surface instead (the push_failed banner, and the
      inline notice inside the Speleo dialogs). One event, one surface
      (docs/notifications.md); the toast-and-banner pair predates the banner. */
  const humanizeError = useCallback(
    (e: unknown, prefixKey: string): string => {
      if (speleoErrorAction(e) === 'ReLogin') clearSession();
      return humanizeSpeleoError(e, t(prefixKey));
    },
    [clearSession, t],
  );

  /** Toast the failure - for the transient verbs (start/update/force/take-remote)
      that have no durable surface of their own. */
  const handleError = useCallback(
    (e: unknown, prefixKey: string): string => {
      const message = humanizeError(e, prefixKey);
      showToast(message, TOAST_KEYS.SPELEODB_ACTION_ERROR, 'error');
      return message;
    },
    [humanizeError, showToast],
  );

  /** A verb that checks the lock failed. The check may be what failed it: SpeleoDB
      says the lock is gone, and the backend has ended the edit session with it
      (#840 S2). Re-read the status, so the shell offers Resume editing and says why
      instead of still showing "Editing" beside the error. */
  const recheckEditingAfterFailure = useCallback((): void => {
    if (useSpeleoStore.getState().link?.editState === 'editing') void refreshLinkStatus();
  }, [refreshLinkStatus]);

  /** The backend ended the edit session before an in-place reload because
      SpeleoDB no longer records this account's lock (`editing_stopped`, farm
      finding P2-take-remote-editable). The session is read-only from here, so the
      tree replacement's status re-read has no edit session to call lost (whose
      generic words would say the discarded changes are kept). */
  const stopEditingBeforeReload = useCallback((stopped: EditingStopped | undefined): void => {
    if (!stopped) return;
    useSpeleoStore.setState((state) => (state.link?.editState === 'editing'
      ? { link: {
        ...state.link,
        editState: 'read-only',
        ...reportedHolder(stopped.kind === 'held_by' ? stopped.email : null, state.session?.userEmail),
      } }
      : {}));
  }, []);

  /** After an in-place reload that should have kept or started an edit session
      (a Start Editing that downloaded a newer revision first, Take the SpeleoDB
      version while editing): whether the re-read status says editing. When it
      does not, the read-only notice says so, so the action never ends in silence
      on a read-only project (sdbdemo2 issues 1 and 2). */
  const editingAfterReload = useCallback(
    (issuedFor: ReturnType<typeof speleoProjectSessionIssuedFor>): boolean => {
      if (useSpeleoStore.getState().link?.editState === 'editing') return true;
      if (speleoProjectSessionStillCurrent(issuedFor)) {
        showSpeleoReadOnlyNotice(t('speleodb.readOnlyNotice.reloadedNotEditing'), 'stillReadOnly');
      }
      return false;
    },
    [t],
  );

  const routeStartEditingResult = useCallback(
    async (
      result: StartEditingResult,
      showEditingToast: boolean,
      issuedFor: ReturnType<typeof speleoProjectSessionIssuedFor>,
    ): Promise<{ editing: boolean; treeReplaced: boolean; landed: boolean }> => {
      if (!speleoProjectSessionStillCurrent(issuedFor)) {
        return { editing: false, treeReplaced: false, landed: false };
      }
      applyStartEditing(result);
      switch (result.kind) {
        case 'editing':
          if (showEditingToast) {
            showToast(t('speleodb.editBar.toasts.editing'), TOAST_KEYS.SPELEODB_EDITING, 'success');
          }
          return { editing: true, treeReplaced: false, landed: true };
        case 'fast_forwarded':
          // The backend already reopened the newer revision in place and bound
          // the edit session to it; the caller reconciles the view through
          // `applySpeleoTreeReplacement`, as the automatic Start Editing after an
          // open does. Never `loadProject` here: it is a project switch, whose
          // `cancel_loading` moves the backend's session on and so ends the edit
          // session the reload just started (sdbdemo2 issues 1 and 2: one click
          // downloaded and took the lock, and the project stayed read-only).
          return { editing: true, treeReplaced: true, landed: true };
        case 'locked_by':
          showLockRefusedNotice(result.email, 'stillReadOnly');
          // Nobody else is named: our own account, or no name at all. Ask who holds
          // the lock now, as the automatic Start Editing does, so the tab does not
          // go on showing a guess.
          if (!useSpeleoStore.getState().link?.lockedByOther || !result.email) void refreshLinkStatus();
          return { editing: false, treeReplaced: false, landed: true };
        case 'divergence_needed':
          return { editing: false, treeReplaced: false, landed: true };
        default: {
          const _exhaustive: never = result;
          void _exhaustive;
          console.warn('[speleodb] unhandled start-editing result:', result);
          return { editing: false, treeReplaced: false, landed: false };
        }
      }
    },
    [applyStartEditing, refreshLinkStatus, showToast, t],
  );

  const startEditing = useCallback(async (): Promise<boolean> => {
    const issuedFor = speleoProjectSessionIssuedFor(
      useSpeleoStore.getState().remoteProjectId,
    );
    const busyToken = beginBusy();
    try {
      const result = await invokeIpc<StartEditingResult>('speleodb_start_editing');
      const routed = await routeStartEditingResult(result, true, issuedFor);
      if (!routed.landed) return false;
      if (routed.treeReplaced) {
        if (!(await applySpeleoTreeReplacement(issuedFor, true))) return false;
        // The status re-read after the reload is the backend's own answer. A
        // reload that left the project read-only must say so, never end in
        // silence (sdbdemo2 issue 2).
        if (!editingAfterReload(issuedFor)) return false;
        showToast(t('speleodb.editBar.toasts.editing'), TOAST_KEYS.SPELEODB_EDITING, 'success');
      }
      return routed.editing;
    } catch (e) {
      if (speleoProjectSessionStillCurrent(issuedFor)) {
        forgetLastKnownLockIfMayBeHeld(e);
        showSpeleoReadOnlyNotice(
          startEditingFailureNotice(humanizeError(e, 'speleodb.readOnlyNotice.failed'), e),
          'stillReadOnly',
        );
      }
      return false;
    } finally {
      endBusy(busyToken);
    }
  }, [routeStartEditingResult, humanizeError, beginBusy, endBusy, editingAfterReload, showToast, t]);

  const discardChanges = useCallback(
    async (keepLock: boolean, expected: SpeleoReleaseContext | null): Promise<DiscardOutcome> => {
      const issuedFor = speleoProjectSessionIssuedFor(
        useSpeleoStore.getState().remoteProjectId,
      );
      const busyToken = beginBusy();
      try {
        const result = await ownSpeleoRelease(issuedFor.projectId, () => invokeIpc<DiscardResult>('speleodb_discard_changes', {
          keepLock,
          acknowledged: true,
          expected,
        }));
        if (!speleoProjectSessionStillCurrent(issuedFor)) return 'stale';
        if (result.kind === 'divergence_needed') {
          // Nothing was discarded: SpeleoDB's history has no single latest version.
          applyUpdate(result);
          showToast(t('speleodb.discardConsent.noSingleVersion'), TOAST_KEYS.SPELEODB_ACTION_ERROR, 'warning');
          return 'diverged';
        }
        // [#473] The local copy WAS replaced, whatever `lock` says about the lock, so
        // the view is always reconciled from here on.
        const { lock } = result;
        // The edit session is over by this session's hand, so the status the tree
        // replacement re-reads below is not "Editing stopped" (pre-PR review of the
        // X3 round, must-fix 1).
        if (!keepLock) markOwnReleaseEnded();
        const routed = lock.kind === 'start_editing'
          ? await routeStartEditingResult(lock.result, false, issuedFor)
          : null;
        if (routed && !routed.landed) return 'stale';
        if (!(await applySpeleoTreeReplacement(issuedFor, true))) return 'stale';
        switch (lock.kind) {
          case 'editing':
            return editingAfterReload(issuedFor) ? 'editing' : 'discarded_without_lock';
          case 'start_editing':
            return routed?.editing ? 'editing' : 'discarded_without_lock';
          case 'start_editing_failed':
            forgetLastKnownLockIfMayBeHeld(lock.error);
            showSpeleoReadOnlyNotice(
              startEditingFailureNotice(
                humanizeError(lock.error, 'speleodb.discardChanges.startEditingFailed'), lock.error),
              'stillReadOnly',
            );
            return 'discarded_without_lock';
          case 'released':
            return 'released';
          case 'not_held':
            return 'not_held';
          case 'hand_back_failed':
            void askAboutLockAfterDiscard(issuedFor, describeSpeleoError(lock.error));
            return 'hand_back_failed';
        }
      } catch (e) {
        // A failure for an account that is gone (or a project left since) is not
        // news for the one on screen, as for every other verb here.
        if (!speleoProjectSessionStillCurrent(issuedFor)) return 'stale';
        throw e;
      } finally {
        endBusy(busyToken);
      }
    },
    [applyUpdate, routeStartEditingResult, editingAfterReload, humanizeError, showToast, t, beginBusy, endBusy],
  );

  const update = useCallback(async () => {
    const issuedFor = speleoProjectSessionIssuedFor(
      useSpeleoStore.getState().remoteProjectId,
    );
    const path = useProjectStore.getState().project?.file_path;
    // The project and login this reload is for. Edits are the backend's to judge,
    // against what was on screen when the question was asked (`expected`).
    const current = () => speleoProjectSessionStillCurrent(issuedFor) &&
      useProjectStore.getState().project?.file_path === path;
    if (!path) return;
    const busyToken = beginBusy();
    /** One request, asked about first when there is work to lose; `null` = stop. */
    let discarding = false;
    const reload = async (askedBefore: boolean): Promise<UpdateResult | null> => {
      const expected = await readDiscardConsent();
      if (!current()) return null;
      const pending = useProjectStore.getState().isDirty || useSpeleoStore.getState().link?.hasUnpushedEdits;
      const discardChanges = pending ? await confirmSpeleoReloadDiscard(askedBefore) : false;
      if (!current() || (pending && !discardChanges)) return null;
      discarding = discardChanges;
      try {
        return await invokeIpc<UpdateResult>('speleodb_update', { discardChanges, expected });
      } catch (e) {
        // Edited since it was asked, so nothing was reloaded: ask about the project
        // as it is now. A clean project that changed has nothing to ask yet.
        if (projectChangedSinceAsked(e) && discardChanges && expected && current()) return reload(true);
        throw e;
      }
    };
    try {
      const result = await reload(false);
      if (!result || !current()) return;
      applyUpdate(result);
      switch (result.kind) {
        case 'up_to_date':
          // Revision equality says nothing about changed locks or permissions.
          // Manual refresh must refresh those too now that there is no timer.
          await refreshLinkStatus();
          if (!speleoProjectSessionStillCurrent(issuedFor)) return;
          showToast(t('speleodb.editBar.toasts.upToDate'), TOAST_KEYS.SPELEODB_UP_TO_DATE, 'info');
          break;
        case 'fast_forwarded':
          // The backend reopened the new tip in place, keeping whatever edit
          // session there was - unless SpeleoDB no longer records this account's
          // lock, which it says (`editing_stopped`). Reconcile the view through the
          // shared seam (it stops when the project or login moved on), never
          // `loadProject`: its `cancel_loading` would end that edit session (see
          // startEditing).
          stopEditingBeforeReload(result.editing_stopped);
          if (!(await applySpeleoTreeReplacement(issuedFor, true))) break;
          if (result.editing_stopped) {
            showSpeleoReadOnlyNotice(editingStoppedMessage(result.editing_stopped), 'lockLost');
          }
          break;
        case 'divergence_needed':
          // A confirmed discard only comes back here when there is no single version
          // to replace the work with: say that it is all still there.
          if (discarding) {
            showToast(t('speleodb.discardConsent.noSingleVersion'), TOAST_KEYS.SPELEODB_ACTION_ERROR, 'warning');
          }
          break;
      }
    } catch (e) {
      if (current()) {
        handleError(e, 'speleodb.editBar.toasts.updateFailed');
        recheckEditingAfterFailure();
      }
    } finally {
      endBusy(busyToken);
    }
  }, [applyUpdate, refreshLinkStatus, showToast, t, handleError, beginBusy, endBusy, stopEditingBeforeReload,
    recheckEditingAfterFailure]);

  const push = useCallback(
    async (
      message?: string | null,
      opts?: { acceptOlderVersion?: boolean; isCurrent?: () => boolean },
    ): Promise<PushResult | null> => {
      if (!opts?.acceptOlderVersion && isUnwoundNotEdited(useSpeleoStore.getState().link)) {
        openDialog('speleodb-unwound-push', { message: message ?? null, mode: 'push' });
        return null;
      }
      const issuedFor = speleoProjectSessionIssuedFor(useSpeleoStore.getState().remoteProjectId);
      const path = useProjectStore.getState().project?.file_path;
      const operation = useProjectStore.getState().loading.clientOpId;
      const current = () => speleoProjectSessionStillCurrent(issuedFor) &&
        useProjectStore.getState().project?.file_path === path &&
        useProjectStore.getState().loading.clientOpId === operation && (opts?.isCurrent?.() ?? true);
      const treeGeneration = useProjectStore.getState().projectTreeGeneration;
      const busyToken = beginBusy();
      // A fresh attempt supersedes the previous failure banner (#260); a landed
      // push clears the whole slot via applyPush, and any outcome that leaves the
      // work on this computer re-raises it - a throw below, or the `not_editing`
      // arm, which neither lands nor throws.
      clearPushFailedBanner();
      try {
        let result = await invokeIpc<PushResult>('speleodb_push', {
          message: message ?? null,
          acceptOlderVersion: opts?.acceptOlderVersion ?? false,
        });
        if (!current()) return null;
        // An edit can land after the backend decides the snapshot is clean but
        // before this reply arrives. Keep those edits pending in the frontend too.
        if (result.kind === 'pushed' && useProjectStore.getState().projectTreeGeneration !== treeGeneration) {
          // The upload did land: what it replaced (R3) is reported with the
          // downgraded result, the only copy of it (F4R3-locks-push-2).
          const replaced = result.replaced_revisions;
          result = { kind: 'push_unconfirmed', ...(replaced?.length ? { replaced_revisions: replaced } : {}) };
        }
        applyPush(result);
        const kind = asPushKind(result.kind);
        if (kind === 'pushed') {
          // R3: an upload that replaced revisions pushed meanwhile is reported by
          // the banner `applyPush` raised - this event's one surface, no success
          // toast.
          const replaced = result.kind === 'pushed' && !!result.replaced_revisions?.length;
          if (result.kind === 'pushed' && result.undo_history_omitted) {
            // sdk#3: the upload left its undo history out to fit the server's size
            // limit. Same event, one surface: the success toast becomes a caveat.
            // A fact of its own beside a replaced report, so it is said there too
            // (F4R3-locks-push-8).
            showToast(t('speleodb.editBar.toasts.pushedWithoutHistory'), TOAST_KEYS.SPELEODB_PUSHED, 'warning');
          } else if (!replaced) {
            showToast(t('speleodb.editBar.toasts.pushed'), TOAST_KEYS.SPELEODB_PUSHED, 'success');
          }
          noteNoAnchorIfNeeded();
          await flushToDiskAfterPush();
        } else if (kind === 'not_editing') {
          // Nothing was uploaded: the edit gate was already closed (a 401 auto-drop
          // is the common way in, and the push-failure banner's Retry is the common
          // way to re-issue from there). A green "Changes pushed to SpeleoDB." here
          // was a lie that also cost the flush + no-anchor check their meaning, so
          // say what actually happened and name the way out.
          showToast(t('speleodb.editBar.toasts.notEditing'), TOAST_KEYS.SPELEODB_NOT_EDITING, 'warning');
          // ...and keep a DURABLE surface for it. This arm neither lands nor
          // throws, so nothing else re-raises the failure the attempt started by
          // clearing - and the toast is gone in 3 s. Since the usual way here is
          // the banner's own Retry, that left the user staring at the same button
          // with the error text wiped (inside `SpeleoDoneDialog`, which stays open
          // on any kind but `released`, it blanked the inline notice too). Re-raise
          // with what actually happened, carrying their commit message so the next
          // Retry replays it verbatim.
          raisePushFailedBanner({
            message: t('speleodb.editBar.toasts.notEditing'),
            origin: 'push',
            pushMessage: message ?? null,
          });
        }
        // divergence_needed / push_unconfirmed surface via the store (#198/#200 seams);
        // the returned kind lets the dialog stay open to resolve them.
        return result;
      } catch (e) {
        if (!current()) return null;
        // A failure after a landing names what the landing replaced (R3).
        useSpeleoStore.getState().raiseReplacedRevisions(replacedRevisionsOf(e));
        // Banner only (durable; inline notice inside the Speleo dialogs while
        // one is open). The old extra toast was pre-#260 redundancy.
        const humanized = humanizeError(e, 'speleodb.editBar.toasts.pushFailed');
        raisePushFailedBanner({
          message: humanized,
          origin: 'push',
          pushMessage: message ?? null,
        });
        recheckEditingAfterFailure();
        return null;
      } finally {
        endBusy(busyToken);
      }
    },
    [
      applyPush,
      showToast,
      t,
      humanizeError,
      beginBusy,
      endBusy,
      noteNoAnchorIfNeeded,
      flushToDiskAfterPush,
      raisePushFailedBanner,
      clearPushFailedBanner,
      openDialog,
      recheckEditingAfterFailure,
    ],
  );

  const done = useCallback(
    async (
      message?: string | null,
      opts?: { acceptOlderVersion?: boolean; pendingExit?: PendingExit; isCurrent?: () => boolean },
    ): Promise<DoneResult | null> => {
      // [#303] The copy is dirty ONLY because a chain step walked it back to an older
      // version - the user has edited nothing. Pushing here does not save anyone's work,
      // it records the OLD survey over the newer one for every collaborator, and that is
      // not what "finish editing" means to the person pressing it.
      //
      // Guarded HERE rather than in each caller because every route to a push comes
      // through this hook - the upload dialog (from the SpeleoDB tab, Save or a banner),
      // the close prompt and the quit prompt - and the trap was that one of them made
      // pushing the primary action.
      // `acceptOlderVersion` is the confirmation reporting that the user was shown what it
      // does and chose it anyway.
      if (!opts?.acceptOlderVersion && isUnwoundNotEdited(useSpeleoStore.getState().link)) {
        const data = { message: message ?? null };
        if (opts?.pendingExit) {
          // Raised out of an exit prompt, so it inherits that prompt's obligations: this
          // call EVICTS the prompt from uiStore's single `activeDialog` slot, and
          // `openExitPrompt` is what records the eviction so Cancel can put it back. The
          // intent rides along so "Upload this older version" ends in the quit / close the
          // user actually asked for, instead of a released lock and a window still open.
          openExitPrompt('speleodb-unwound-push', { ...data, pendingExit: opts.pendingExit });
        } else {
          // Nothing is waiting on the outcome (the SpeleoDB tab): the
          // confirmation is the whole interaction, exactly as it shipped.
          openDialog('speleodb-unwound-push', data);
        }
        // Null, not a result: the caller is mid-flow (the close prompt only leaves once a
        // push RELEASES) and must stay put while the confirmation is up.
        return null;
      }
      const issuedFor = speleoProjectSessionIssuedFor(useSpeleoStore.getState().remoteProjectId);
      const path = useProjectStore.getState().project?.file_path;
      const operation = useProjectStore.getState().loading.clientOpId;
      const treeGeneration = useProjectStore.getState().projectTreeGeneration;
      const current = () => speleoProjectSessionStillCurrent(issuedFor) &&
        useProjectStore.getState().project?.file_path === path &&
        useProjectStore.getState().loading.clientOpId === operation && (opts?.isCurrent?.() ?? true);
      const busyToken = beginBusy();
      clearPushFailedBanner();
      // #260: "Changes uploaded and the write lock released." lied whenever there was nothing to
      // upload (releasing a lock taken but never edited against). The remote dirty bit
      // is the one that means "local edits not yet on the server" - projectStore's
      // `isDirty` is the unrelated unsaved-to-disk flag - and `done` clears it, so read
      // it BEFORE the call.
      const hadUnpushedEdits = useSpeleoStore.getState().link?.hasUnpushedEdits ?? false;
      try {
        const result = await ownSpeleoRelease(issuedFor.projectId, () => invokeIpc<DoneResult>('speleodb_done', {
          message: message ?? null,
          acceptOlderVersion: opts?.acceptOlderVersion ?? false,
        }));
        if (!current()) return null;
        if (result.kind === 'released' && useProjectStore.getState().projectTreeGeneration !== treeGeneration) {
          // The release happened, but newer frontend work is not covered by that
          // reply. Preserve it without pretending the already-released lock is held.
          applyDone(result);
          useSpeleoStore.getState().markDirty();
          raisePushFailedBanner({
            message: 'Newer changes remain on this computer. The editing lock was released; resume editing before uploading them.',
            origin: 'done', pushMessage: message ?? null,
          });
          return { kind: 'push_unconfirmed' };
        }
        applyDone(result);
        switch (asDoneKind(result.kind)) {
          case 'released':
            // R3: see `push` - the banner naming the replaced revisions is the
            // surface, and an upload that left its undo history out still says so.
            if (result.kind === 'released' && result.undo_history_omitted) {
              // sdk#3: see `push` - an upload that left its undo history out says so.
              showToast(t('speleodb.editBar.toasts.releasedWithoutHistory'), TOAST_KEYS.SPELEODB_RELEASED, 'warning');
            } else if (!(result.kind === 'released' && result.replaced_revisions?.length)) {
              showToast(
                hadUnpushedEdits
                  ? t('speleodb.editBar.toasts.released')
                  : t('speleodb.editBar.toasts.releasedNothingToUpload'),
                TOAST_KEYS.SPELEODB_RELEASED,
                'success',
              );
            }
            noteNoAnchorIfNeeded();
            await flushToDiskAfterPush();
            break;
          case 'push_unconfirmed':
            // #200 seam: applyDone raised the push_unconfirmed banner.
            break;
          case 'divergence_needed':
            // #198 seam: applyDone recorded the divergence origin.
            break;
          case 'not_editing':
            // No lock was held, so nothing was uploaded AND nothing was released.
            // `applyDone` deliberately left the dirty bit alone; callers key off
            // `kind === 'released'`, so the close/quit dialogs correctly stay open.
            showToast(t('speleodb.editBar.toasts.notEditing'), TOAST_KEYS.SPELEODB_NOT_EDITING, 'warning');
            // See the same arm in `push`: neither landed nor threw, so re-raise the
            // durable banner this attempt cleared on its way in - otherwise the only
            // trace of a release that released nothing is a 3 s toast, and the
            // dialogs that stay open here would show their retry button with no
            // error text beside it.
            raisePushFailedBanner({
              message: t('speleodb.editBar.toasts.notEditing'),
              origin: 'done',
              pushMessage: message ?? null,
            });
            break;
        }
        return result;
      } catch (e) {
        if (!current()) return null;
        // The upload landed and the release after it failed: the failure carries
        // what the landing replaced (R3, F4R3-locks-push-3).
        useSpeleoStore.getState().raiseReplacedRevisions(replacedRevisionsOf(e));
        const humanized = humanizeError(e, 'speleodb.editBar.toasts.doneFailed');
        raisePushFailedBanner({
          message: humanized,
          origin: 'done',
          pushMessage: message ?? null,
        });
        recheckEditingAfterFailure();
        return null;
      } finally {
        endBusy(busyToken);
      }
    },
    [
      applyDone,
      showToast,
      t,
      humanizeError,
      beginBusy,
      endBusy,
      noteNoAnchorIfNeeded,
      flushToDiskAfterPush,
      raisePushFailedBanner,
      clearPushFailedBanner,
      recheckEditingAfterFailure,
    ],
  );

  const takeRemote = useCallback(async (expected: SpeleoReleaseContext | null): Promise<TakeRemoteOutcome> => {
    const issuedFor = speleoProjectSessionIssuedFor(
      useSpeleoStore.getState().remoteProjectId,
    );
    // What the confirmation promised: an edit session goes on editing.
    const wasEditing = useSpeleoStore.getState().link?.editState === 'editing';
    const busyToken = beginBusy();
    try {
      // Backend re-pulls + resets the tree to the server tip in place. It hands
      // no lock back (demo item 2: the lock is the account's, and another session
      // of it may be editing under it), so an edit session carries over the
      // reload and a read-only one stays read-only; the link status re-read
      // below shows which. A read-only project never takes the lock by itself
      // (data#3): it resumes with Resume editing. The edit session goes on only
      // while SpeleoDB still records this account's lock: when it does not (the
      // account's other session handed it back), the backend shuts the gate
      // before the reload and says why (`editing_stopped`).
      const took = await invokeIpc<TakeRemoteResult>('speleodb_take_remote', { expected });
      if (!speleoProjectSessionStillCurrent(issuedFor)) return 'failed';
      stopEditingBeforeReload(took.editing_stopped);
      // Reconcile the view through the shared seam, never `loadProject`: that is
      // a project switch, and its `cancel_loading` moved the backend's session on,
      // which ended the edit session the reload had just carried (sdbdemo2 issue
      // 1: "You keep the write lock and go on editing", then read-only). A false
      // here is a reload the user left (another project, another login): no
      // success toast, and the divergence dialog does not close over it.
      if (!(await applySpeleoTreeReplacement(issuedFor, true))) return 'failed';
      showToast(t('speleodb.editBar.toasts.tookRemote'), TOAST_KEYS.SPELEODB_TOOK_REMOTE, 'success');
      // The confirmation said editing goes on; when it did not, the notice says
      // why (the lock SpeleoDB no longer records) or at least that it did not,
      // rather than a silent read-only badge.
      if (took.editing_stopped) {
        showSpeleoReadOnlyNotice(editingStoppedMessage(took.editing_stopped), 'lockLost');
      } else if (wasEditing) {
        editingAfterReload(issuedFor);
      }
      return 'taken';
    } catch (e) {
      if (!speleoProjectSessionStillCurrent(issuedFor)) return 'failed';
      if (projectChangedSinceAsked(e)) return 'changed';
      handleError(e, 'speleodb.editBar.toasts.takeRemoteFailed');
      recheckEditingAfterFailure();
      return 'failed';
    } finally {
      endBusy(busyToken);
    }
  }, [showToast, t, handleError, beginBusy, endBusy, editingAfterReload, stopEditingBeforeReload,
    recheckEditingAfterFailure]);

  return { busy, startEditing, discardChanges, update, push, done, takeRemote };
}

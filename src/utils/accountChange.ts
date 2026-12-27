/**
 * Everything a sign-out or an account switch does BEFORE the account changes, in
 * the one order that keeps Cancel honest (#840 S5):
 *
 * 1. A sign-in that has something to lose checks the new credentials
 *    (`speleodb_check_login`). A mistyped password used to surface only after the
 *    previous account's locks were handed back, or the unsaved edits dropped.
 * 2. Every question that offers Cancel: the sign-out dialog collects what to do
 *    with the open project, the locks and any lock to release anyway, then the
 *    one question about unsaved edits and unsent input ({@link askAccountTransition}).
 * 3. What can still stop the change and loses nothing: the local save, then
 *    `beforeApply` (Settings saves its staged settings there).
 * 4. The approved one-way work, by the sign-out dialog: upload, then the locks,
 *    then the confirmed discard; last, dropping the unsaved edits and the drafts.
 *
 * Cancel anywhere in 1-3 leaves the work, the locks, the drafts and the staged
 * settings as they were (work already saved on this computer stays saved). An
 * upload, release or discard that fails stops there, and the dialog says what was
 * already done; trying again repeats only what is left.
 */
import i18n from '../i18n';
import { beginAccountChange } from './accountChangeState';
import { askAccountTransition, type AccountTransitionAnswer } from './protectAccountTransition';
import { guardSpeleoSignOut, reconcileStoppedSignOut, type CommitSignOut, type SignOutKind } from './speleoSignOut';
import type { AccountTarget } from './workspaceDrafts';

export interface AccountChangeSteps {
  /** The account now signed in is left (`null`: it is kept, or nobody is). */
  leaving: SignOutKind | null;
  /** The account moved to, for the drafts it would drop. */
  account: AccountTarget;
  /** Ask the server whether the new credentials work; rejects when they do not. */
  checkCredentials?: () => Promise<unknown>;
  /** Last cancellable step; `false` cancels. */
  beforeApply?: (() => Promise<boolean>) | undefined;
  /** The request is still the latest, for the same session. */
  isCurrent: () => boolean;
}

export type AccountChangeOutcome = { ok: true } | { ok: false; cancelled: true } | { ok: false; error: unknown };

const CANCELLED: AccountChangeOutcome = { ok: false, cancelled: true };

export async function settleBeforeAccountChange(steps: AccountChangeSteps): Promise<AccountChangeOutcome> {
  const running: { end: (() => void) | null } = { end: null };
  try {
    return await settle(steps, () => { running.end ??= beginAccountChange(); });
  } finally {
    running.end?.();
  }
}

async function settle(steps: AccountChangeSteps, answeredAll: () => void): Promise<AccountChangeOutcome> {
  const { leaving, isCurrent } = steps;
  if (steps.checkCredentials) {
    try {
      await steps.checkCredentials();
    } catch (error) {
      return isCurrent() ? { ok: false, error } : CANCELLED;
    }
    if (!isCurrent()) return CANCELLED;
  }

  // An object, not a `let`: assigned inside `commit`, which the dialog calls.
  const answered: { transition: AccountTransitionAnswer | null } = { transition: null };
  const commit: CommitSignOut = async ({ openAnswered, closesProject, save }) => {
    const transition = await askAccountTransition({
      account: steps.account,
      unsaved: leaving !== null && !openAnswered,
      closesProject: closesProject === true,
    });
    if (!transition || !isCurrent()) return false;
    answeredAll();
    if (!await transition.prepare() || !isCurrent()) return false;
    if (save && (!await save() || !isCurrent())) return false;
    if (steps.beforeApply && !await steps.beforeApply()) return false;
    answered.transition = transition;
    return isCurrent();
  };
  const go = leaving
    ? await guardSpeleoSignOut(leaving, commit, isCurrent)
    : await commit({ openAnswered: false });
  if (!go || !answered.transition || !isCurrent()) return CANCELLED;

  const finished = await answered.transition.finish();
  if (finished.ok) return { ok: true };
  // The locks may be back already, and the account stays: show it as it is.
  reconcileStoppedSignOut();
  return { ok: false, error: new Error(finished.error ?? i18n.t('speleoExitPrompt.signOut.stoppedHalfway')) };
}

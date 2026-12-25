import { settleBeforeAccountChange } from '../utils/accountChange';
import { accountChangeUnderWay } from '../utils/accountChangeState';
import { reconcileStoppedSignOut } from '../utils/speleoSignOut';
import { hasWorkspaceDrafts, type AccountTarget } from '../utils/workspaceDrafts';
import { create } from 'zustand';
import type {
  DoneResult,
  Permission,
  PushResult,
  RemoteState,
  SpeleoErrorDto,
  SpeleoLinkStatus,
  SpeleoLoginResult,
  SpeleoProjectSummary,
  SpeleoRevision,
  SpeleoSessionStatus,
  StartEditingResult,
  UndoMode,
  UpdateResult,
} from '../types/ipc.generated';
import { invokeIpc } from '../utils/ipc';
import { emailsMatch } from '../utils/email';
import { endpointsMatch } from '../utils/speleoEndpoint';
import { NO_LOCK_HOLDER, refusingHolder, reportedHolder, withHolderFor } from '../utils/speleoLockHolder';
import {
  ownReleaseMark,
  ownReleaseSince,
  ownSpeleoRelease,
  speleoLockLostMessage,
} from '../utils/speleoLockLost';
import { showSpeleoReadOnlyNotice } from '../utils/autoAcquireSpeleoLock';
import { useProjectStore } from './projectStore';

/**
 * Shared SpeleoDB frontend state (#204/#203/#205). Holds the backend **session**
 * (logged-in identity, shared by the Settings tab + project browser) and the
 * open project's **link/edit** state (the action shell's read-only/editing
 * indicator + control gating).
 *
 * This store is UI-truth seeded from backend results (`speleodb_link_status`,
 * the hand-off verb results); it never contradicts the backend edit gate - the
 * `EDIT_DISABLED` mutation rejection (see `utils/editErrors.ts`) remains the hard
 * backstop. `link === null` means the shell renders nothing; whether that is
 * because the project is local or because nothing is established yet is carried
 * by `projectLinkKind`, and only the former is editable (#270).
 */

/** A remote project is either opened read-only or actively edited (lock held). */
export type SpeleoEditState = 'read-only' | 'editing';

/**
 * Whether the OPEN project is a SpeleoDB project, as a tri-state (#270).
 *
 * `link === null` used to carry two very different meanings - "confirmed local
 * project" and "we have not established what this project is yet" - and the
 * read-only selector read both as editable. That is a permission gate defaulting
 * OPEN: between `setView('single')` and the first `speleodb_link_status` reply,
 * a locked remote project rendered every edit affordance enabled, and the user
 * could start an action the backend then silently refused.
 *
 * So the unresolved case gets its own value and is treated as read-only:
 * - `unknown` - no project open, or one is open whose remoteness has not been
 *   established. Pessimistic: read-only.
 * - `local` - confirmed not a SpeleoDB project. Fully editable via this path.
 * - `remote` - a SpeleoDB project; `link` carries the lock/edit state.
 *
 * It is resolved SYNCHRONOUSLY at project-open time (`syncProjectLink`, fed by
 * the load result's `isRemote` - the very verdict that load set the BACKEND edit
 * gate from, read off the same `EXISTS(speleo_link)` row `speleodb_link_status`
 * reads), so a local project is never briefly read-only, a remote one is never
 * briefly editable, and the two gates cannot disagree.
 */
export type ProjectLinkKind = 'unknown' | 'local' | 'remote';

/** Which hand-off verb hit a divergence that needs the reconcile prompt (#198).
    `reverify` is the lazy 20-min lock re-verify (#202) catching a lost lock /
    moved tip mid-edit-session. */
export type DivergenceOrigin = 'start' | 'update' | 'done' | 'push' | 'reverify';

/** A banner the shell surfaces above the toolbar (#200/#204). `push_unconfirmed`
    is transient action feedback; `no_anchor` (no georeferenced zero datum on
    push/unlock) is the #200 non-blocking notice; `push_failed` (#260) is the
    durable surface for a push/unlock that threw (the toast alone auto-clears
    after 3 s, leaving a failed upload with no trace). An upload that replaced
    another session's revisions (R3) has a slot of its own, `replacedRevisions`,
    so that no later outcome in this slot can wipe it. */
export type SpeleoBanner =
  | { kind: 'push_unconfirmed' }
  | { kind: 'no_anchor' }
  | PushFailedBanner;

/** This session's own release of the open project's lock landed: the edit
    session is over by its own hand, so a later status that names no holder is no
    loss (pre-PR review of the X3 round, must-fix 1). The lock it gave back is no
    longer this account's either, whether or not a status can say so (#840 S3). */
export function markOwnReleaseEnded(): void {
  useSpeleoStore.setState((state) => (state.link?.editState === 'editing'
    ? { link: { ...state.link, editState: 'read-only', ...NO_LOCK_HOLDER } }
    : {}));
}

/** SpeleoDB just answered who holds these projects' locks, on a read that was not
    a status refresh (the project listing, the check before a file open). When it
    says the lock the open project is edited under is gone, the backend has ended
    the edit session (#840 S2), so the shell reads the status now, and says why
    editing stopped, instead of showing "Editing" until the next edit is refused. */
export function noteLockHolders(rows: Pick<SpeleoProjectSummary, 'id' | 'lock_holder'>[]): void {
  const { link, remoteProjectId, session, refreshLinkStatus } = useSpeleoStore.getState();
  if (link?.editState !== 'editing' || !session?.userEmail) return;
  const open = rows.find((row) => row.id === remoteProjectId);
  if (!open || emailsMatch(open.lock_holder, session.userEmail)) return;
  void refreshLinkStatus();
}

/** The backend refused a mutation with `EDIT_DISABLED`, so the edit gate is
    closed even if the frontend's cached link still read `'editing'`. Drop back
    to `'read-only'` immediately so toolbar controls and open dialogs stop
    inviting further doomed edits, clear stale lock-holder display until live
    status arrives, and schedule a status refresh without dropping an already
    in-flight refresh or suppressing lock-loss attribution. */
export function syncEditDisabled(): void {
  let reconciled = false;
  useSpeleoStore.setState((state) => {
    if (state.link?.editState !== 'editing') return {};
    reconciled = true;
    const next: SpeleoLinkState = {
      ...state.link,
      editState: 'read-only',
      lockHolder: null,
      lockedByOther: false,
    };
    seededLinks.add(next);
    editDisabledReconciledLinks.set(next, state.link);
    return { link: next };
  });
  if (reconciled) {
    void useSpeleoStore.getState().refreshLinkStatus();
  }
}

/** The session's address is known only now (a status can answer before the first
    `speleodb_session` does): whose lock the link shows is decided again (#840 S3).
    The re-decided link stands for the one it replaces, so a status reply already on
    its way is judged as it would have been. */
function holderForAccount(
  link: SpeleoLinkState | null,
  userEmail: string | null,
): { link?: SpeleoLinkState } {
  const next = link && withHolderFor(link, userEmail);
  if (!next || next === link) return {};
  redecidedLinks.set(next, link);
  if (seededLinks.has(link)) seededLinks.add(next);
  return { link: next };
}

/** A hand-off verb found SpeleoDB diverged from the copy: the SpeleoDB tab says so
    ("Resolve synchronization conflict") from now on, not only while the prompt it
    raised is open (sdbdemo2 P3, screenshot 16b: after Cancel the tab showed no
    conflict until a status refresh). The status's own verdict replaces it then. */
function conflictSeen(link: SpeleoLinkState): { link: SpeleoLinkState } {
  return { link: { ...link, remoteState: 'conflict' } };
}

/** [R3] Fold the revisions a landed upload reports it replaced into the ones
    already on screen: newest report first, each revision once. Nothing reported
    leaves the slot as it is: only a dismissal or leaving the project clears it. */
function withReplaced(
  current: SpeleoRevision[] | null,
  revisions: SpeleoRevision[] | undefined,
): SpeleoRevision[] | null {
  if (!revisions?.length) return current;
  const reported = new Set(revisions.map((r) => r.id.toLowerCase()));
  return [...revisions, ...(current ?? []).filter((r) => !reported.has(r.id.toLowerCase()))];
}

/** [#260] The last push/unlock failed. Carries the already-humanized error plus
    enough context for the banner's Retry to re-issue the SAME verb with the SAME
    commit message the user typed. */
export interface PushFailedBanner {
  kind: 'push_failed';
  /** Humanized error line from the failed attempt (shown in the banner). */
  message: string;
  /** Which verb failed, so Retry re-runs push (keep the lock) vs done (release it). */
  origin: 'push' | 'done';
  /** The commit message that attempt carried, replayed verbatim by Retry. */
  pushMessage: string | null;
}

/** A SpeleoDB project whose write lock the current user holds, surfaced by the
    login/app-open scan so the resume/release prompt can offer to release it (#201). */
export interface HeldLock {
  projectId: string;
  projectName: string;
}

export interface SpeleoSession {
  loggedIn: boolean;
  userEmail: string | null;
  /** The authenticated server. Saving a different endpoint ends this session. */
  endpoint: string | null;

}

/**
 * [#303] "This copy is dirty ONLY because a chain step walked it back" - the question the
 * push routes, the close prompt and the SpeleoDB tab all ask.
 *
 * Derived here rather than reported pre-combined by the backend, because the two halves
 * arrive at different times: a step onto the tip leaves the copy CLEAN, so the composite
 * was false at the moment of the refresh, and the Undo that follows marks `hasUnpushedEdits`
 * optimistically without asking the backend anything. Composing locally is what makes the
 * SpeleoDB tab react to that Undo instead of waiting for another status refresh - which is exactly
 * how it was still offering "Push & release" after an unwind.
 */
export function isUnwoundNotEdited(link: SpeleoLinkState | null | undefined): boolean {
  return !!link && link.unwound && link.hasUnpushedEdits;
}

export interface SpeleoLinkState {
  permission: Permission | null;
  editState: SpeleoEditState;
  /** Email of the current lock holder (may be us, or another user), if known. */
  lockHolder: string | null;
  /** Somebody else holds the lock, or it was refused by a holder nobody named.
      Never true for this account's own address (`utils/speleoLockHolder`). */
  lockedByOther: boolean;
  hasUnpushedEdits: boolean;
  /** A history step moved this copy away from the server tip. */
  unwound: boolean;
  /** [#303] This project's explicit undo-history policy. */
  undoMode: UndoMode;
  /** The local copy's relationship to the server tip (drives the button, T2c). */
  remoteState: RemoteState;
  /**
   * The project is linked but the server refused this user access to it (a 403) -
   * e.g. a managed .stalx shared as a bare file. Drives the button's red-
   * exclamation "no permission" state, whose only action is offering to convert
   * the file to a plain unmanaged local .stalx (fix 10). Distinct from an offline
   * miss (which leaves this false), so we never nag a merely-offline user.
   */
  noAccess: boolean;
  /**
   * An UNEXPECTED server error hit while probing the link (a status that is not the
   * handled 401 dead-token / 403 access-denied, and not a transient offline miss -
   * e.g. a 404 for a deleted project, a 422, or a 5xx). Drives the button's yellow
   * "?" state, whose click opens a dialog with this detail. `null` on success /
   * offline / the handled auth cases (see backend `speleodb_link_status`).
   */
  serverError: SpeleoErrorDto | null;
}

/**
 * A staged login intent (A2): entered in the Settings account panel but applied
 * by an explicit connection action, never Settings Save. Credentials are cleared on
 * apply, cancel, or dialog close (never persisted).
 */
export interface PendingLogin {
  kind: 'login';
  email: string;
  password: string;
  token: string;
  useToken: boolean;
}

export type PendingAuth = PendingLogin | { kind: 'logout' } | null;

/**
 * [#270] The link state an optimistic open seed replaces - everything
 * `setLinkOnOpen` writes, so restoring one is a complete undo of a seed. Captured
 * by {@link SpeleoStore.snapshotLink} and put back by
 * {@link SpeleoStore.restoreLink}.
 */
/**
 * The session a request is being issued under, to be checked again when its reply
 * lands. [#258]
 *
 * Ambiguity is a ROUTING signal, so the catch that receives it opens a dialog rather
 * than reporting anything - and every verb that can raise the picker makes a call of
 * unbounded length (a native-file download) first. A 401 auto-drop on any concurrent call ends
 * the session underneath it, so the reply can arrive after `clearSession` has already
 * torn the surface down; raising the picker then puts a dialog on screen for an account
 * nobody is signed in to, where Confirm can only fail and a flow suspended on the
 * question waits for a manual cancel.
 *
 * Shared rather than repeated because it was repeated, and the copies did not agree:
 * the three open verbs had it and the three revision-family verbs did not.
 */
export function speleoSessionIssuedAt(): number {
  return useSpeleoStore.getState().sessionGeneration;
}

/**
 * Whether the session that issued a request is still the one signed in.
 *
 * `sessionGeneration` rather than `session` identity, for the reason the store
 * documents: it moves on a login or an ending and NOT on the benign refreshes a project
 * load and Settings both trigger, so an identity check would fire on those and suppress
 * a picker that should have opened.
 *
 * `!== false`, not `=== true`: a session that is merely ABSENT is not evidence of a
 * logout, it is a store that has not been seeded yet, and demanding one would make
 * raising the picker conditional on a status refresh having landed first. Only a positive
 * `loggedIn: false` says the session ended under us.
 */
export function speleoSessionStillCurrent(issuedAt: number): boolean {
  const { sessionGeneration, session } = useSpeleoStore.getState();
  return sessionGeneration === issuedAt && session?.loggedIn !== false;
}

/**
 * Whether the project a request was issued FOR is still the one open. [#258]
 *
 * The companion to {@link speleoSessionStillCurrent}, for the verbs that act on the
 * OPEN project - restore, View, revert. Their session can be perfectly current while
 * the project underneath has changed: start a View, dismiss the SpeleoDB dialog, open
 * something else, and the download returns to raise project A's picker over project B,
 * whose retry the backend then refuses because a revision swap binds to what is open.
 *
 * Deliberately NOT applied to the open verbs - they exist to change which project is
 * open, so for them a mismatch is the goal rather than the hazard.
 */
export function speleoOpenProjectStillIs(projectId: string | null): boolean {
  return useSpeleoStore.getState().remoteProjectId === projectId;
}

export interface SpeleoProjectSessionIdentity {
  sessionGeneration: number;
  projectId: string | null;
}

/** Capture both identities a long-running open-project request is allowed to affect. */
export function speleoProjectSessionIssuedFor(
  projectId: string | null,
): SpeleoProjectSessionIdentity {
  return { sessionGeneration: speleoSessionIssuedAt(), projectId };
}

/** The shared guard for requests that bind to both the login and the open project. */
export function speleoProjectSessionStillCurrent(
  issuedFor: SpeleoProjectSessionIdentity,
): boolean {
  return (
    speleoSessionStillCurrent(issuedFor.sessionGeneration) &&
    speleoOpenProjectStillIs(issuedFor.projectId)
  );
}

/** An account ON a server: the scope of everything SpeleoDB answered for it. */
export interface SpeleoAccount {
  email: string | null;
  endpoint: string | null;
}

/** Who `session` is signed in as; `null` when nobody is. */
export function sessionAccount(session: SpeleoSession | null): SpeleoAccount | null {
  return session?.loggedIn ? { email: session.userEmail, endpoint: session.endpoint } : null;
}

/** The same person on the same server, compared as the backend compares them:
    email in any letter case, server in any spelling (`normalize_endpoint`). An
    account that is not known matches nothing. */
export function sameSpeleoAccount(a: SpeleoAccount | null, b: SpeleoAccount | null): boolean {
  return !!a && !!b && emailsMatch(a.email, b.email) && endpointsMatch(a.endpoint, b.endpoint);
}

export interface SpeleoLinkSnapshot {
  link: SpeleoLinkState | null;
  projectLinkKind: ProjectLinkKind;
  linkPath: string | null;
  remoteProjectId: string | null;
  divergence: DivergenceOrigin | null;
  banner: SpeleoBanner | null;
  replacedRevisions: SpeleoRevision[] | null;
}

interface SpeleoStore {
  /** Backend session, or `null` before the first `setSession`/`refreshSession`. */
  session: SpeleoSession | null;
  /**
   * Which session this IS, as a counter bumped on every identity change - a login
   * (`setSessionFromLogin`) or an ending (`clearSession`). Deliberately NOT bumped
   * by `setSession`/`refreshSession` when they only re-read the session already held;
   * a read that finds ANOTHER account is an identity change like a login, and bumps it.
   *
   * For staleness guards on long IPC calls that outlive the account they were made
   * for. Neither of the two things already on `session` can do that job:
   * `userEmail` cannot tell a re-login as the same account from the original
   * session (a different token, its own storage outcome), and the object identity
   * changes on every benign refresh - a project load or reopening Settings both
   * call `refreshSession`, so an identity check would read those as an account
   * change and suppress a guard that should have fired.
   *
   * State rather than a module-scoped counter like `busySeq`/`linkStatusSeq`,
   * because the reader is a COMPONENT (`SpeleoStorageChoiceDialog`), not the store
   * itself. Nothing renders it.
   */
  sessionGeneration: number;
  /**
   * The account the SpeleoDB state in this store was read for: the signed-in one
   * or, once signed out, the last one. A sign-in compares itself with it: the same
   * account carries on, any other starts with nothing inherited (#840 S6). `null`
   * until an account is known.
   */
  lastAccount: SpeleoAccount | null;
  /** The open project's link/edit state, or `null` when it is local / none open. */
  link: SpeleoLinkState | null;
  /**
   * Is the open project a SpeleoDB project? Tri-state, so "not established yet"
   * is distinguishable from "confirmed local" - see `ProjectLinkKind`. Read by
   * `selectSpeleoReadOnly`, which treats `unknown` as read-only.
   */
  projectLinkKind: ProjectLinkKind;
  /**
   * Which file's `.stalx` the current `link` describes, so a leftover link can be
   * told from one seeded for the project now being opened. `null` when no link is
   * seeded, or when it was seeded by a path-less caller.
   */
  linkPath: string | null;
  /**
   * [#218] The open remote project's SpeleoDB project id (from refreshed status),
   * so the in-project menu can open its revision history. `null` for a local project
   * / none open / before the first status seed.
   */
  remoteProjectId: string | null;
  /** Set when a hand-off verb reported divergence; consumed by #198 (stub for now). */
  divergence: DivergenceOrigin | null;
  /** Transient banner (#200 seam). */
  banner: SpeleoBanner | null;
  /**
   * [R3] The upload landed, but SpeleoDB put it on top of these revisions,
   * which another session (of this account, which holds the same per-account
   * lock) uploaded between the push's check that nothing had moved and the
   * upload itself; newest first. Their changes are not in ours; they are still
   * in the project's revision history. Persistent until dismissed, in a slot of
   * its own: it is the only report of the lost race, the work it names is at
   * risk of being overlooked (notifications.md: data at risk never rides a
   * toast), and no later push, release or Start editing outcome may take its
   * place (F4R3-locks-push-4). Cleared by its Dismiss and by leaving the project.
   */
  replacedRevisions: SpeleoRevision[] | null;
  /**
   * Lock holder per accessible SpeleoDB project (`project_id` → holder email, or
   * `null` = free), from the single login/app-open `list_projects` scan (#201).
   * Overlays lock badges onto the recents / GlobalView list; empty until the first
   * scan (logged out / offline).
   */
  remoteLocks: Record<string, string | null>;
  /**
   * SpeleoDB project NAME per accessible project (`project_id` → server-side name),
   * from the same login/app-open scan (#201). The recents list shows this
   * ("SpeleoDB: {name}") in place of the local path, since the server name can
   * differ from the local survey name. Empty until the first scan.
   */
  remoteProjects: Record<string, string>;
  /**
   * The full project summary per accessible project (`project_id` → summary), from
   * the same scan (#218). Retains permission / type_tag / latest_commit_sha so
   * GlobalView can list purely-remote projects (not in local recents) and Open them
   * without a second `list_projects` round trip. Superset of `remoteLocks` /
   * `remoteProjects`; empty until the first scan (logged out / offline).
   */
  remoteSummaries: Record<string, SpeleoProjectSummary>;
  /**
   * Locks the current user holds, found by the scan (#201). Populates the
   * resume/release prompt's list; a login/app-open scan that finds any also bumps
   * `heldLockPromptNonce` to raise the prompt.
   */
  heldLocks: HeldLock[] | null;
  /**
   * Visibility of the held-lock resume/release prompt. Set true only by a
   * PROMPT-worthy scan (login, or the first app-open scan) that finds held locks -
   * never by a routine badge refresh (returning to recents, the refresh button),
   * which is what stops it re-appearing on every visit. App renders the prompt as
   * an independent overlay keyed off this (NOT via the single `activeDialog` slot),
   * so it layers OVER an open dialog (e.g. Settings during an inline login) instead
   * of replacing it - the underlying dialog stays mounted and intact.
   */
  heldLockPromptOpen: boolean;
  /**
   * True until the first lock scan of the app session runs. Lets that first scan
   * count as PROMPT-worthy ("application first started") without a second GET,
   * then it stays false so later badge refreshes don't re-prompt.
   */
  heldLockPromptPending: boolean;
  /** Counts keep loading visible until overlapping refreshes have all settled. */
  projectRefreshCount: number;
  statusRefreshCount: number;
  /**
   * True while a hand-off verb (start/update/push/done) is in flight. Shared so
   * every SpeleoDB entry point gates on the same lock and can't double-issue
   * (fix 12).
   *
   * Consumers only READ it; every production write goes through
   * {@link beginBusy} / {@link endBusy} rather than setting the boolean, so a
   * late release cannot clear a flag it no longer owns (see {@link beginBusy}).
   */
  busy: boolean;
  /**
   * [#270] Claim `busy` for ONE verb, returning the token its release must
   * present.
   *
   * `busy` is a single shared boolean but has three writers: the verb's own
   * `finally`, `clearLink` (project close/switch) and `restoreLink` (a failed
   * remote open). The latter two reset it out of band, so the verb's `finally`
   * would later run against a flag some NEWER verb had since raised - and clear
   * it. That is not cosmetic: `SpeleoQuitDialog` / `SpeleoCloseDialog` refuse to
   * close while busy (`onClose={busyAny ? () => {} : closeDialog}`) precisely
   * because dismissing mid-push lets the in-flight `pushReleaseThenQuit` resolve
   * `released` and call `performQuit()`, whose one-shot flag makes the resulting
   * close skip `guardQuit` entirely. A stale clear re-opens exactly that door.
   *
   * So releases are ownership-checked: whoever claims last owns the flag, and an
   * older token's release is a no-op.
   */
  beginBusy: () => number;
  /** Release `busy` IF `token` still owns it; a stale token is a no-op. */
  endBusy: (token: number) => void;

  // --- session (Settings #205 / browser #203) ---
  setSession: (s: SpeleoSessionStatus) => void;
  setSessionFromLogin: (r: SpeleoLoginResult) => void;
  clearSession: () => void;
  /** Query `speleodb_session` and set it (best-effort; runs on project load so the
      action button knows who we are - e.g. to tell our own lock from another's). */
  refreshSession: () => Promise<void>;

  // --- lock scan on login/app-open (#201, B1) ---
  /** One `list_projects` GET resolves lock state for ALL accessible projects:
      populates `remoteLocks` (badges) + `heldLocks` (the resume/release prompt).
      `prompt: true` (login) forces a prompt-worthy scan; the first app-open scan is
      prompt-worthy via `heldLockPromptPending`. Best-effort; a logged-out / offline
      scan clears the badges. */
  scanLocksOnOpen: (opts?: { prompt?: boolean }) => Promise<void>;
  /** Release ONE held lock by project id (the prompt's per-project "Release"); on
      success drops it from `heldLocks`, marks it free in `remoteLocks`, and refreshes
      the open project's link status. Throws on failure so the prompt can surface it. */
  releaseLock: (projectId: string) => Promise<void>;
  /** Dismiss the held-lock prompt without a server call (Do nothing / keep working). */
  clearHeldLocks: () => void;
  /** Hide the held-lock prompt overlay (its close paths use this, NOT the shared
      `closeDialog`, so it never closes the dialog it is layered over). */
  closeHeldLockPrompt: () => void;

  // --- staged account actions (Settings #205, A2/A3) ---
  /** Transient credential draft or immediate account operation. Never applied on Save. */
  pendingAuth: PendingAuth;
  /** Error from the last apply-on-save (already humanized), shown in the panel. */
  authError: string | null;
  setPendingAuth: (p: PendingAuth) => void;
  clearPendingAuth: () => void;
  setAuthError: (msg: string | null) => void;
  /** Apply the staged login/logout (A2). ok=false carries the raw error.
      `endpoint` and `insecureHttp` are the connection to log in over - the values
      on screen in Settings, which the backend saves with the session on success
      (`insecureHttp` omitted = the saved choice; only a development build offers
      one, and only a development build's backend honours it).

      Order (`utils/accountChange`): every question first, then
      `opts.beforeApply` (Settings' Connect saves its staged settings there),
      then what the sign-out was told to do (upload, hand locks back, discard),
      then the account change itself. A cancelled question, or `beforeApply`
      answering `false`, changes nothing: `{ ok: false, cancelled: true }`. */
  applyPendingAuth: (
    endpoint: string | null,
    insecureHttp?: boolean,
    opts?: { beforeApply?: () => Promise<boolean> },
  ) => Promise<{ ok: boolean; error?: unknown; cancelled?: boolean }>;

  // --- link/edit (action shell #204) ---
  /**
   * Resolve the open project's remoteness SYNCHRONOUSLY from the load result's
   * `isRemote`, BEFORE the project view renders (#270).
   *
   * This is the render-order half of the fix: `refreshLinkStatus` is fired
   * unawaited after `setView('single')`, so the view used to paint with
   * `link === null` for a beat. Awaiting it instead is not an option -
   * `speleodb_link_status` is only PART local: for a remote project it also does
   * best-effort `get_project` + `get_revisions` HTTP round trips, so awaiting it
   * would stall every remote open behind the network.
   *
   * - remote: seeds a pessimistic read-only link if none is seeded yet, so the
   *   project is read-only from the first frame AND the SpeleoDB tab still
   *   renders its way out ("Start editing"), even if the status call never
   *   answers. `refreshLinkStatus` refines it.
   * - local: drops any link left over from a previously-open remote project
   *   (same shape as `seedFromStatus` on a non-remote status), so a local
   *   project is fully editable from the first frame with no read-only flash.
   *
   * `forPath` is the file being loaded, and it is what makes "keep an
   * already-seeded link" safe. Without it, the remote branch kept ANY existing
   * link - including the previous project's - so opening remote project B while
   * A's link was live rendered B with A's lock holder, A's permission and A's
   * dirty bit (File > Open never cleared it, and `refreshLinkStatus` swallows its
   * errors, so offline the wrong state simply persisted). The link is kept only
   * when it was seeded FOR this path: the optimistic `setLinkOnOpen` seed
   * immediately before the load, or a reload of the same file (fast-forward /
   * revision swap).
   */
  syncProjectLink: (isRemote: boolean, forPath?: string | null) => void;
  /** Query `speleodb_link_status` and seed the link (best-effort; runs post-load). */
  refreshLinkStatus: () => Promise<void>;
  /** Seed the link from the backend status command (authoritative; runs post-load). */
  seedFromStatus: (s: SpeleoLinkStatus) => void;
  /**
   * Optimistic seed from the browser's summary before `loadProject` settles.
   * `forPath` is the local `.stalx` about to be loaded, so `syncProjectLink` can
   * tell this fresh seed from a previous project's leftover link.
   *
   * `hasUnpushedEdits` defaults to false because the seed's original caller is a
   * fresh PULL, which by construction has nothing local the server has not seen.
   * It is an explicit parameter (#270) because that is no longer the only caller:
   * "Keep the local copy" reuses this same tail while downloading NOTHING, and is
   * reachable only because the backend refused the open over un-pushed local
   * edits - so for it the dirty bit is KNOWN true. Hardcoding false there seeded
   * "nothing outstanding" for the one project we have proof is dirty, which
   * disarmed the quit guard (`guardQuit` reads exactly this flag) and dropped the
   * SpeleoDB tab's un-uploaded marker until some later refresh happened to correct it.
   */
  setLinkOnOpen: (a: {
    permission: Permission | null;
    forPath?: string | null;
    hasUnpushedEdits?: boolean;
    /** Cached data has no confirmed relationship to the current server tip. */
    offline?: boolean;
    /**
     * With `offline`: SpeleoDB's history answered and names a revision newer than
     * the copy (`SpeleoOpenResult.newer_on_server`). A clean copy then seeds
     * `remote_ahead`, so the SpeleoDB tab says the copy is behind from the start,
     * not only the open's toast (demo item 5).
     */
    newerOnServer?: boolean;
    /**
     * WHICH SpeleoDB project this seed is for.
     *
     * The seed used to omit it, leaving `remoteProjectId` to the status refresh - which
     * meant that after opening remote B from remote A the store still named A for as
     * long as the next status request took. Every consumer keyed on
     * it read the wrong project in that window, and the guards that compare against it
     * could not notice, because the id they were handed came from the same stale value.
     * The pull knows the answer at the call site; there is no reason to wait to be told.
     */
    projectId?: string | null;
  }) => void;
  clearLink: () => void;
  /**
   * [#270] Capture exactly the fields an optimistic open seed overwrites, so a
   * failed load can put back what was on screen instead of clearing to `unknown`.
   * See {@link SpeleoStore.restoreLink}.
   */
  snapshotLink: () => SpeleoLinkSnapshot;
  /**
   * [#270] Undo an optimistic seed by restoring a {@link SpeleoLinkSnapshot}.
   *
   * The rollback for a remote open whose `loadProject` failed used `clearLink`,
   * which resets `projectLinkKind` to `'unknown'` - read-only under the fail-closed
   * gate. The PREVIOUS project is still on screen and still open backend-side, so
   * that silently made a project the user was editing uneditable. The only repair
   * was an unawaited `refreshLinkStatus()` whose failures are swallowed by design,
   * in exactly the conditions that had just broken a load (offline, disk trouble),
   * and the status controls require `link !== null`, which
   * `clearLink` had just falsified - so nothing healed it for the rest of the
   * session, with no badge or message saying why.
   *
   * Restoring the snapshot needs no network and cannot fail: the state goes back to
   * precisely what it was before the attempt. `refreshLinkStatus` still runs after
   * it, but as an opportunistic re-resolve rather than the only way back.
   */
  restoreLink: (snapshot: SpeleoLinkSnapshot) => void;
  applyStartEditing: (r: StartEditingResult) => void;
  applyUpdate: (r: UpdateResult) => void;
  applyDone: (r: DoneResult) => void;
  /** Push-without-release (T2d): keeps the lock; clears the dirty bit on success. */
  applyPush: (r: PushResult) => void;
  /** First successful mutation while editing flips the dirty indicator on. */
  markDirty: () => void;
  /**
   * A save found that the copy holds exactly its BASE revision's survey again
   * (an edit taken back) and cleared the backend's un-uploaded mark with it
   * (`CommandResult.speleodb_unpushed_cleared`). Mirror that, or the exit prompt
   * asks about work that is not there.
   */
  clearUnpushedMark: () => void;
  /**
   * [#303] A FORWARD edit, as opposed to an undo/redo: dirty, AND no longer merely
   * "where the Unwind walk left it". Mirrors the backend pairing - `mark_remote_dirty()`
   * followed by `speleodb_forget_unwind_position()` at commands.rs:757-761 (and the
   * batch/repair sites).
   *
   * Deliberately NOT `markDirty`, which short-circuits when the link is already dirty.
   * An unwound copy is always already dirty (`revision_swap_base` stamps the bit on any
   * restore off tip), so mirroring a forward edit through `markDirty` was a total no-op:
   * `unwound` survived until the next `speleodb_link_status` refresh.
   * Inside that window {@link isUnwoundNotEdited} still
   * held, so the SpeleoDB status UI, the lock menu, the `done()` guard and both exit prompts
   * offered "Discard and take the latest" over work the user had just drawn.
   *
   * Undo/redo keeps `markDirty`: the backend deliberately does NOT drop the chain pointer
   * on an undo, and a structural tripwire in speleodb_revisions.rs asserts that undo.rs
   * never calls `speleodb_forget_unwind_position`.
   */
  markForwardEdit: () => void;

  // --- seams ---
  clearDivergence: () => void;
  /**
   * #202: the lazy 20-min re-verify blocked an edit because the write lock was
   * lost or the server tip moved. Drop the shell to read-only + conflict (the
   * backend already dropped its edit gate) and raise the divergence prompt.
   */
  notifyReverifyDivergence: () => void;
  /** #200: after a push/unlock of a project with no georeferenced zero datum, note
      (non-blocking) that the server generated no new map GeoJSON. Only claims a free
      banner slot - never clobbers transient action feedback. */
  raiseNoAnchorBanner: () => void;
  /** #260: a push/unlock threw. Raise the PERSISTENT failure banner (the toast is
      immediate but auto-clears), carrying the humanized error + the verb/message so
      its Retry can replay the same attempt. Always claims the slot - a failed upload
      outranks the informational notices. */
  raisePushFailedBanner: (b: Omit<PushFailedBanner, 'kind'>) => void;
  /** #260: drop the push-failure banner (a new attempt supersedes the old failure;
      a successful push/release clears the whole slot anyway). No-op for other kinds,
      so it never wipes an unrelated banner. */
  clearPushFailedBanner: () => void;
  dismissBanner: () => void;
  /** [R3] Report revisions a landed upload replaced: folded into the replaced
      slot (see `replacedRevisions`). For a result the push/done reducers do not
      see, such as a failure after the landing. */
  raiseReplacedRevisions: (revisions: SpeleoRevision[] | undefined) => void;
  /** [R3] The replaced banner's Dismiss. */
  dismissReplacedRevisions: () => void;
}

/**
 * [#260/#270] The push/release outcome kinds, widened by `not_editing`.
 *
 * `speleodb_push_only` / `speleodb_done` answer `NotEditing` when the backend's
 * edit gate was already closed: no lock was held, so NOTHING was uploaded and
 * nothing was released. They used to fold that case into `Pushed` / `Released`,
 * which told the frontend the work had landed - clearing `hasUnpushedEdits`,
 * disarming `guardQuit` and toasting success - over edits that never left this
 * machine. It is reachable in normal use: a 401 auto-drop closes the gate while
 * deliberately KEEPING the dirty bit, and the push-failure banner's Retry then
 * re-issues the verb from that state.
 *
 * The alias exists because the generated `PushResult` / `DoneResult` unions are
 * regenerated from Rust in a separate step, so this file must be able to name the
 * arm before (and after) that lands. Once the arm is in the generated union the
 * alias is a no-op, and any FUTURE variant flows into it and trips the
 * {@link unhandledHandoffKind} `never` check instead of silently taking a
 * success path.
 */
export type PushKind = PushResult['kind'] | 'not_editing';
export type DoneKind = DoneResult['kind'] | 'not_editing';

/**
 * Widen a result kind to {@link PushKind} / {@link DoneKind} for a switch.
 *
 * Functions rather than an annotated `const`: TS narrows an annotated binding
 * back to its initializer's type, which would drop `not_editing` off the union
 * again and make the arm unreachable. A call expression's type is its declared
 * return type, so the widening survives - and so does the `never` check.
 */
export const asPushKind = (kind: PushResult['kind']): PushKind => kind;
export const asDoneKind = (kind: DoneResult['kind']): DoneKind => kind;

/**
 * Exhaustiveness guard for the hand-off switches. Reached only if the backend
 * grows a variant the frontend has not been taught, so it is a COMPILE error at
 * the call site and, at runtime, changes no state at all - the conservative
 * answer, since every unknown outcome could be one that did not upload anything.
 */
export function unhandledHandoffKind(kind: never): Record<string, never> {
  console.warn('[speleoStore] unhandled SpeleoDB hand-off result kind:', kind);
  return {};
}

/**
 * What a change of account leaves of the store (#840 S6): permission, lock, people,
 * project listing, held locks and SpeleoDB notices were all answered to somebody
 * else, so none of it may be shown - or fall through a reply that omits a field
 * (`seedFromStatus` keeps the last-known permission) - for whoever signs in next.
 *
 * What is about the FILE stays: that it is a SpeleoDB project, its un-uploaded edits,
 * where a history step left it and its undo policy.
 */
function withoutAccountState(state: SpeleoStore) {
  return {
    link: state.link
      ? {
          ...state.link,
          permission: null,
          editState: 'read-only' as const,
          lockHolder: null,
          lockedByOther: false,
          remoteState: 'unknown' as const,
          noAccess: false,
          serverError: null,
        }
      : null,
    divergence: null,
    banner: null,
    replacedRevisions: null,
    remoteProjectId: null,
    remoteLocks: {},
    remoteProjects: {},
    remoteSummaries: {},
    heldLocks: null,
    heldLockPromptOpen: false,
  };
}

/**
 * The state a sign-in as `next` starts from. The backend shuts the edit gate on
 * every sign-in (a new token must take the lock again), so no sign-in keeps
 * `'editing'`.
 */
function stateForSignIn(state: SpeleoStore, next: SpeleoAccount) {
  const previous = sessionAccount(state.session) ?? state.lastAccount;
  if (!sameSpeleoAccount(previous, next)) {
    return {
      ...withoutAccountState(state),
      // The id names a project on ONE server: on the same one it is still which
      // project is open, on another it would address somebody else's.
      remoteProjectId: endpointsMatch(previous?.endpoint, next.endpoint) ? state.remoteProjectId : null,
    };
  }
  if (state.link?.editState !== 'editing') return holderForAccount(state.link, next.email);
  const link: SpeleoLinkState = { ...state.link, editState: 'read-only' };
  // The status read that follows may still find the lock lost, and says so.
  editDisabledReconciledLinks.set(link, state.link);
  return { link };
}

/// Link objects produced by `seedFromStatus`, so `refreshLinkStatus` can tell a
/// rival refresh's seed apart from a LOCAL mutation of link truth.
///
/// The staleness guard has to drop a reply whose link changed under it - a push
/// landing inside the refresh's two round trips clears the dirty bit, and a reply
/// carrying the pre-push snapshot would resurrect it. But `seedFromStatus`
/// allocates a fresh object every time, so a plain identity check also fired when
/// the change came from another refresh: two overlapping refreshes invalidated each
/// other, and the LATER one - the one holding newer truth - was the one thrown
/// away. A `WeakSet` keeps that distinction without a counter every future link
/// mutator would have to remember to bump, and without retaining dead objects.
const seededLinks = new WeakSet<SpeleoLinkState>();

/** A link whose holder was decided again for a new session address -> the link it
    replaced (`holderForAccount`). */
const redecidedLinks = new WeakMap<SpeleoLinkState, SpeleoLinkState>();

/** `current` is `requested`, or only re-decides whose lock it shows. */
function standsFor(current: SpeleoLinkState | null, requested: SpeleoLinkState | null): boolean {
  let link = current;
  while (link && link !== requested) link = redecidedLinks.get(link) ?? null;
  return link === requested && (link !== null || current === null);
}

/// Maps a link object synthesized by `syncEditDisabled()` back to the prior
/// `'editing'` link so the follow-up `refreshLinkStatus()` still attributes lock
/// loss to the user via `speleoLockLostMessage()`.
const editDisabledReconciledLinks = new WeakMap<SpeleoLinkState, SpeleoLinkState>();

/// Issue order for `refreshLinkStatus`, so that when replies do overlap the newest
/// one wins instead of whichever happened to land last.
let authRequestSeq = 0;
let linkStatusSeq = 0;
let linkStatusApplied = 0;
/// A project listing answered: SpeleoDB is reachable, so a status that did not get
/// through is worth one more try, whichever of the two settles last.
let statusRetryOwed = false;

/// [#270] Ownership of the shared `busy` flag: the token of the claim that owns it
/// (0 = nobody). Module-scoped for the same reason `linkStatusSeq` is - it is
/// bookkeeping about in-flight calls, not UI state any component renders.
///
/// `busy` is one boolean shared by every hand-off verb, but `clearLink` (close /
/// project switch) and `restoreLink` (failed remote open) also clear it out of
/// band. Ownership makes the verb's own `finally` a no-op once either of those -
/// or a newer verb - has taken over, instead of clearing a flag that now belongs
/// to something else. See `SpeleoStore.beginBusy` for why that matters.
let busySeq = 0;
let busyOwner = 0;

/**
 * SpeleoDB answered a listing, yet the open project's own status never got through
 * (its short probe timed out right after a sign-in): with nothing inherited from an
 * earlier account, "Resume editing" would stay disabled and the project "offline"
 * until the user asked again (#840 S6). Once per listing.
 */
function retryUnansweredStatus(): void {
  const { link, statusRefreshCount, refreshLinkStatus } = useSpeleoStore.getState();
  if (!statusRetryOwed || statusRefreshCount > 0) return;
  statusRetryOwed = false;
  if (link && link.permission === null && link.remoteState === 'unknown' && !link.noAccess && !link.serverError) {
    void refreshLinkStatus();
  }
}

/// Drop any current claim on `busy`, so a still-running verb's release cannot
/// clear the flag for whatever comes next. Callers pair this with `busy: false`
/// in the same `set`.
const disownBusy = (): void => {
  busyOwner = 0;
};

export const useSpeleoStore = create<SpeleoStore>((set, get) => ({
  session: null,
  sessionGeneration: 0,
  lastAccount: null,
  link: null,
  // Pessimistic until a project open resolves it: an unresolved gate is closed.
  projectLinkKind: 'unknown',
  linkPath: null,
  remoteProjectId: null,
  divergence: null,
  banner: null,
  replacedRevisions: null,
  remoteLocks: {},
  remoteProjects: {},
  remoteSummaries: {},
  heldLocks: null,
  heldLockPromptOpen: false,
  heldLockPromptPending: true,
  projectRefreshCount: 0,
  statusRefreshCount: 0,
  busy: false,
  pendingAuth: null,
  authError: null,

  beginBusy: () => {
    busyOwner = ++busySeq;
    set({ busy: true });
    return busyOwner;
  },

  endBusy: (token) => {
    // A stale release: `clearLink` / `restoreLink` disowned this claim, or a newer
    // verb took over. Either way the flag is not ours to clear.
    if (busyOwner !== token) return;
    disownBusy();
    set({ busy: false });
  },

  setPendingAuth: (pendingAuth) => set({ pendingAuth }),
  clearPendingAuth: () => set({ pendingAuth: null, authError: null }),
  setAuthError: (authError) => set({ authError }),

  applyPendingAuth: async (endpoint, insecureHttp, opts = {}) => {
    const p = get().pendingAuth;
    if (!p) return { ok: true };
    if (accountChangeUnderWay()) return { ok: false, cancelled: true };
    const request = ++authRequestSeq;
    let generation = get().sessionGeneration;
    const current = () => request === authRequestSeq && get().sessionGeneration === generation;
    const previous = useProjectStore.getState().config?.speleodb;
    const previousEmail = get().session?.userEmail ?? previous?.email;
    const previousEndpoint = get().session?.endpoint ?? previous?.endpoint;
    // Known same-account password recovery preserves the local snapshot and drafts.
    // A pasted token has no known identity until the server resolves it.
    const recovery = p.kind === 'login' && !p.useToken &&
      emailsMatch(p.email, previousEmail) && endpointsMatch(endpoint ?? previousEndpoint, previousEndpoint);
    const credentials = p.kind === 'login' ? {
      endpoint: (endpoint ?? '').trim() || undefined,
      ...(insecureHttp === undefined ? {} : { insecureHttp }),
      email: p.useToken ? undefined : p.email.trim() || undefined,
      password: p.useToken ? undefined : p.password || undefined,
      token: p.useToken ? p.token.trim() || undefined : undefined,
    } : null;
    const switching = credentials !== null && !recovery && get().session?.loggedIn === true;
    const account: AccountTarget = p.kind === 'logout'
      ? { signedOut: true }
      : { email: p.useToken ? null : p.email.trim(), endpoint: (endpoint ?? '').trim() || previousEndpoint || null };
    // What a refused login must not cost: the previous account's locks and work, the
    // open project's unsaved edits, unsent input.
    const atStake = credentials !== null && (switching ||
      (!recovery && useProjectStore.getState().project !== null) || hasWorkspaceDrafts(account));
    // Signing out - or switching, which signs the previous account out - must not
    // strand that account's locks or un-uploaded work: resolve them while its
    // token can still upload and release. Every question comes before any of it is
    // done (utils/accountChange), so a cancelled one leaves everything as it was.
    // A plain sign-out keeps unsent input for the next sign-in to decide, and the
    // same account keeps it - so a recovery asks nothing, unless the input was
    // written on another server.
    const settled = await settleBeforeAccountChange({
      leaving: recovery ? null : p.kind === 'logout' ? 'signOut' : 'switch',
      account,
      ...(atStake ? { checkCredentials: () => invokeIpc<SpeleoLoginResult>('speleodb_check_login', credentials) } : {}),
      beforeApply: opts.beforeApply,
      isCurrent: current,
    });
    if (!settled.ok) return settled;
    try {
      if (p.kind === 'logout') {
        // Remove the old account listing immediately; stale replies lose ownership.
        get().clearSession();
        generation = get().sessionGeneration;
        try {
          await invokeIpc<null>('speleodb_logout');
        } finally {
          if (current()) {
            set((state) => ({ pendingAuth: state.pendingAuth === p ? null : state.pendingAuth, authError: null }));
            const projects = useProjectStore.getState();
            await Promise.all([projects.loadRecentProjects(), projects.loadConfig()]);
          }
        }
      } else {
        const r = await invokeIpc<SpeleoLoginResult>('speleodb_login', credentials ?? {});
        if (request !== authRequestSeq) return { ok: false, cancelled: true };
        if (current()) {
          get().setSessionFromLogin(r);
        } else {
          // The session moved while the login was out: a late failure of the
          // previous account ended it here, or a session read saw this login
          // first. The backend knows whether the login stands.
          await get().refreshSession();
          if (request !== authRequestSeq ||
              !sameSpeleoAccount(sessionAccount(get().session), { email: r.user_email, endpoint: r.endpoint })) {
            return { ok: false, cancelled: true };
          }
        }
        set((state) => ({ pendingAuth: state.pendingAuth === p ? null : state.pendingAuth, authError: null }));
        // Asked for at once: until these answer, nothing is known for this account.
        // #201: a fresh login is an "on login" scan point - surface any locks this
        // user left held (and prime the recents badges). `prompt: true` so it raises
        // the resume/release prompt even after the app-open scan already ran.
        void get().scanLocksOnOpen({ prompt: true });
        void get().refreshLinkStatus();
        // The backend saved the connection this login was made over (endpoint and
        // insecure HTTP) with the token: bring the app's copy of the settings in line.
        await useProjectStore.getState().loadConfig();
      }
      return { ok: true };
    } catch (error) {
      if (!current()) return { ok: false, cancelled: true };
      // The switch failed after all (the network went away since the check): the
      // previous account stays, with its locks already handed back. Show that.
      if (switching) reconcileStoppedSignOut();
      return { ok: false, error };
    }
  },

  syncProjectLink: (isRemote, forPath = null) =>
    set((state) => {
      if (!isRemote) {
        // Confirmed local: no link, and none of a previous remote project's
        // shell state may survive into it.
        return state.link === null && state.projectLinkKind === 'local'
          ? { projectLinkKind: 'local' }
          : {
              projectLinkKind: 'local',
              link: null,
              linkPath: null,
              remoteProjectId: null,
              divergence: null,
              banner: null,
              replacedRevisions: null,
            };
      }
      // Remote. Keep an already-seeded link only when it was seeded for THIS
      // file - the browser's `setLinkOnOpen` immediately before this load, or a
      // reload of the same path (fast-forward / revision swap).
      //
      // Keeping any link at all was the bug: opening remote project B while A's
      // link was still live rendered B with A's lock holder, A's permission and
      // A's dirty bit. File > Open never clears the link, and `refreshLinkStatus`
      // swallows its errors, so offline (or on any failed status call) the
      // previous project's state simply stayed on screen.
      if (state.link && forPath !== null && state.linkPath === forPath) {
        return { projectLinkKind: 'remote' };
      }
      return {
        projectLinkKind: 'remote',
        linkPath: forPath,
        remoteProjectId: null,
        divergence: null,
        banner: null,
        replacedRevisions: null,
        link: {
          // Read-only until the status confirms we hold the write lock. The
          // backend agrees: `project_load` re-derives its edit gate as
          // `!is_remote`, so a remote project loads with mutations rejected.
          editState: 'read-only',
          // Unknown rather than assumed: nothing has been asked of the server
          // yet. `null` permission reads as "unknown (offline)" in the status
          // button, which is exactly the truth here.
          permission: null,
          lockHolder: null,
          lockedByOther: false,
          hasUnpushedEdits: false,
          unwound: false,

          // [#303] Placeholder until the first status reply supplies the project's
          // explicit value.
          undoMode: 'full',
          remoteState: 'unknown',
          noAccess: false,
          serverError: null,
        },
      };
    }),

  refreshLinkStatus: async () => {
    set((state) => ({ statusRefreshCount: state.statusRefreshCount + 1 }));
    try {
      // Capture which project this refresh is for BEFORE the await, and drop the
      // reply if the open project changed (switch / close / another load) while it was
      // in flight - so a stale status can't paint the previous project's lock holder /
      // remote-state / permission onto the newly-open one. Mirrors the load-time
      // `take_unrecognised_shot_kinds` + `checkHistoryDiscarded` staleness guards. (fix S3)
      const requestedPath = useProjectStore.getState().project?.file_path ?? null;
      // Also drop the reply when the link CHANGED under it, not just when the
      // project did. The backend reads the link row and then makes two network
      // round trips, and `run_blocking` holds no command-level lock, so a push can
      // land inside that window; the reply then carries the PRE-push snapshot, and
      // `seedFromStatus` overwrites `hasUnpushedEdits` wholesale - resurrecting a
      // dirty bit the push had just cleared, which re-arms the quit guard and
      // re-paints the un-pushed warning over work that IS on the server.
      //
      // Object identity is the check on purpose: every action that mutates link
      // truth builds a NEW link object (they all spread `...state.link`), so any
      // future mutator is covered without having to remember to bump a counter.
      // The no-op arms that return `{}` (markDirty when already dirty, applyPush's
      // not_editing) keep the same object, and a reply is genuinely still valid
      // there.
      //
      // A seed by ANOTHER refresh is explicitly not such a mutation (`seededLinks`).
      // Counting it as one is what made overlapping refreshes cancel each other:
      // `handleRelease` awaits its own `refreshLinkStatus` after releasing the lock,
      // and another status request landing in that window reseeded `link`, so the release's
      // reply - the one that knew the lock was gone - was discarded. The toolbar kept
      // the green pen and the shell stayed editable over a lock that no longer
      // existed, until another status request corrected it.
      const seq = ++linkStatusSeq;
      const requestedLink = get().link;
      const requestedGeneration = get().sessionGeneration;
      const releaseMark = ownReleaseMark();
      const requestedProject = get().remoteProjectId;
      try {
        const status = await invokeIpc<SpeleoLinkStatus>('speleodb_link_status');
        if (get().sessionGeneration !== requestedGeneration) return;
        if ((useProjectStore.getState().project?.file_path ?? null) !== requestedPath) return;
        const current = get().link;
        if (!standsFor(current, requestedLink) && !(current && seededLinks.has(current))) return;
        // Issue order, not arrival order: an older reply must never overwrite a
        // newer one that already landed.
        if (seq < linkStatusApplied) return;
        linkStatusApplied = seq;
        // sdbdemo2 issue 4: a refresh that ends an edit session because SpeleoDB
        // no longer gives this account the lock (another session of the account
        // handed it back, someone else holds it, access changed) says so.
        // Not when this session's own release overlapped the refresh: that lock was
        // given back here, not lost (pre-PR review, must-fix 1).
        // Keyed by the project the status is about (its own answer, else the
        // one open when the refresh was issued): a release of another project's
        // lock is no reason to stay quiet about this one's.
        const effectiveBefore =
          (requestedLink && editDisabledReconciledLinks.get(requestedLink)) ?? requestedLink;
        const lost = ownReleaseSince(releaseMark, status.project_id ?? requestedProject)
          ? null
          : speleoLockLostMessage(effectiveBefore, status, get().session?.userEmail ?? null);
        get().seedFromStatus(status);
        if (lost) showSpeleoReadOnlyNotice(lost, 'lockLost');
      } catch {
        // Best-effort - leave the prior link state (the backend gate is the
        // real enforcement; the shell just can't refresh its indicator).
      }
    } finally {
      set((state) => ({ statusRefreshCount: state.statusRefreshCount - 1 }));
      retryUnansweredStatus();
    }
  },

  setSession: (s) => {
    // [#258] A refresh that comes back logged-OUT is an ending, whatever raised it.
    // This action is the benign one - every project load and every Settings open calls
    // it, and it deliberately does not bump `sessionGeneration` - so it cannot simply
    // tear down. But the ONE transition it can carry is a real session loss, and an
    // overlay left standing across it is a picker offering to retry against an account
    // nobody is signed in to. Suppressing NEW pickers is not enough; one already open
    // has to go too.
    //
    // Routed through `clearSession` rather than a second teardown beside it: that is
    // where the pending cancel is fired, the dismissal telemetry recorded, and every
    // stale link field reset - all of which are just as due here.
    // Two ways in, because a known true->false transition is not the only one that
    // matters. `sessionStillCurrent` deliberately lets a picker be raised while
    // `session` is still null - an authenticated backend call can beat the first
    // `speleodb_session` reply - and for that picker the prior value is never `true`,
    // so a transition test alone skipped the teardown and left it open over a session
    // the very same refresh had just reported dead. Confirm could then only fail, and a
    // revert suspended on the question stayed busy until the user cancelled by hand.
    // An open picker is therefore its own reason to tear down.
    const before = sessionAccount(get().session);
    if (!s.logged_in && before) {
      get().clearSession();
    }
    const session: SpeleoSession = {
      loggedIn: s.logged_in,
      userEmail: s.user_email ?? null,
      endpoint: s.endpoint ?? null,
    };
    const next = sessionAccount(session);
    const known = before ?? get().lastAccount;
    // Nobody signed in, or the first account this run hears of: whatever is on
    // screen was read with its token (the backend restores it before the app asks).
    // The restored session may first report only its server. The first email
    // completes that session, so reclassify any refusal already on screen.
    if (!next || !known || (before && !before.email && next.email && endpointsMatch(before.endpoint, next.endpoint))) {
      set((state) => ({ session, ...(next ? { lastAccount: next } : {}), ...holderForAccount(state.link, session.userEmail) }));
      return;
    }
    // [#840 S6] The backend changed accounts without a login passing through here
    // (its settings were re-read from disk). As much a change as a login: nothing
    // is inherited, and what is in flight for the old account is stale.
    const replaced = !sameSpeleoAccount(known, next);
    set((state) => ({
      ...(replaced ? { ...stateForSignIn(state, next), sessionGeneration: state.sessionGeneration + 1 } : holderForAccount(state.link, session.userEmail)),
      session,
      lastAccount: next,
    }));
    // Signed in again, or as somebody else: the state cleared then or now has to be
    // read again, and no login does it.
    if (replaced || !before) {
      void get().refreshLinkStatus();
      void get().scanLocksOnOpen({ prompt: replaced });
    }
  },

  refreshSession: async () => {
    const issuedGeneration = get().sessionGeneration;
    try {
      const status = await invokeIpc<SpeleoSessionStatus>('speleodb_session');
      if (get().sessionGeneration === issuedGeneration) get().setSession(status);
    } catch {
      // Best-effort - leave whatever the store had.
    }
  },

  scanLocksOnOpen: async (opts) => {
    set((state) => ({ projectRefreshCount: state.projectRefreshCount + 1 }));
    try {
      // Ensure we know who we are before filtering held-by-me: on the app-open home
      // screen the frontend session may be cold even though the backend holds a
      // rehydrated token (which list_projects uses).
      if (!get().session) await get().refreshSession();
      const issuedGeneration = get().sessionGeneration;
      const me = get().session?.userEmail?.toLowerCase();
      if (!get().session?.loggedIn || !me) {
        // Logged out: no badges, no prompt. Also force the overlay shut (not just its
        // pending flag) so a prompt open when the session ended can't linger. Consume
        // the app-open "pending" so a later return-to-recents (still using the pending
        // flag) can't retro-prompt; a subsequent login re-arms via its `prompt: true`.
        set({
          remoteLocks: {},
          remoteProjects: {},
          remoteSummaries: {},
          heldLocks: null,
          heldLockPromptPending: false,
          heldLockPromptOpen: false,
        });
        return;
      }
      try {
        const projects = await invokeIpc<SpeleoProjectSummary[]>('speleodb_list_projects');
        // Staleness guard: a logout / account switch can land while the list_projects
        // GET is in flight. Bail if the session moved so we never repaint the ended
        // session's badges or re-raise its prompt (mirrors refreshLinkStatus's guard).
        if (get().sessionGeneration !== issuedGeneration ||
            !get().session?.loggedIn || get().session?.userEmail?.toLowerCase() !== me) {
          return;
        }
        noteLockHolders(projects);
        const remoteLocks: Record<string, string | null> = {};
        const remoteProjects: Record<string, string> = {};
        const remoteSummaries: Record<string, SpeleoProjectSummary> = {};
        const heldLocks: HeldLock[] = [];
        for (const p of projects) {
          remoteLocks[p.id] = p.lock_holder;
          remoteProjects[p.id] = p.name;
          remoteSummaries[p.id] = p;
          // Same ownership check the recents badge uses (emailsMatch), so the prompt's
          // held list and the badge's "locked by you" can't disagree.
          if (emailsMatch(p.lock_holder, me)) {
            heldLocks.push({ projectId: p.id, projectName: p.name });
          }
        }
        set((state) => {
          // Prompt on an explicit login/app-open scan (`prompt`), or on the FIRST scan
          // of the session (`heldLockPromptPending`) - never on a routine badge refresh
          // (returning to recents, the refresh button). That is what stops the prompt
          // re-appearing on every recents visit while still firing on login + app-start.
          const promptWorthy = opts?.prompt === true || state.heldLockPromptPending;
          // Opening a project now acquires its lock. A slow startup scan must not
          // describe that active edit session as a stranded lock to recover.
          const projectOpen = useProjectStore.getState().project !== null;
          const openProjectId = projectOpen ? state.remoteProjectId : null;
          const recoveryLocks = heldLocks.filter(lock => lock.projectId !== openProjectId);
          return {
            remoteLocks,
            remoteProjects,
            remoteSummaries,
            heldLocks: recoveryLocks.length > 0 ? recoveryLocks : null,
            // Defer recovery until the home screen rather than covering an active
            // project. Its id can still be unknown while the first status is pending.
            heldLockPromptPending: projectOpen && recoveryLocks.length > 0 && promptWorthy,
            heldLockPromptOpen: !projectOpen && recoveryLocks.length > 0 && (promptWorthy || state.heldLockPromptOpen),
          };
        });
        statusRetryOwed = true;
        retryUnansweredStatus();
      } catch {
        // Best-effort: keep prior badges and never raise a prompt on a failed scan.
      }
    } finally {
      set((state) => ({ projectRefreshCount: state.projectRefreshCount - 1 }));
    }
  },

  releaseLock: async (projectId) => {
    const issuedAt = speleoSessionIssuedAt();
    // Throws on failure so the dialog keeps itself open and surfaces the error.
    try {
      await ownSpeleoRelease(projectId, () => invokeIpc<null>('speleodb_release_lock', { projectId }));
    } catch (e) {
      if (speleoSessionStillCurrent(issuedAt)) throw e;
      return;
    }
    // Released for an account that is gone: it says nothing about the locks, or the
    // edit session, of whoever is signed in now (#840 S6).
    if (!speleoSessionStillCurrent(issuedAt)) return;
    // The OPEN project's own lock, released here: its edit session is over by this
    // session's hand, not lost (pre-PR review, must-fix 1).
    if (projectId === get().remoteProjectId) markOwnReleaseEnded();
    // Optimistic local update (avoids a full re-scan per release when the user frees
    // several one by one): drop this lock from the prompt's list and mark the project
    // free in the badge map. `heldLocks` going empty is what auto-closes the dialog.
    set((state) => {
      const heldLocks = (state.heldLocks ?? []).filter((l) => l.projectId !== projectId);
      return {
        heldLocks: heldLocks.length > 0 ? heldLocks : null,
        remoteLocks: { ...state.remoteLocks, [projectId]: null },
      };
    });
    // If we just freed the OPEN project's own lock, re-seed its status indicator.
    await get().refreshLinkStatus();
  },

  clearHeldLocks: () => set({ heldLocks: null }),

  closeHeldLockPrompt: () => set({ heldLockPromptOpen: false }),

  setSessionFromLogin: (r) =>
    set((state) => ({
      ...stateForSignIn(state, { email: r.user_email, endpoint: r.endpoint }),
      lastAccount: { email: r.user_email, endpoint: r.endpoint },
      session: {
        loggedIn: true,
        userEmail: r.user_email,
        endpoint: r.endpoint,
      },
      // A login is a NEW session even when it is the same account: a different
      // token, with its own storage outcome. Work still in flight for the previous
      // one must not act on this one.
      sessionGeneration: state.sessionGeneration + 1,
    })),

  // A logout / dead-token drop can't act on the remote project anymore - the
  // backend drops its edit gate AND releases the lock on the same event - so fully
  // reset the link to a clean read-only state (keeping only the last-known
  // permission tier so the view-only glyph stays right). Leaving stale lockHolder /
  // dirty / lockedByOther / remoteState / noAccess / serverError behind would render
  // a self-contradictory button (e.g. yellow "click to edit" while still claiming we
  // hold the lock and have un-pushed edits). The shell offers Start editing again on
  // re-login, and the next refresh re-seeds. (fix 4)
  clearSession: () => {
    set((state) => {
      const cleared = withoutAccountState(state);
      return {
        ...cleared,
        // The tier is what `lastAccount` was given: it comes back into use only if
        // the same account signs in again.
        link: cleared.link && { ...cleared.link, permission: state.link?.permission ?? null },
        lastAccount: sessionAccount(state.session) ?? state.lastAccount,
        session: null,
        // The session ended, so nothing still in flight for it may act on whatever
        // signs in next (see `sessionGeneration`).
        sessionGeneration: state.sessionGeneration + 1,
      };
    });
  },

  seedFromStatus: (s) =>
    set((state) => {
      // The status is authoritative on remoteness, so it also RESOLVES the
      // tri-state (both ways) - a status reply is never "unknown".
      if (!s.is_remote) {
        return {
          projectLinkKind: 'local' as const,
          link: null,
          remoteProjectId: null,
          divergence: null,
          banner: null,
          replacedRevisions: null,
        };
      }
      const editState = s.edit_enabled ? 'editing' : 'read-only';
      // A routine status refresh never touches the banner slot: the banners are
      // action feedback (push_unconfirmed / push_failed) and the no_anchor notice,
      // none of which a status reply raises or resolves.
      const seeded: SpeleoLinkState = {
        editState,
        // The network fields degrade to null/unknown offline - keep the
        // last-known permission rather than blanking the gate on a transient miss.
        permission: s.permission ?? state.link?.permission ?? null,
        // Ownership is independent of edit readiness: our lock may still need
        // reconciliation, or our permission may have changed. A status that did not
        // hear from SpeleoDB (no permission came back, and no refusal) says nothing
        // about the lock: what a refusal or an earlier status said stands (#840 S3).
        ...(s.permission === null && !s.access_denied && state.link?.editState === 'read-only'
          ? { lockHolder: state.link.lockHolder, lockedByOther: state.link.lockedByOther }
          : reportedHolder(s.lock_holder, state.session?.userEmail)),
        ...(editState === 'editing' ? { lockedByOther: false } : {}),
        hasUnpushedEdits: s.has_unpushed_edits,
        unwound: s.unwound,

        // [#303] Backend-resolved explicit project policy.
        undoMode: s.undo_mode,
        remoteState: s.remote_state,
        noAccess: s.access_denied,
        serverError: s.server_error,
      };
      // Register the object this seed produced. `refreshLinkStatus` drops a reply
      // whose link changed under it, and without this marker a seed by ANOTHER
      // refresh looked identical to a local mutation - so two overlapping refreshes
      // made each other's replies unusable and the fresher one was thrown away.
      seededLinks.add(seeded);
      return {
        projectLinkKind: 'remote' as const,
        link: seeded,
        // #218: the open remote project's id, for the in-project revision-history entry.
        remoteProjectId: s.project_id,
      };
    }),

  setLinkOnOpen: ({ permission, forPath = null, hasUnpushedEdits = false, offline = false, newerOnServer = false, projectId = null }) =>
    set({
      // Committed in the SAME synchronous `set()` as the rest of the seed, so nothing
      // can observe the new project's link beside the old project's id. `syncProjectLink`
      // recognises this seed by `linkPath` and keeps it; the unmatched branch clears the
      // id, so a File > Open of some other remote `.stalx` still resets it.
      remoteProjectId: projectId,
      // We just pulled it from SpeleoDB, so it is remote by construction - and
      // saying so keeps the gate closed even if the load never completes.
      projectLinkKind: 'remote',
      // Whose link this is, so the `syncProjectLink` that runs inside the load
      // that follows recognises it as THIS project's seed and keeps it.
      linkPath: forPath,
      // Opens read-only until the status confirms a lock. `remoteState` is the
      // pull's truth (we just took the server tip) and stays optimistic; the dirty
      // bit is NOT assumed - see the interface note - because "keep the local copy"
      // reaches this seed with edits the server has never seen. `seedFromStatus`
      // refines lock holder / remote state on the first refresh.
      link: {
        permission,
        editState: 'read-only',
        lockHolder: null,
        lockedByOther: false,
        hasUnpushedEdits,
        // A fresh pull is at the server tip, so no chain step has walked it anywhere.
        unwound: false,

        undoMode: 'full',
        // A pull just took the server tip, so up-to-date is true by construction -
        // but only for a pull. A seed that already knows the copy holds un-pushed
        // edits, or an offline cache, has no confirmed server tip; claim nothing until a refresh
        // resolves it rather than render a self-contradictory "up to date + dirty". The one
        // thing an offline open can know is that SpeleoDB is ahead of a clean copy.
        remoteState: offline && newerOnServer && !hasUnpushedEdits ? 'remote_ahead'
          : offline || hasUnpushedEdits ? 'unknown' : 'up_to_date',
        noAccess: false,
        serverError: null,
      },
      divergence: null,
      banner: null,
      replacedRevisions: null,
    }),

  snapshotLink: () => {
    const { link, projectLinkKind, linkPath, remoteProjectId, divergence, banner, replacedRevisions } = get();
    return { link, projectLinkKind, linkPath, remoteProjectId, divergence, banner, replacedRevisions };
  },

  // `busy: false` mirrors `clearLink`: the seed's caller is done either way, and a
  // restored link must not inherit a stuck spinner from the attempt that failed.
  // Disowning first is what keeps that from becoming the opposite bug - a verb
  // still in flight over the restored project would otherwise clear the flag out
  // from under whatever ran next (see `beginBusy`).
  restoreLink: (snapshot) => {
    disownBusy();
    set({ ...snapshot, busy: false });
  },

  // Reset `busy` too: a hand-off verb in flight when the project closes/switches
  // would otherwise leave a freshly-opened project's SpeleoDB actions disabled until
  // that verb's `finally` runs (its `apply*` no-op safely, guarded on `link`). (N2)
  // That reasoning covers the verb's `apply*` but NOT its `finally`, which would
  // clear `busy` for a NEWER verb on a NEWER project - so disown the claim as well
  // as clearing the flag (#270; see `beginBusy`).
  // Back to `unknown`, not `local`: this runs on close (nothing open), and neither
  // outcome establishes that a local project is open, so it may not re-open the
  // gate. NOT for rolling back a failed remote open - that has a previous project
  // still on screen to put back, so it uses `restoreLink` instead.
  clearLink: () => {
    disownBusy();
    set({
      link: null,
      linkPath: null,
      projectLinkKind: 'unknown',
      remoteProjectId: null,
      divergence: null,
      banner: null,
      replacedRevisions: null,
      busy: false,
    });
  },

  applyStartEditing: (r) =>
    set((state) => {
      if (!state.link) return {};
      switch (r.kind) {
        case 'editing':
        case 'fast_forwarded': {
          const keepFailure = r.kind === 'editing' && state.banner?.kind === 'push_failed';
          return {
            link: {
              ...state.link,
              editState: 'editing',
              // The lock is this account's now, whoever held it before.
              lockHolder: state.session?.userEmail ?? null,
              lockedByOther: false,
              remoteState: 'up_to_date',
              serverError: null,
            },
            divergence: null,
            banner: keepFailure ? state.banner : null,
          };
        }
        case 'divergence_needed':
          // Reported only after the lock was taken, so an editor an earlier
          // refusal named is gone.
          return {
            divergence: 'start',
            ...conflictSeen(state.link.lockedByOther ? { ...state.link, ...NO_LOCK_HOLDER } : state.link),
          };
        case 'locked_by':
          // Read-only whoever is named: a matching address is no lock taken here.
          return {
            link: {
              ...state.link,
              editState: 'read-only',
              ...refusingHolder(r.email, state.link.lockHolder, state.session?.userEmail),
            },
          };
        default:
          return {};
      }
    }),

  applyUpdate: (r) =>
    set((state) => {
      if (!state.link) return {};
      switch (r.kind) {
        case 'up_to_date':
          // Nothing to pull - clear any stale remote-ahead/conflict indicator so
          // the button doesn't keep showing "pull available" after a no-op refresh.
          return {
            link: { ...state.link, remoteState: 'up_to_date', serverError: null },
            divergence: null,
          };
        case 'divergence_needed':
          return { divergence: 'update', ...conflictSeen(state.link) };
        // fast_forwarded: the caller reloads + re-seeds.
        default:
          return {};
      }
    }),

  applyDone: (r) =>
    set((state) => {
      if (!state.link) return {};
      // Widened so the not-editing arm is nameable and the `never` check below
      // stays honest across the type regeneration - see {@link DoneKind}.
      const kind = asDoneKind(r.kind);
      switch (kind) {
        case 'released':
          // Lock released and edits are on the server - clear the holder (or we'd
          // read as still holding it), drop the dirty bit + any push-unconfirmed
          // banner, and reset the remote state. An upload that replaced revisions
          // pushed meanwhile (R3) says so instead.
          return {
            link: {
              ...state.link,
              editState: 'read-only',
              hasUnpushedEdits: false,
              unwound: false,
              lockHolder: null,
              lockedByOther: false,
              remoteState: 'up_to_date',
              serverError: null,
            },
            divergence: null,
            banner: null,
            replacedRevisions: withReplaced(
              state.replacedRevisions,
              r.kind === 'released' ? r.replaced_revisions : undefined,
            ),
          };
        case 'divergence_needed':
          return { divergence: 'done', ...conflictSeen(state.link) };
        case 'push_unconfirmed':
          // A landing with a late edit still names what it replaced (R3).
          return {
            banner: { kind: 'push_unconfirmed' },
            replacedRevisions: withReplaced(
              state.replacedRevisions,
              r.kind === 'push_unconfirmed' ? r.replaced_revisions : undefined,
            ),
          };
        case 'not_editing':
          // Nothing was uploaded and nothing was released: the backend's edit gate
          // was already closed (typically a 401 auto-drop, which runs
          // `speleodb_forget` and deliberately LEAVES the dirty bit alone). Change
          // no link state - above all not `hasUnpushedEdits`, which is the flag
          // `guardQuit` and the SpeleoDB tab's un-uploaded marker both read. The caller
          // surfaces the honest "reconnect and start editing again" line.
          return {};
        default:
          return unhandledHandoffKind(kind);
      }
    }),

  applyPush: (r) =>
    set((state) => {
      if (!state.link) return {};
      const kind = asPushKind(r.kind);
      switch (kind) {
        case 'pushed':
          // Lock retained (still editing); edits are now on the server. Clear a
          // prior push-unconfirmed banner since this push landed - or say that it
          // replaced revisions pushed meanwhile (R3).
          return {
            link: {
              ...state.link,
              hasUnpushedEdits: false,
              unwound: false,
              remoteState: 'up_to_date',
              serverError: null,
            },
            banner: null,
            replacedRevisions: withReplaced(
              state.replacedRevisions,
              r.kind === 'pushed' ? r.replaced_revisions : undefined,
            ),
          };
        case 'divergence_needed':
          return { divergence: 'push', ...conflictSeen(state.link) };
        case 'push_unconfirmed':
          return {
            banner: { kind: 'push_unconfirmed' },
            replacedRevisions: withReplaced(
              state.replacedRevisions,
              r.kind === 'push_unconfirmed' ? r.replaced_revisions : undefined,
            ),
          };
        case 'not_editing':
          // See applyDone: nothing left this machine, so nothing about the local
          // copy's relationship to the server may be marked resolved.
          return {};
        default:
          return unhandledHandoffKind(kind);
      }
    }),

  markDirty: () =>
    set((state) =>
      state.link && !state.link.hasUnpushedEdits
        ? { link: { ...state.link, hasUnpushedEdits: true } }
        : {},
    ),

  clearUnpushedMark: () =>
    set((state) =>
      state.link?.hasUnpushedEdits
        ? {
            link: { ...state.link, hasUnpushedEdits: false },
            // Nothing is left to upload, so a banner about changes that were not
            // uploaded is false now (S8: a failed upload whose edit was taken back).
            ...(state.banner?.kind === 'push_failed' || state.banner?.kind === 'push_unconfirmed'
              ? { banner: null }
              : {}),
          }
        : {},
    ),

  // [#303] Both halves of the backend's post-edit bookkeeping, not just the dirty bit.
  // The `unwound` term in the guard is what makes this fire on an already-dirty link -
  // exactly the case `markDirty` skips, and exactly the case an unwound copy is always
  // in. Still returns `{}` when nothing would change, so the identity check that
  // `refreshLinkStatus` uses to spot a concurrent mutation keeps working.
  markForwardEdit: () =>
    set((state) =>
      state.link && (!state.link.hasUnpushedEdits || state.link.unwound)
        ? {
            link: { ...state.link, hasUnpushedEdits: true, unwound: false },
          }
        : {},
    ),

  clearDivergence: () => set({ divergence: null }),

  notifyReverifyDivergence: () =>
    set((state) => ({
      divergence: 'reverify',
      link: state.link
        // The re-check found the lock is not this account's.
        ? { ...state.link, editState: 'read-only', ...NO_LOCK_HOLDER, remoteState: 'conflict' }
        : state.link,
    })),

  raiseNoAnchorBanner: () =>
    set((state) => (state.banner ? {} : { banner: { kind: 'no_anchor' } })),

  raisePushFailedBanner: ({ message, origin, pushMessage }) =>
    set({ banner: { kind: 'push_failed', message, origin, pushMessage } }),

  clearPushFailedBanner: () =>
    set((state) => (state.banner?.kind === 'push_failed' ? { banner: null } : {})),

  dismissBanner: () => set({ banner: null }),

  raiseReplacedRevisions: (revisions) =>
    set((state) => {
      const next = withReplaced(state.replacedRevisions, revisions);
      return next === state.replacedRevisions ? {} : { replacedRevisions: next };
    }),

  dismissReplacedRevisions: () => set({ replacedRevisions: null }),
}));

/**
 * [#260] The dialogs that OWN a push/unlock failure while they are open: they
 * issue the verb, stay open when it fails, and render the failure INLINE (see
 * `SpeleoPushFailureNotice`). While one of them is the active dialog the shell
 * banner suppresses its `push_failed` kind - rendered there it sits behind the
 * modal scrim, dimmed and unreadable, with its Retry/Dismiss unclickable, exactly
 * when the user needs it. Closing the dialog with the failure unresolved hands
 * the banner straight back, so the "your changes are only on this computer"
 * reminder is never lost.
 *
 * The exit prompt and the sign-out prompt own a failure the same way, but they
 * are overlays of their own rather than `activeDialog` entries, so the banner
 * checks their open requests directly (`SpeleoBanner`).
 *
 * Every entry retries through its own primary button (`Upload & release` /
 * `Upload & keep editing` / `Retry the upload`), so none needs a second retry
 * control and none loses the commit message the user typed.
 *
 * `speleodb-revert` earns its place for a sharper reason than the rest. Its push
 * happens inside the restore flow (`useRevertRevision` -> `done`), and the dialog
 * renders through `AlertDialog`'s full-viewport scrim (`fixed inset-0 z-[60]`),
 * which covers the shell banner completely - so leaving the banner as the only
 * surface would put the failure, and its Retry, behind glass. Suppressing it here
 * lets the dialog show the failure inline with its own Retry, and closing the
 * dialog hands the banner back.
 */
export const PUSH_FAILURE_DIALOGS: readonly string[] = [
  'speleodb-done',
  'speleodb-revert',
  'speleodb-unwound-push',
];

/**
 * The active push/unlock failure (the `push_failed` banner payload), or `null`.
 * Shared so the inline dialog notice and the shell banner read ONE source of
 * truth: they can never disagree, and there is no window where both are visible.
 */
export const selectPushFailure = (s: SpeleoStore): PushFailedBanner | null =>
  s.banner?.kind === 'push_failed' ? s.banner : null;

/**
 * A remote SpeleoDB project opened without the write lock is read-only. Shared so
 * the toolbar, map read-only badge, and context menu all derive "read-only"
 * identically (the backend edit gate is the real enforcement; this is the visual
 * parity).
 *
 * Fails CLOSED (#270). Only two things open this gate: a `local` project, or a
 * link that says we hold the write lock. Everything else - including the
 * `unknown` window before a project's remoteness is established - reads as
 * read-only, because a permission gate must not default open. The old form was
 * `s.link ? s.link.editState !== 'editing' : false`, which handed the editable
 * answer to every state where `link` had simply not been seeded yet, and a
 * reopen-from-recents of a locked remote project spent the whole
 * `speleodb_link_status` round trip in exactly that state.
 *
 * This is strictly MORE read-only than the old form, never less: whenever `link`
 * is set the verdict is unchanged, so no existing read-only path is weakened.
 */
export const selectSpeleoReadOnly = (s: SpeleoStore): boolean => {
  if (s.link) return s.link.editState !== 'editing';
  return s.projectLinkKind !== 'local';
};

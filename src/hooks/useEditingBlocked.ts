/**
 * Canonical "is editing blocked right now" predicate: the survey map is
 * read-only whenever `isMapReadOnly` is true (closure-adjusted view, or
 * Plan/Export mode) OR a remote SpeleoDB project is open without the write
 * lock (`selectSpeleoReadOnly`).
 *
 * A prior generation of call sites wrote this composition inline as
 * `useUIStore(isMapReadOnly) || useSpeleoStore(selectSpeleoReadOnly)`. That
 * expression is a Rules-of-Hooks violation: `||` short-circuits, so the
 * second zustand hook is skipped entirely whenever the first term is
 * already `true` on a given render. If that term later flips back to
 * `false` on a rerender, React sees fewer hooks called than the previous
 * render and throws ("Rendered fewer hooks than expected"). Every call
 * site must call BOTH store hooks unconditionally, on separate lines, and
 * only OR the resulting plain booleans - so this hook is the single place
 * that does it correctly (#275).
 *
 * The SpeleoDB term fails CLOSED (#270): a project whose remoteness has not been
 * established yet (`projectLinkKind === 'unknown'`) counts as read-only, so there
 * is no window where a remote project without the write lock presents as
 * editable. Only a confirmed-local project or a held write lock opens the gate.
 *
 * Backstop asymmetry: the SpeleoDB term (`selectSpeleoReadOnly`) has a
 * fail-safe server guard (`AppState::guard_mutation` rejects mutations without
 * the write lock). The `isMapReadOnly` term (closure-adjusted view, Plan/Export
 * mode) does NOT: a local project in those views has `edit_enabled == true`
 * server-side, so read-only there rests entirely on exhaustive UI gating plus
 * the `check-readonly-gates.mjs` tripwire. A new destructive control in an
 * adjusted/Plan view must therefore be gated here at every entry point; there
 * is no server backstop to catch a miss.
 */
import { useUIStore, isEditableMode, isMapReadOnly, type AppMode } from '../store/uiStore';
import { useSpeleoStore, selectSpeleoReadOnly } from '../store/speleoStore';
import { useProjectStore } from '../store/projectStore';
import i18n from '../i18n';
import { showBlockedNotice, showReadOnlyFileNotice } from '../utils/blockedNotice';
import { READ_ONLY_EDIT_NOTICE, READ_ONLY_FILE_NOTICE } from '../utils/editErrors';
import { readOnlyFileNoticeKey } from '../utils/readOnlyFileKind';
import { speleoReadOnlyReason, speleoReadOnlyReasonKey } from '../utils/speleoReadOnlyReason';
import type { Permission } from '../types/ipc.generated';

/**
 * The third term: the open FILE is read-only because a newer Stalagmight made
 * it (`.stalx` v2, plan 6.4: an unknown `requires` feature or survey field).
 * The backend refuses every edit of such a file with `READ_ONLY_FILE`, so this
 * term has a server backstop like the SpeleoDB one; gating on it here keeps the
 * controls from offering edits that can only fail. It reports as `'project'`.
 */
export const selectFileReadOnly = (s: { fileReadOnlyReason?: string | null }): boolean =>
  (s.fileReadOnlyReason ?? null) !== null;

/** React-hook form: subscribes to both stores and recomposes on change. */
export function useEditingBlocked(): boolean {
  const mapReadOnly = useUIStore(isMapReadOnly);
  const speleoReadOnly = useSpeleoStore(selectSpeleoReadOnly);
  const fileReadOnly = useProjectStore(selectFileReadOnly);
  return mapReadOnly || speleoReadOnly || fileReadOnly;
}

/**
 * Imperative twin for call sites outside React (raw keydown handlers, utility
 * functions) that need a one-shot read via `getState()` rather than a
 * subscription.
 */
export function isEditingBlockedNow(): boolean {
  return (
    isMapReadOnly(useUIStore.getState()) ||
    selectSpeleoReadOnly(useSpeleoStore.getState()) ||
    selectFileReadOnly(useProjectStore.getState())
  );
}

/**
 * Say why an action did nothing when the open FILE is read-only (made with a
 * newer Stalagmight): the worded notice the backend's `READ_ONLY_FILE`
 * refusal gets (Ctrl+Z, a dialog), for what the frontend refuses before any
 * command leaves - a key typed into a data-table cell, the Delete key on a
 * selection (demo finding I-10), Save, Save As and Import (N-1). Once: while
 * that notice is on screen a repeat (every further keystroke) adds nothing
 * (`showReadOnlyFileNotice`). Returns whether the file is read-only; any
 * other reason editing is blocked stays silent here.
 */
export function notifyIfFileReadOnly(): boolean {
  if (!selectFileReadOnly(useProjectStore.getState())) return false;
  showReadOnlyFileNotice();
  return true;
}

/**
 * Which term blocks editing, for copy that says why: `'project'` for a remote
 * SpeleoDB project open without the write lock or a file made with a newer
 * Stalagmight, `'view'` for the
 * closure-adjusted view or Plan/Export, `null` when editing is open. The
 * project wins when both hold, since leaving the view would not unblock it.
 */
export type EditingBlockedReason = 'project' | 'view' | null;

function blockedReason(mapReadOnly: boolean, speleoReadOnly: boolean): EditingBlockedReason {
  if (speleoReadOnly) return 'project';
  return mapReadOnly ? 'view' : null;
}

/** React-hook form of the reason; calls both store hooks unconditionally. */
export function useEditingBlockedReason(): EditingBlockedReason {
  const mapReadOnly = useUIStore(isMapReadOnly);
  const speleoReadOnly = useSpeleoStore(selectSpeleoReadOnly);
  const fileReadOnly = useProjectStore(selectFileReadOnly);
  return blockedReason(mapReadOnly, speleoReadOnly || fileReadOnly);
}

/** Imperative twin of `useEditingBlockedReason`, read via `getState()`. */
export function editingBlockedReasonNow(): EditingBlockedReason {
  return blockedReason(
    isMapReadOnly(useUIStore.getState()),
    selectSpeleoReadOnly(useSpeleoStore.getState()) || selectFileReadOnly(useProjectStore.getState()),
  );
}

/**
 * Project-level read-only restriction that blocks all mutations (settings,
 * undo/redo, survey edits), regardless of the current view/mode:
 * - `'file'` - `.stalx` created by a newer Stalagmight (`READ_ONLY_FILE`).
 * - `'speleodb'` - remote SpeleoDB project without the write lock (or link
 *   kind not yet established, failing closed).
 * - `null` - project-level mutations are allowed (view-level read-only may
 *   still apply to map geometry).
 *
 * File wins when both hold, because acquiring a SpeleoDB write lock would not
 * make a newer-format file writable.
 */
export type ProjectEditRestriction = 'file' | 'speleodb' | null;

function projectRestriction(fileReadOnly: boolean, speleoReadOnly: boolean): ProjectEditRestriction {
  if (fileReadOnly) return 'file';
  return speleoReadOnly ? 'speleodb' : null;
}

/** React-hook form; calls both store hooks unconditionally. */
export function useProjectEditRestriction(): ProjectEditRestriction {
  const fileReadOnly = useProjectStore(selectFileReadOnly);
  const speleoReadOnly = useSpeleoStore(selectSpeleoReadOnly);
  return projectRestriction(fileReadOnly, speleoReadOnly);
}

/** Imperative twin for callbacks and raw keydown handlers. */
export function projectEditRestrictionNow(): ProjectEditRestriction {
  return projectRestriction(
    selectFileReadOnly(useProjectStore.getState()),
    selectSpeleoReadOnly(useSpeleoStore.getState()),
  );
}

/** User-facing reason string for a project-level edit restriction, or undefined when unrestricted. */
export function projectRestrictionReason(
  restriction: ProjectEditRestriction,
  t: (key: string) => string,
): string | undefined {
  if (restriction === 'file') return t(readOnlyFileNoticeKey());
  if (restriction === 'speleodb') return t('editGate.readOnlyNotice');
  return undefined;
}

function blockedNotice(
  mapReadOnly: boolean,
  appMode: AppMode,
  speleoReadOnly: boolean,
  fileReadOnly: boolean,
  speleoLink: { permission: Permission | null; noAccess: boolean } | null,
  speleoSession: { loggedIn: boolean } | null,
): string | null {
  if (fileReadOnly) return READ_ONLY_FILE_NOTICE();
  if (speleoReadOnly) {
    if (speleoLink !== null) {
      const reason = speleoReadOnlyReason(speleoLink, speleoSession);
      if (reason === 'signed_out') return i18n.t(speleoReadOnlyReasonKey(reason));
      if (speleoLink.noAccess) return i18n.t('speleodb.workspace.disabled.noAccess');
      if (reason !== null) return i18n.t(speleoReadOnlyReasonKey(reason));
    }
    return READ_ONLY_EDIT_NOTICE();
  }
  if (mapReadOnly) {
    // Data edits as Survey does: there it is the Closures Computed View too.
    return isEditableMode(appMode)
      ? i18n.t('editGate.readOnlyViewNotice')
      : i18n.t('editGate.readOnlyModeNotice');
  }
  return null;
}

/**
 * User-facing explanation of the active edit restriction, or `null` when
 * editing is open. Priority matches `useEditingBlockedReason`: read-only file
 * wins (leaving the view or taking a lock would not unblock it), then a linked
 * SpeleoDB read-only state, then the read-only view/mode.
 */
export function useEditingBlockedNotice(): string | null {
  const mapReadOnly = useUIStore(isMapReadOnly);
  const appMode = useUIStore((s) => s.appMode);
  const speleoReadOnly = useSpeleoStore(selectSpeleoReadOnly);
  const speleoLink = useSpeleoStore((s) => s.link);
  const speleoSession = useSpeleoStore((s) => s.session);
  const fileReadOnly = useProjectStore(selectFileReadOnly);
  return blockedNotice(mapReadOnly, appMode, speleoReadOnly, fileReadOnly, speleoLink, speleoSession);
}

/** Imperative twin of `useEditingBlockedNotice`, read via `getState()`. */
export function editingBlockedNoticeNow(): string | null {
  const ui = useUIStore.getState();
  const speleo = useSpeleoStore.getState();
  const project = useProjectStore.getState();
  return blockedNotice(
    isMapReadOnly(ui),
    ui.appMode,
    selectSpeleoReadOnly(speleo),
    selectFileReadOnly(project),
    speleo.link,
    speleo.session,
  );
}

/**
 * Check the active edit restriction right now; when blocked, show ONE worded
 * warning toast (`TOAST_KEYS.EDIT_DISABLED`) naming the active cause and return
 * `true` so the caller aborts before invoking any mutation.
 */
export function notifyIfEditingBlocked(): boolean {
  const notice = editingBlockedNoticeNow();
  if (notice === null) return false;
  showBlockedNotice(notice);
  return true;
}

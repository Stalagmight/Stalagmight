import i18n from '../i18n';
import { useProjectStore } from '../store/projectStore';
import { selectOnlyConversionUnsaved } from '../store/projectFileStatusActions';
import { useSpeleoStore } from '../store/speleoStore';
import { useUIStore } from '../store/uiStore';
import { isProjectRequestCurrent, reserveProjectRequest } from './projectTransition';
import { discardWorkspaceDrafts, workspaceDraftDiscardNotice, workspaceDraftNotice, type AccountTarget } from './workspaceDrafts';
import { askExitChoice } from './exitConfirm';
import { saveOpenProjectLocally } from './saveOpenProjectLocally';
import { askOpenProjectUnsaved } from './unsavedChanges';

/** An answered account-change question, not acted on yet. */
export interface AccountTransitionAnswer {
  /**
   * The part that can still stop the change and loses nothing: save the unsaved
   * edits on this computer, when that was the answer. `false` = it did not save,
   * and the save has said why in a surface of its own.
   */
  prepare: () => Promise<boolean>;
  /**
   * The part that drops something: the unsent SpeleoDB input, and the unsaved
   * edits (the project is reopened from disk without them). An `error` is a close
   * that failed, with the project still open.
   */
  finish: () => Promise<{ ok: true } | { ok: false; error?: string }>;
}

/**
 * Account replacement protects the unsaved survey snapshot and unsent SpeleoDB
 * input, in ONE in-app question. Asking and acting are separate (#840 S5): the
 * sign-out also hands locks back, uploads or discards, and none of that may start
 * while a question that offers Cancel is still to come. The caller asks here,
 * runs {@link AccountTransitionAnswer.prepare}, does its own one-way work, and
 * runs {@link AccountTransitionAnswer.finish} last (`utils/accountChange`).
 *
 * SpeleoDB locks and un-uploaded work are NOT this question's business: the
 * sign-out dialog (`utils/speleoSignOut`) asks about them. What is left here:
 *
 * - unsaved edits outside a held lock (`unsaved`): the project is reopened from
 *   disk without them - or, frontend#6, saved on this computer first when the
 *   project has a file of its own, so they are never only discardable;
 * - SpeleoDB form drafts this change of account drops (`account`, see
 *   `utils/workspaceDrafts`): listed in the same question, and dropped by either
 *   answer that goes on.
 *
 * A sign-out alone keeps the drafts for the next sign-in. Closing the project
 * does not, so whatever closes it - `closesProject` (the sign-out dialog's
 * Discard), or discarding the unsaved edits here - puts every draft in the
 * question; the close would ask about them itself otherwise, far too late.
 * `null` = cancelled, nothing changed.
 */
export async function askAccountTransition(
  opts: { account?: AccountTarget; unsaved?: boolean; closesProject?: boolean } = {},
): Promise<AccountTransitionAnswer | null> {
  const project = useProjectStore.getState().project;
  const generation = useSpeleoStore.getState().sessionGeneration;
  // The frontend's edits, or changes only the backend tracks (a 0.6.0 file's
  // SpeleoDB bookkeeping), asked as every exit asks. A project that moved
  // during the ask is protected again as it is now: nothing is asked about,
  // saved or reopened for the one that left.
  let dirty = false;
  if (opts.unsaved ?? true) {
    const asked = await askOpenProjectUnsaved();
    if (!asked.stillOpen) return askAccountTransition(opts);
    dirty = asked.unsaved;
  }
  const lost = opts.closesProject ? undefined : opts.account;
  const drafts = lost || opts.closesProject ? workspaceDraftNotice(lost) : null;
  const dropDrafts = () => { if (lost || opts.closesProject) discardWorkspaceDrafts(lost); };
  // Kept by the change of account itself, lost only with the edits.
  const draftsLostWithEdits = dirty && !drafts ? workspaceDraftDiscardNotice() : null;
  if (!dirty && !drafts) return { prepare: async () => true, finish: async () => ({ ok: true }) };
  const request = reserveProjectRequest();
  const current = () => isProjectRequestCurrent(request) &&
    useSpeleoStore.getState().sessionGeneration === generation;
  const ownsProject = () => current() && useProjectStore.getState().project === project;
  const canSave = dirty && !!project?.file_path;
  const unsavedMessage = selectOnlyConversionUnsaved(useProjectStore.getState()) ? i18n.t('dialogs.unsaved.opened.leaving') : i18n.t(canSave ? 'speleoExitPrompt.account.messageCanSave' : 'speleoExitPrompt.account.message',
    { name: project?.name || i18n.t('speleoExitPrompt.signOut.unnamed') });
  const choice = await askExitChoice(dirty ? {
    title: i18n.t('speleoExitPrompt.account.title'),
    message: [unsavedMessage, drafts ?? draftsLostWithEdits].filter(Boolean).join(' '),
    confirmLabel: i18n.t('speleoExitPrompt.account.confirm'),
    cancelLabel: i18n.t('common.actions.cancel'),
    ...(canSave ? { saveLabel: i18n.t('speleoExitPrompt.saveLocally') } : {}),
  } : {
    title: i18n.t('speleoExitPrompt.drafts.title'),
    message: drafts ?? '',
    confirmLabel: i18n.t('speleoExitPrompt.drafts.confirm'),
    cancelLabel: i18n.t('common.actions.cancel'),
  });
  if (choice === 'cancel' || !ownsProject()) return null;
  if (choice === 'save') {
    return {
      prepare: async () => {
        const saved = await saveOpenProjectLocally();
        return !!saved?.success && ownsProject() && !useProjectStore.getState().isDirty;
      },
      finish: async () => { dropDrafts(); return { ok: true }; },
    };
  }
  return {
    prepare: async () => true,
    finish: async () => {
      if (dirty) {
        if (!ownsProject()) return { ok: false };
        // All of them, and first: the close asks about any that is left.
        discardWorkspaceDrafts();
        // The locks are settled by now: handed back, or left held by "Disconnect
        // anyway". Asking for a release here again would raise "Couldn't hand back
        // the lock" - one more Cancel, after everything was already decided.
        const closed = await useProjectStore.getState().closeProject({ request, isCurrent: ownsProject, releaseLock: false });
        if (!closed.success || useProjectStore.getState().project !== null) {
          return { ok: false, ...(closed.error ? { error: closed.error } : {}) };
        }
      }
      dropDrafts();
      if (!dirty) return { ok: true };
      // Reopened without the edits. A reload that fails says so itself, and is no
      // reason to stop: what was agreed to is done.
      if (project?.file_path) {
        await useProjectStore.getState().loadProject(project.file_path, { accessConfirmed: true, acquireLock: false, request });
      } else {
        useUIStore.getState().setView('global');
      }
      return { ok: true };
    },
  };
}

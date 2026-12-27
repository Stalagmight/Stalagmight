import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import { selectPushFailure, useSpeleoStore } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import { useScreenOccupant } from '../../hooks/useScreenOccupant';
import { describeSpeleoError } from '../../utils/speleoError';
import { closeDiscardingLocal, saveBeforeLeaving, type ExitSaveOutcome } from '../../utils/speleoExit';
import { discardWorkspaceDrafts } from '../../utils/workspaceDrafts';
import { useDiscardConsent } from '../../utils/speleoDiscardConsent';
import { commitMessageTooLong } from '../../utils/commitMessage';
import { TOAST_KEYS } from '../../utils/toastKeys';
import {
  releaseSignOutLocks,
  signOutHasWork,
  signOutLocks,
  surveySignOut,
  useSpeleoSignOut,
  type CommitSignOut,
  type SignOutKind,
  type SignOutProject,
  type SignOutSurvey,
} from '../../utils/speleoSignOut';
import { Button } from '../common/Button';
import { DialogWrapper } from './DialogWrapper';
import { SpeleoExitUploadFields, SpeleoExitUploadProgress, useSpeleoExitUpload } from './SpeleoExitUpload';

type Phase = 'checking' | 'checkFailed' | 'review' | 'releaseFailed';
/** The open project's changes: choosing, describing the upload, or confirming the discard. */
type Step = 'choose' | 'upload' | 'discard';
/** The user's answer. `go`: nothing to answer for the open project. */
type Answer = 'go' | 'keep' | 'upload' | 'discard';

/**
 * What signing out would leave behind, and the user's one answer for it (see
 * `utils/speleoSignOut`). Laid out like every other dialog in the app
 * (`UnsavedChangesDialog`): the body says what is going on, and every button is
 * in the one footer row, Cancel first and the primary last.
 *
 * - The OPEN project, when it has changes SpeleoDB does not have: Discard (after
 *   a "lost forever" step), Keep on this computer, or Upload and disconnect
 *   (through the description step).
 * - Other cached copies with changes are always kept on this computer, their
 *   un-uploaded mark intact; the body names them and says they can be opened
 *   and uploaded after connecting again. Nothing here ever discards another
 *   project's work. A lock held on one is handed back with the others.
 * - A lock of the account this run never claimed, over a copy or a recent file
 *   here (sdbdemo2 issue 5): it may be the lock Stalagmight on another computer
 *   with this account is editing under, so it is treated as the held-lock prompt
 *   treats it - said in the prompt's words, a "Release anyway" box per project, and left
 *   held by Disconnect unless ticked. Cancel keeps the initial focus, so Enter
 *   releases nothing.
 * - Nothing to answer: Cancel or Disconnect.
 *
 * Every control here only COLLECTS (#840 S5): the final button first runs the
 * caller's `commit` (the questions still to ask), and only then `carryOut` does the
 * work - upload, locks, then the confirmed discard, the one step that cannot be
 * taken back. So until then Cancel leaves everything as it was. A step that fails
 * stops there with "Try again" / "Disconnect anyway"; what was already handed back
 * is named, never repeated, and Cancel then reads "Stay connected".
 */
export default function SpeleoSignOutDialog() {
  const request = useSpeleoSignOut((s) => s.request);
  if (!request) return null;
  return <SignOutPrompt key={request.id} kind={request.kind} initial={request.survey}
    initialError={request.error ?? null} commit={request.commit} settle={request.settle} />;
}

function SignOutPrompt({ kind, initial, initialError, commit, settle }: {
  kind: SignOutKind;
  initial: SignOutSurvey | null;
  initialError: string | null;
  commit: CommitSignOut;
  settle: (proceed: boolean) => void;
}) {
  const { t } = useTranslation();
  useScreenOccupant(true);
  const { upload, uploading, slow, unwound } = useSpeleoExitUpload();
  const pushFailure = useSpeleoStore(selectPushFailure);
  // Upload needs the lock it is uploading under; without it, Keep and Discard remain.
  const canUpload = useSpeleoStore((s) => s.link?.editState === 'editing' && !s.link.noAccess);
  const unsaved = useProjectStore((s) => s.isDirty);
  const unuploadedSaved = useSpeleoStore((s) => s.link?.hasUnpushedEdits === true);
  const [survey, setSurvey] = useState<SignOutSurvey | null>(initial);
  const [phase, setPhase] = useState<Phase>(initial ? 'review' : 'checkFailed');
  const [step, setStep] = useState<Step>('choose');
  const [doing, setDoing] = useState<Answer | null>(null);
  // The last questions are on screen: nothing is being done yet, so nothing says so.
  const [asking, setAsking] = useState(false);
  // Retrying a failed release still acts on the original discard answer.
  const consent = useDiscardConsent(step === 'discard');
  const [releasing, setReleasing] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(initialError);
  const [failed, setFailed] = useState<SignOutProject[]>([]);
  // (d) rows to release anyway, once the sign-out goes ahead.
  const [releaseAnyway, setReleaseAnyway] = useState<ReadonlySet<string>>(new Set());
  // What is done and stays done, however often the rest is tried again. The
  // questions are asked again only for an answer that drops more than they covered.
  const committed = useRef<'no' | 'open' | 'closing'>('no');
  const [handedBack, setHandedBack] = useState<SignOutProject[]>([]);
  const handedBackIds = useRef(new Set<string>());
  const [answer, setAnswer] = useState<Answer>('go');
  const busy = phase === 'checking' || doing !== null || uploading;

  const recheck = async () => {
    setPhase('checking');
    setError(null);
    try {
      const fresh = await surveySignOut();
      if (!signOutHasWork(fresh)) {
        await carryOut('go');
        return;
      }
      setSurvey(fresh);
      setStep('choose');
      setPhase('review');
    } catch (e) {
      setError(describeSpeleoError(e));
      setPhase('checkFailed');
    }
  };

  const open = survey?.openProject ?? null;
  const others = survey?.unuploaded ?? [];
  // Every lock this run claims but the open project's: the clean ones, and those
  // of the other copies with changes, which stay on this computer.
  const notYet = (p: SignOutProject) => !handedBack.includes(p);
  const otherLocks = survey ? signOutLocks(survey).filter(notYet) : [];
  const unclaimed = (survey?.heldUnclaimed ?? []).filter(notYet);
  const [sessionAsked] = useState(() => useSpeleoStore.getState().sessionGeneration);
  const [openPath] = useState(() => useProjectStore.getState().project?.file_path ?? null);
  const openCurrent = () => (useProjectStore.getState().project?.file_path ?? null) === openPath;

  const noteHandedBack = (projects: SignOutProject[]) => {
    for (const p of projects) handedBackIds.current.add(p.summary.id);
    setHandedBack((done) => [...done, ...projects]);
  };

  /** Stop here, with the dialog usable again. */
  const stop = (why: string | null) => {
    setPhase((now) => (now === 'checking' ? 'checkFailed' : now));
    setReleasing(false);
    setDoing(null);
    setError(why);
  };

  /** Keep on this computer: the save. A dialog it raised (a file another program
      changed) takes over, so the sign-out steps aside for it. */
  const saveOpen = async (): Promise<ExitSaveOutcome> => {
    const saved = openCurrent()
      ? await saveBeforeLeaving()
      : { ok: false as const, error: t('speleoExitPrompt.errors.projectChanged') };
    if (!saved.ok || !useProjectStore.getState().isDirty) return saved;
    return { ok: false, error: t('speleoExitPrompt.errors.saveFailed') };
  };

  /** `false`: the sign-out stopped, was cancelled, or handed over to another dialog. */
  const settleQuestions = async (chosen: Answer): Promise<boolean> => {
    const saving: { outcome: ExitSaveOutcome | null } = { outcome: null };
    const save = async () => {
      saving.outcome = await saveOpen();
      return saving.outcome.ok;
    };
    let go: boolean;
    if (committed.current === 'closing' || (committed.current === 'open' && chosen !== 'discard')) {
      go = chosen !== 'keep' || await save();
    } else {
      setAsking(true);
      go = await commit({
        openAnswered: chosen !== 'go',
        closesProject: chosen === 'discard',
        ...(chosen === 'keep' ? { save } : {}),
      }).finally(() => setAsking(false));
      if (go) committed.current = chosen === 'discard' ? 'closing' : 'open';
    }
    if (go) return true;
    const { outcome } = saving;
    if (outcome && !outcome.ok && !outcome.handedOff) {
      stop(`${t('speleoExitPrompt.signOut.keepFailed')} ${outcome.error}`);
    } else {
      settle(false);
    }
    return false;
  };

  /** Upload and disconnect: the normal upload, which hands the open project back. */
  const uploadOpen = async (project: SignOutProject): Promise<boolean> => {
    const result = await upload(message.trim(), openCurrent);
    if (result === 'released') {
      noteHandedBack([project]);
      return true;
    }
    if (result === 'diverged' || result === 'replaced') {
      // SpeleoDB moved on: the divergence dialog is the way through, so the
      // sign-out stops here and the user resolves it first. An upload that
      // landed on top of revisions another session pushed meanwhile (R3) stops
      // it too: the project's banner names them, and is read before signing out.
      settle(false);
      return false;
    }
    if (result === 'newer') {
      // It landed and the lock is back, so what was drawn meanwhile can only be
      // kept or discarded now.
      noteHandedBack([project]);
      setStep('choose');
    }
    stop(result === 'newer' ? t('speleoExitPrompt.errors.newerChanges') : null);
    return false;
  };

  /** Discard, confirmed: the open project only. The discarding close also hands its lock back. */
  const discardOpen = async (project: SignOutProject): Promise<boolean> => {
    let outcome: { ok: boolean; error?: string | undefined; warning?: string | undefined } = { ok: false };
    if (openCurrent()) {
      // Answered with the questions; the close would ask about them again.
      discardWorkspaceDrafts();
      try {
        const closed = await closeDiscardingLocal(await consent.given());
        outcome = closed.ok ? { ok: true, warning: closed.warning } : { ok: false, error: closed.error };
      } catch (e) {
        outcome = { ok: false, error: describeSpeleoError(e) };
      }
    }
    if (!outcome.ok) {
      consent.askAgain();
      setPhase('review');
      setStep('discard');
      stop(outcome.error || t('speleoExitPrompt.signOut.discardFailed', { name: project.summary.name }));
      return false;
    }
    // A close that happened but left something behind (the lock could not be
    // handed back, or the copy could not be removed and stays reserved) is said,
    // as the exit prompt says it, before the sign-out goes on: a lock left held
    // is never silent.
    if (outcome.warning) {
      useUIStore.getState().showToast(outcome.warning, TOAST_KEYS.SPELEODB_LOCK, 'warning');
    }
    void useProjectStore.getState().loadRecentProjects();
    return true;
  };

  /** The one-way work, in the order that loses least when a step fails: the upload,
      the locks, and the discard last. `false`: a step failed and says so. */
  const doWork = async (chosen: Answer, giveUpLocks: boolean): Promise<boolean> => {
    // Keep on this computer (decision 10: never discard-only): the copy keeps its
    // edits, its un-uploaded mark and its recents row, and its lock is handed back
    // with the others - the user's explicit choice standing in for the consent a
    // silent release never has.
    const handed = (p: SignOutProject) => handedBackIds.current.has(p.summary.id);
    if (chosen === 'upload' && open && !handed(open) && !await uploadOpen(open)) return false;
    const locks = [
      ...otherLocks,
      ...unclaimed.filter((p) => releaseAnyway.has(p.summary.id)),
      ...(chosen === 'keep' && open ? [open] : []),
    ].filter((p) => !handed(p));
    if (!giveUpLocks && locks.length > 0) {
      setReleasing(true);
      const left = await releaseSignOutLocks(locks);
      noteHandedBack(locks.filter((p) => !left.includes(p)));
      if (left.length > 0) {
        setFailed(left);
        setPhase('releaseFailed');
        stop(null);
        return false;
      }
      setReleasing(false);
    }
    return chosen !== 'discard' || !open || discardOpen(open);
  };

  /**
   * Do what was answered, then sign out. `giveUpLocks`: "Disconnect anyway", the
   * locks not handed back yet stay held.
   */
  const carryOut = async (chosen: Answer, { giveUpLocks = false } = {}) => {
    setAnswer(chosen);
    setDoing(chosen);
    setError(null);
    // The session this was asked about ended meanwhile (the server rejected its
    // token): there is no account left to act for.
    if (useSpeleoStore.getState().sessionGeneration !== sessionAsked) {
      settle(false);
      return;
    }
    try {
      if (await settleQuestions(chosen) && await doWork(chosen, giveUpLocks)) settle(true);
    } catch (e) {
      // Never a dialog left busy for good.
      stop(describeSpeleoError(e));
    }
  };

  const switching = kind === 'switch';
  const goLabel = switching ? t('speleoExitPrompt.signOut.switch') : t('speleoExitPrompt.signOut.signOut');
  const name = (p: SignOutProject) => p.summary.name || t('speleoExitPrompt.signOut.unnamed');
  const names = (projects: SignOutProject[]) => projects.map(name).join(', ');
  /** A button's label, or what it is doing while its answer is carried out. */
  const label = (of: Answer, idle: string) => doing !== of || asking ? idle
    : releasing ? t('speleoExitPrompt.signOut.releasingShort')
    : of === 'upload' ? t('speleoExitPrompt.uploading')
    : t('speleoExitPrompt.working');
  const back = () => { setError(null); setStep('choose'); };
  const cancelLabel = handedBack.length > 0 ? t('speleoExitPrompt.signOut.stayConnected') : t('common.actions.cancel');
  const choosing = phase === 'review' && step === 'choose';

  const title = phase === 'review' && step === 'discard'
    ? t('speleoExitPrompt.discardTitle')
    : switching ? t('speleoExitPrompt.signOut.switchTitle') : t('speleoExitPrompt.signOut.title');

  return (
    <>
      <DialogWrapper
        title={title}
        onClose={busy ? () => {} : () => settle(false)}
        size={open ? 'xl' : 'md'}
        data-testid="speleodb-signout-dialog"
      >
        <div className="space-y-4" data-phase={phase} data-step={step}>
          {phase === 'checking' && (
            <p role="status" className="text-sm text-text-secondary" data-testid="speleodb-signout-checking">
              {t('speleoExitPrompt.signOut.checking')}
            </p>
          )}

          {phase === 'checkFailed' && (
            <div className="space-y-2" data-testid="speleodb-signout-check-failed">
              <p className="text-sm font-medium text-text-primary">{t('speleoExitPrompt.signOut.checkFailedTitle')}</p>
              <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.checkFailedBody')}</p>
            </div>
          )}

          {choosing && survey && (
            <>
              {(open || otherLocks.length > 0 || others.length > 0) && (
                <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.intro')}</p>
              )}

              {open && (
                <p className="text-sm text-text-primary" data-testid="speleodb-signout-open">
                  {t('speleoExitPrompt.signOut.openProjectBody', { name: name(open) })}
                </p>
              )}

              {others.length > 0 && (
                <section className="space-y-1" data-testid="speleodb-signout-unuploaded">
                  <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.otherChangesBody')}</p>
                  <ul className="list-disc pl-5 text-sm text-text-primary">
                    {others.map((p) => (
                      <li key={p.summary.id} data-testid={`speleodb-signout-row-${p.summary.id}`}>{name(p)}</li>
                    ))}
                  </ul>
                </section>
              )}

              {otherLocks.length > 0 && (
                <section className="space-y-1" data-testid="speleodb-signout-releasable">
                  <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.willRelease')}</p>
                  <ul className="list-disc pl-5 text-sm text-text-primary">
                    {otherLocks.map((p) => <li key={p.summary.id}>{name(p)}</li>)}
                  </ul>
                </section>
              )}

              {unclaimed.length > 0 && (
                <section className="space-y-2" data-testid="speleodb-signout-held-unclaimed">
                  <p className="text-sm text-text-secondary">
                    {t('speleoExitPrompt.signOut.heldUnclaimedBody', { count: unclaimed.length })}
                  </p>
                  <ul className="space-y-1">
                    {unclaimed.map((p) => (
                      <li key={p.summary.id} className="flex items-center justify-between gap-3 text-sm text-text-primary"
                        data-testid={`speleodb-signout-unclaimed-${p.summary.id}`}>
                        <span className="min-w-0 break-words">{name(p)}</span>
                        <label className="flex shrink-0 items-center gap-2">
                          <input type="checkbox" className="rounded" disabled={busy}
                            checked={releaseAnyway.has(p.summary.id)}
                            onChange={(e) => {
                              const next = new Set(releaseAnyway);
                              if (e.target.checked) next.add(p.summary.id);
                              else next.delete(p.summary.id);
                              setReleaseAnyway(next);
                            }}
                            aria-label={t('speleodb.heldLocks.releaseOneAria', { name: name(p) })}
                            data-testid={`speleodb-signout-release-anyway-${p.summary.id}`} />
                          {t('speleodb.heldLocks.release')}
                        </label>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </>
          )}

          {phase === 'review' && step === 'upload' && (
            <SpeleoExitUploadFields message={message} onMessage={setMessage} disabled={busy}
              uploading={uploading} slow={slow} unwound={unwound} testIdPrefix="speleodb-signout" />
          )}

          {phase === 'review' && step === 'discard' && open && (
            <div className="space-y-2" data-testid="speleodb-signout-discard">
              <p className="text-sm font-medium text-text-primary" data-testid="speleodb-signout-open-discard-body">
                {t('speleoExitPrompt.signOut.discardBody', { name: name(open) })}
              </p>
              <ul className="list-disc pl-5 text-sm text-text-primary" data-testid="speleodb-signout-discard-lost">
                {unsaved && <li>{t('speleoExitPrompt.signOut.lostUnsaved')}</li>}
                {(unuploadedSaved || !unsaved) && <li>{t('speleoExitPrompt.signOut.lostUnuploaded')}</li>}
              </ul>
              <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.discardDetail')}</p>
              {others.length > 0 && <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.discardOthersKept')}</p>}
            </div>
          )}

          {phase === 'releaseFailed' && (
            <div className="space-y-2" data-testid="speleodb-signout-release-failed">
              <p className="text-sm font-medium text-text-primary">{t('speleoExitPrompt.signOut.releaseFailedTitle')}</p>
              <p className="text-sm text-text-secondary">{t('speleoExitPrompt.signOut.releaseFailedBody', { names: names(failed) })}</p>
              <p className="text-sm text-warning-text">{t('speleoExitPrompt.signOut.signOutAnywayHint')}</p>
            </div>
          )}

          {handedBack.length > 0 && !busy && (
            <p className="text-sm text-text-secondary" data-testid="speleodb-signout-handed-back">
              {t('speleoExitPrompt.signOut.handedBack', { names: names(handedBack) })}
            </p>
          )}

          {releasing && (
            <p role="status" className="text-sm text-text-secondary" data-testid="speleodb-signout-releasing">
              {t('speleoExitPrompt.signOut.releasing')}
            </p>
          )}

          {error && !pushFailure && (
            <p role="alert" className="text-sm text-error" data-testid="speleodb-signout-error">{error}</p>
          )}

          <div className="flex flex-wrap justify-end gap-2 pt-4 border-t border-border" data-testid="speleodb-signout-footer">
            {phase !== 'review' && (
              <>
                <Button onClick={() => settle(false)} disabled={busy} data-testid="speleodb-signout-cancel">
                  {cancelLabel}
                </Button>
                {(phase === 'checkFailed' || phase === 'releaseFailed') && (
                  <>
                    <Button onClick={() => void carryOut(answer, { giveUpLocks: true })} disabled={busy} data-testid="speleodb-signout-anyway">
                      {t('speleoExitPrompt.signOut.signOutAnyway')}
                    </Button>
                    <Button variant="primary" disabled={busy} data-testid="speleodb-signout-retry"
                      onClick={() => void (phase === 'checkFailed' ? recheck() : carryOut(answer))}>
                      {label(answer, t('speleoExitPrompt.signOut.retry'))}
                    </Button>
                  </>
                )}
              </>
            )}
            {choosing && (
              <>
                {/* The initial focus: never a row's Release anyway (sdbdemo2 issue 5). */}
                <Button onClick={() => settle(false)} disabled={busy} data-testid="speleodb-signout-cancel" data-autofocus>
                  {cancelLabel}
                </Button>
                {open ? (
                  <>
                    <Button variant="danger" onClick={() => { setError(null); setStep('discard'); }} disabled={busy}
                      data-testid="speleodb-signout-open-discard">
                      {t('speleoExitPrompt.signOut.discard')}
                    </Button>
                    <Button onClick={() => void carryOut('keep')} disabled={busy} data-testid="speleodb-signout-open-keep">
                      {label('keep', t('speleoExitPrompt.signOut.keepOpen'))}
                    </Button>
                    {canUpload && (
                      <Button variant="primary" onClick={() => { setError(null); setStep('upload'); }} disabled={busy}
                        data-testid="speleodb-signout-open-upload">
                        {switching ? t('speleoExitPrompt.signOut.uploadAndSwitch') : t('speleoExitPrompt.signOut.uploadAndSignOut')}
                      </Button>
                    )}
                  </>
                ) : (
                  <Button variant="primary" onClick={() => void carryOut('go')} disabled={busy}
                    data-testid="speleodb-signout-go">
                    {label('go', goLabel)}
                  </Button>
                )}
              </>
            )}
            {phase === 'review' && step === 'upload' && (
              <>
                <Button onClick={back} disabled={busy} data-testid="speleodb-signout-open-back">
                  {t('speleoExitPrompt.back')}
                </Button>
                <Button variant="primary" onClick={() => void carryOut('upload')}
                  disabled={busy || !message.trim() || commitMessageTooLong(message)}
                  data-testid="speleodb-signout-open-upload-confirm">
                  {label('upload', switching ? t('speleoExitPrompt.signOut.uploadAndSwitch') : t('speleoExitPrompt.signOut.uploadAndSignOut'))}
                </Button>
              </>
            )}
            {phase === 'review' && step === 'discard' && (
              <>
                <Button onClick={back} disabled={busy} data-testid="speleodb-signout-open-discard-back">
                  {t('speleoExitPrompt.back')}
                </Button>
                <Button variant="danger" onClick={() => void carryOut('discard')} disabled={busy}
                  data-testid="speleodb-signout-open-discard-confirm">
                  {label('discard', switching ? t('speleoExitPrompt.signOut.discardAndSwitch') : t('speleoExitPrompt.signOut.discardAndSignOut'))}
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogWrapper>
      <SpeleoExitUploadProgress uploading={uploading} slow={slow} testId="speleodb-signout-upload-progress" />
    </>
  );
}

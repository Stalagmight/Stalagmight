import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const doneMock = vi.hoisted(() => vi.fn());
const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/useSpeleoActions', () => ({ useSpeleoActions: () => ({ done: doneMock, busy: false }) }));
vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown, f?: string) => (e as { message?: string })?.message ?? f ?? 'error',
}));

import SpeleoSignOutDialog from './SpeleoSignOutDialog';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore, type SpeleoLinkState } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import { useSpeleoSignOut, type CommitSignOut, type SignOutProject, type SignOutSurvey } from '../../utils/speleoSignOut';
import type { SpeleoProjectSummary } from '../../types/ipc.generated';

const ME = 'diver@example.com';
const ok = { success: true, warnings: [], error: null, line_ids: [] };
const summary = (id: string): SpeleoProjectSummary => ({
  id, name: `Cave ${id}`, permission: 'READ_AND_WRITE', lock_holder: ME, type_tag: 'stalx', latest_commit_sha: null,
});
const entry = (id: string, holdsLock = true): SignOutProject => ({ summary: summary(id), holdsLock, claimedHere: true, lastEditAt: null });
const link = (o: Partial<SpeleoLinkState> = {}): SpeleoLinkState => ({
  permission: 'READ_AND_WRITE', editState: 'editing', lockHolder: ME, lockedByOther: false,
  hasUnpushedEdits: true, unwound: false, undoMode: 'full', remoteState: 'up_to_date',
  noAccess: false, serverError: null, ...o,
});

let closeProject: ReturnType<typeof vi.fn>;
let released: string[];
/** The questions still to ask, as `utils/accountChange` runs them: none here, so it only saves. */
let commit: ReturnType<typeof vi.fn<CommitSignOut>>;

/** Open the dialog the way `guardSpeleoSignOut` does; resolves with its answer. */
function show(survey: SignOutSurvey | null, kind: 'signOut' | 'switch' = 'signOut', error: string | null = null): Promise<boolean> {
  const answer = new Promise<boolean>((resolve) => {
    useSpeleoSignOut.setState({ request: { id: Math.random(), kind, survey, error, commit, settle: (go) => {
      useSpeleoSignOut.setState({ request: null });
      resolve(go);
    } } });
  });
  render(<SpeleoSignOutDialog />);
  return answer;
}

beforeEach(() => {
  released = [];
  commit = vi.fn<CommitSignOut>(async ({ save }) => !save || save());
  doneMock.mockReset().mockImplementation(async () => {
    useSpeleoStore.setState({ link: link({ editState: 'read-only', hasUnpushedEdits: false }) });
    return { kind: 'released' };
  });
  invokeIpcMock.mockReset().mockImplementation(async (command: string, args: { projectId: string }) => {
    if (command === 'speleodb_release_lock') released.push(args.projectId);
    if (command === 'speleodb_discard_cached_copy') return ok;
    if (command === 'speleodb_list_projects') return [];
    if (command === 'speleodb_local_project_states') return {};
    return null;
  });
  closeProject = vi.fn(async () => { useProjectStore.setState({ project: null }); return ok; });
  useProjectStore.setState({
    project: { name: 'Cave open', file_path: '/c/open/project.stalx' } as never,
    isDirty: false, closeProject, loadRecentProjects: vi.fn(async () => {}),
  } as never);
  useSpeleoStore.setState({
    session: { loggedIn: true, userEmail: ME, endpoint: 'https://sdb.example' },
    link: link(), remoteProjectId: 'open', banner: null,
  });
  useSpeleoSignOut.setState({ request: null });
  useUIStore.setState({ activeDialog: 'settings', dialogData: {} });
});

/**
 * The app's dialog layout (`UnsavedChangesDialog`): every button in the one footer
 * row, in order, and none anywhere else in the body (the header's X aside).
 */
function expectButtonsOnlyInFooter(expected: Array<[testId: string, label: string]>) {
  const dialog = screen.getByTestId('speleodb-signout-dialog');
  const footer = screen.getByTestId('speleodb-signout-footer');
  expect(footer).toHaveClass('flex', 'flex-wrap', 'justify-end', 'gap-2', 'pt-4', 'border-t', 'border-border');
  const inFooter = within(footer).getAllByRole('button');
  expect(inFooter.map((b) => [b.getAttribute('data-testid'), b.textContent])).toEqual(expected);
  const elsewhere = within(dialog).getAllByRole('button')
    .filter((b) => !footer.contains(b) && b.getAttribute('data-testid') !== 'speleodb-signout-dialog-close');
  expect(elsewhere).toEqual([]);
  expect(footer.nextElementSibling).toBeNull();
}

describe('SpeleoSignOutDialog', () => {
  it('nothing to answer: the locks to hand back are listed, with Cancel and Disconnect', async () => {
    const answer = show({ openProject: null, releasable: [entry('a'), entry('b')], unuploaded: [], heldUnclaimed: [] });
    expect(screen.getByTestId('speleodb-signout-releasable')).toHaveTextContent('Cave a');
    expectButtonsOnlyInFooter([['speleodb-signout-cancel', 'Cancel'], ['speleodb-signout-go', 'Disconnect']]);
    expect(screen.getByTestId('speleodb-signout-go')).toHaveAttribute('data-primary-action', '');
    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    expect(await answer).toBe(true);
    expect(released).toEqual(['a', 'b']);
  });

  // sdbdemo2 issue 5 (screenshots 27, 28): the account's lock that this run never
  // claimed, over a copy here, was listed as "every project you are editing" and
  // handed back behind a plain Disconnect. It is now said in the held-lock
  // prompt's words, with Release anyway per project, and Disconnect leaves it held.
  it('a lock this run never claimed is asked about the way the held-lock prompt does', async () => {
    const answer = show({
      openProject: null, releasable: [entry('mine')], unuploaded: [],
      heldUnclaimed: [{ ...entry('shared'), claimedHere: false }],
    });
    const section = screen.getByTestId('speleodb-signout-held-unclaimed');
    expect(section).toHaveTextContent('Stalagmight on this computer did not take it');
    expect(section).toHaveTextContent('another computer with this account');
    expect(section).toHaveTextContent('disconnecting leaves it held');
    expect(section).toHaveTextContent('Release anyway');
    expect(screen.getByRole('checkbox', { name: 'Release the write lock on Cave shared anyway' })).not.toBeChecked();
    expect(screen.getByTestId('speleodb-signout-releasable')).toHaveTextContent('Cave mine');
    expect(screen.getByTestId('speleodb-signout-releasable')).not.toHaveTextContent('Cave shared');
    // Cancel is the initial focus, never a row's Release anyway.
    expect(screen.getByTestId('speleodb-signout-cancel')).toHaveAttribute('data-autofocus');

    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    expect(await answer).toBe(true);
    expect(released).toEqual(['mine']);
  });

  // #840 S5: the button used to release at once, so Cancel after it came too late.
  it('Release anyway is part of the answer: nothing is sent until Disconnect', async () => {
    const answer = show({
      openProject: null, releasable: [], unuploaded: [],
      heldUnclaimed: [{ ...entry('shared'), claimedHere: false }, { ...entry('other'), claimedHere: false }],
    });
    // Nothing of this computer's to hand back: the "hands back every project" line is not said.
    expect(screen.getByTestId('speleodb-signout-dialog')).not.toHaveTextContent('hands back every project');
    await userEvent.click(screen.getByTestId('speleodb-signout-release-anyway-shared'));
    expect(screen.getByTestId('speleodb-signout-release-anyway-shared')).toBeChecked();
    expect(screen.getByTestId('speleodb-signout-release-anyway-other')).not.toBeChecked();
    expect(released).toEqual([]);
    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    expect(await answer).toBe(true);
    expect(released).toEqual(['shared']);
  });

  it('open project with changes: Cancel, Discard, Keep on this computer, Upload and disconnect, all in the footer', () => {
    void show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [entry('x')], heldUnclaimed: [] });
    expect(screen.getByTestId('speleodb-signout-open')).toHaveTextContent('"Cave open", the project you have open, has changes');
    expectButtonsOnlyInFooter([
      ['speleodb-signout-cancel', 'Cancel'],
      ['speleodb-signout-open-discard', 'Discard'],
      ['speleodb-signout-open-keep', 'Keep on this computer'],
      ['speleodb-signout-open-upload', 'Upload and disconnect'],
    ]);
    expect(screen.getByTestId('speleodb-signout-open-discard')).toHaveClass('bg-error');
    expect(screen.getByTestId('speleodb-signout-open-upload')).toHaveAttribute('data-primary-action', '');
    expect(screen.queryByTestId('speleodb-signout-go')).toBeNull();
  });

  it('an account switch says so on its buttons', () => {
    void show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] }, 'switch');
    expect(screen.getByText('Before you switch accounts')).toBeInTheDocument();
    expect(screen.getByTestId('speleodb-signout-open-upload')).toHaveTextContent('Upload and switch');
  });

  it('without the open project\'s lock there is no Upload; Keep and Discard remain', () => {
    useSpeleoStore.setState({ link: link({ editState: 'read-only' }) });
    void show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    expectButtonsOnlyInFooter([
      ['speleodb-signout-cancel', 'Cancel'],
      ['speleodb-signout-open-discard', 'Discard'],
      ['speleodb-signout-open-keep', 'Keep on this computer'],
    ]);
  });

  it('there is no "keep the lock" answer anywhere in a sign-out', () => {
    void show({ openProject: entry('open'), releasable: [], unuploaded: [entry('x')], heldUnclaimed: [] });
    expect(screen.queryByText(/keep the lock/i)).toBeNull();
  });

  it('other projects with changes are a plain list of names: kept on this computer, no buttons of their own', async () => {
    const answer = show({ openProject: null, releasable: [entry('a')], unuploaded: [entry('x'), entry('y', false)], heldUnclaimed: [] });
    const list = screen.getByTestId('speleodb-signout-unuploaded');
    expect(list).toHaveTextContent('The changes stay on this computer, and you can open and upload them after you connect again');
    expect(screen.getByTestId('speleodb-signout-row-x')).toHaveTextContent(/^Cave x$/);
    expect(screen.getByTestId('speleodb-signout-row-y')).toHaveTextContent(/^Cave y$/);
    expect(within(list).queryAllByRole('button')).toEqual([]);
    // The lock held on one of them is handed back with the clean ones, and listed so.
    const handBack = screen.getByTestId('speleodb-signout-releasable');
    expect(handBack).toHaveTextContent('Cave a');
    expect(handBack).toHaveTextContent('Cave x');
    expect(handBack).not.toHaveTextContent('Cave y');
    expectButtonsOnlyInFooter([['speleodb-signout-cancel', 'Cancel'], ['speleodb-signout-go', 'Disconnect']]);
    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    expect(await answer).toBe(true);
    expect(released).toEqual(['a', 'x']);
    // Never discarded from here, never opened.
    expect(invokeIpcMock).not.toHaveBeenCalledWith('speleodb_discard_cached_copy', expect.anything(), expect.anything());
    expect(closeProject).not.toHaveBeenCalled();
  });

  it('Upload and disconnect: the description step, then the normal upload, the other locks and the sign-out', async () => {
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    expectButtonsOnlyInFooter([
      ['speleodb-signout-open-back', 'Back'],
      ['speleodb-signout-open-upload-confirm', 'Upload and disconnect'],
    ]);
    const confirm = screen.getByTestId('speleodb-signout-open-upload-confirm');
    expect(confirm).toBeDisabled();
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'Surveyed the sump');
    await userEvent.click(confirm);
    expect(await answer).toBe(true);
    expect(doneMock).toHaveBeenCalledWith('Surveyed the sump', expect.anything());
    // The upload already handed the open project back; only the others are released.
    expect(released).toEqual(['a']);
  });

  it('Back from the upload step returns to the choices', async () => {
    void show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-back'));
    expect(screen.getByTestId('speleodb-signout-open-keep')).toBeVisible();
    expect(doneMock).not.toHaveBeenCalled();
  });

  it('a failed upload stays on the upload step with the failure on screen, and does not sign out', async () => {
    doneMock.mockImplementation(async () => {
      useSpeleoStore.getState().raisePushFailedBanner({ message: 'Synthetic offline', origin: 'done', pushMessage: 'm' });
      return null;
    });
    let settled: boolean | null = null;
    void show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] }).then((v) => { settled = v; });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    expect(await screen.findByTestId('speleodb-push-failure-inline')).toHaveTextContent('Synthetic offline');
    expect(screen.getByTestId('speleodb-signout-open-upload-confirm')).toBeEnabled();
    expect(settled).toBeNull();
    expect(released).toEqual([]);
  });

  it('a divergence cancels the sign-out so its own dialog can take over', async () => {
    doneMock.mockResolvedValue({ kind: 'divergence_needed' });
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    expect(await answer).toBe(false);
    expect(released).toEqual([]);
  });

  it('R3: an upload that replaced a revision pushed meanwhile stops the sign-out, so its banner is read', async () => {
    const replaced = {
      id: '0123456789abcdef0123456789abcdef01234567', parent_ids: [], author_email: 'diver@example.com',
      authored_date: null, message: 'Surveyed the sump',
    };
    doneMock.mockResolvedValue({ kind: 'released', replaced_revisions: [replaced] });
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    expect(await answer).toBe(false);
    expect(released).toEqual([]);
  });

  it('Discard: a "lost forever" step listing what is lost, then the discarding close and the sign-out', async () => {
    useProjectStore.setState({ isDirty: true });
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [entry('x')], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    expect(closeProject).not.toHaveBeenCalled();
    expect(screen.getByText('Are you sure?')).toBeInTheDocument();
    expect(screen.getByTestId('speleodb-signout-open-discard-body')).toHaveTextContent('Your changes to "Cave open" will be lost forever');
    const lost = screen.getByTestId('speleodb-signout-discard-lost');
    expect(lost).toHaveTextContent('the changes you have not saved yet');
    expect(lost).toHaveTextContent('the changes saved on this computer that are not on SpeleoDB');
    // It applies to the open project only.
    expect(screen.getByTestId('speleodb-signout-discard')).toHaveTextContent('Only this project is affected');
    expectButtonsOnlyInFooter([
      ['speleodb-signout-open-discard-back', 'Back'],
      ['speleodb-signout-open-discard-confirm', 'Discard and disconnect'],
    ]);
    expect(screen.getByTestId('speleodb-signout-open-discard-confirm')).toHaveClass('bg-error');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await answer).toBe(true);
    expect(closeProject).toHaveBeenCalledWith({ discardLocal: { expected: null } });
    expect(released).toEqual(['a', 'x']);
    expect(invokeIpcMock).not.toHaveBeenCalledWith('speleodb_discard_cached_copy', expect.anything(), expect.anything());
  });

  it.each([
    ['speleodb_discard_failed', 'Synthetic: the copy is still there, and the project stays reserved for you on SpeleoDB.'],
    ['delete_project_lock_release_failed', 'Synthetic: the SpeleoDB lock could not be handed back.'],
  ])('a discarding close that leaves the lock held (%s) says so, then signs out', async (code, message) => {
    const showToast = vi.fn();
    useUIStore.setState({ showToast: showToast as never });
    closeProject.mockImplementation(async () => {
      useProjectStore.setState({ project: null });
      return { ...ok, warnings: [{ code, message, severity: 'warning' }] };
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await answer).toBe(true);
    // The same surface and words as the exit prompt: the backend's warning, as a toast.
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(message, 'speleodb-lock', 'warning');
    expect(closeProject).toHaveBeenCalledWith({ discardLocal: { expected: null } });
    // The sign-out carries on: the other locks are handed back as before.
    expect(released).toEqual(['a']);
  });

  it('a clean discarding close shows no warning', async () => {
    const showToast = vi.fn();
    useUIStore.setState({ showToast: showToast as never });
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await answer).toBe(true);
    expect(showToast).not.toHaveBeenCalled();
  });

  it('Back from the discard step discards nothing', async () => {
    void show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-back'));
    expect(screen.getByTestId('speleodb-signout-open-discard')).toBeVisible();
    expect(closeProject).not.toHaveBeenCalled();
  });

  it('a discard that fails stays on the confirmation with the reason, and does not sign out', async () => {
    closeProject.mockResolvedValue({ ...ok, success: false, error: 'Synthetic close failure' });
    let settled: boolean | null = null;
    void show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] }).then((v) => { settled = v; });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent('Synthetic close failure');
    expect(screen.getByTestId('speleodb-signout-open-discard-confirm')).toBeEnabled();
    expect(settled).toBeNull();
  });

  // Decision 10: when the upload is not possible, the edits are never discard-only.
  it('Keep on this computer saves the open project locally, then hands every lock back and signs out', async () => {
    const saveProject = vi.fn(async () => { useProjectStore.setState({ isDirty: false }); return ok; });
    useProjectStore.setState({ isDirty: true, saveProject } as never);
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [entry('x'), entry('y', false)], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await answer).toBe(true);
    expect(saveProject).toHaveBeenCalledOnce();
    // Kept, not closed, discarded or uploaded.
    expect(closeProject).not.toHaveBeenCalled();
    expect(doneMock).not.toHaveBeenCalled();
    expect(invokeIpcMock).not.toHaveBeenCalledWith('speleodb_discard_cached_copy', expect.anything(), expect.anything());
    expect(released).toEqual(['a', 'x', 'open']);
  });

  it('Keep stays put when the local save fails, and says why', async () => {
    const saveProject = vi.fn(async () => ({ success: false, error: 'Synthetic disk failure' }));
    useProjectStore.setState({ isDirty: true, saveProject } as never);
    let settled: boolean | null = null;
    void show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] }).then((v) => { settled = v; });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent('could not be saved');
    expect(screen.getByTestId('speleodb-signout-open-keep')).toBeEnabled();
    expect(settled).toBeNull();
    expect(released).toEqual([]);
  });

  it('while an answer is carried out the whole row is disabled, and the pressed button says what it is doing', async () => {
    let finish!: () => void;
    invokeIpcMock.mockImplementation((command: string, args: { projectId: string }) => {
      if (command !== 'speleodb_release_lock') return Promise.resolve(null);
      return new Promise((resolve) => { finish = () => { released.push(args.projectId); resolve(null); }; });
    });
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await screen.findByTestId('speleodb-signout-releasing')).toBeVisible();
    expect(screen.getByTestId('speleodb-signout-open-keep')).toHaveTextContent('Handing back');
    for (const id of ['speleodb-signout-cancel', 'speleodb-signout-open-discard', 'speleodb-signout-open-keep', 'speleodb-signout-open-upload']) {
      expect(screen.getByTestId(id)).toBeDisabled();
    }
    await userEvent.keyboard('{Escape}');
    finish();
    expect(await answer).toBe(true);
  });

  it('a kept project whose hand-back fails gets Try again / Disconnect anyway in the same footer row', async () => {
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_release_lock') throw new Error('Synthetic offline');
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await screen.findByTestId('speleodb-signout-release-failed')).toHaveTextContent('Cave open');
    expectButtonsOnlyInFooter([
      ['speleodb-signout-cancel', 'Cancel'],
      ['speleodb-signout-anyway', 'Disconnect anyway'],
      ['speleodb-signout-retry', 'Try again'],
    ]);
    await userEvent.click(screen.getByTestId('speleodb-signout-anyway'));
    expect(await answer).toBe(true);
  });

  it('a release that fails is reported; Try again retries only what failed', async () => {
    let failB = true;
    invokeIpcMock.mockImplementation(async (command: string, args: { projectId: string }) => {
      if (command === 'speleodb_release_lock') {
        if (args.projectId === 'b' && failB) throw new Error('Synthetic offline');
        released.push(args.projectId);
      }
      return null;
    });
    const answer = show({ openProject: null, releasable: [entry('a'), entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    const failed = await screen.findByTestId('speleodb-signout-release-failed');
    expect(failed).toHaveTextContent('Cave b');
    expect(failed).not.toHaveTextContent('Cave a');
    expect(failed).toHaveTextContent('until you connect again');
    failB = false;
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await answer).toBe(true);
    expect(released).toEqual(['a', 'b']);
  });

  it('"Disconnect anyway" after a failed release goes ahead', async () => {
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_release_lock') throw new Error('Synthetic offline');
      return null;
    });
    const answer = show({ openProject: null, releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-go'));
    await screen.findByTestId('speleodb-signout-release-failed');
    await userEvent.click(screen.getByTestId('speleodb-signout-anyway'));
    expect(await answer).toBe(true);
  });

  it('when SpeleoDB could not be checked: Try again re-checks, and signs out if nothing is held', async () => {
    const answer = show(null);
    expect(screen.getByTestId('speleodb-signout-check-failed')).toBeVisible();
    expectButtonsOnlyInFooter([
      ['speleodb-signout-cancel', 'Cancel'],
      ['speleodb-signout-anyway', 'Disconnect anyway'],
      ['speleodb-signout-retry', 'Try again'],
    ]);
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await answer).toBe(true);
    expect(invokeIpcMock).toHaveBeenCalledWith('speleodb_list_projects', undefined, expect.anything());
  });

  // sdbdemo2 P3 (screenshot 26): the first failed check said only "SpeleoDB could
  // not be reached"; the cause appeared after Try again. It is there at once now.
  it('the first failed check says its cause at once', () => {
    void show(null, 'signOut', 'Could not connect to SpeleoDB at https://sdb.example.');
    expect(screen.getByTestId('speleodb-signout-check-failed')).toBeVisible();
    expect(screen.getByTestId('speleodb-signout-error'))
      .toHaveTextContent('Could not connect to SpeleoDB at https://sdb.example.');
  });

  // Demo item 4: a re-check that got no reply says why in the words every
  // read-only notice uses for that cause, naming the server, never the raw
  // diagnostic the backend keeps for the log.
  it('a re-check that got no reply is worded by its cause, not the raw diagnostic', async () => {
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_list_projects') {
        throw { message: 'Network error talking to SpeleoDB: error sending request', action: 'Retry', status: null,
          transport: 'Refused' };
      }
      return null;
    });
    void show(null);
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent(
      'Could not connect to SpeleoDB at https://sdb.example. Check your network connection, the server address, '
        + 'and whether the server is running.',
    );
    expect(screen.getByTestId('speleodb-signout-error')).not.toHaveTextContent(/network error/i);
  });

  it('Cancel aborts the sign-out and releases nothing', async () => {
    const answer = show({ openProject: null, releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] }, 'switch');
    expect(screen.getByTestId('speleodb-signout-go')).toHaveTextContent('Switch account');
    await userEvent.click(screen.getByTestId('speleodb-signout-cancel'));
    expect(await answer).toBe(false);
    expect(released).toEqual([]);
  });

  it('Escape cancels too', async () => {
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.keyboard('{Escape}');
    expect(await answer).toBe(false);
    expect(released).toEqual([]);
  });

  // #840 S5: every question that offers Cancel comes before the first one-way step.
  describe('collects the answer before acting', () => {
    const full = (): SignOutSurvey => ({
      openProject: entry('open'), releasable: [entry('a')], unuploaded: [entry('x')],
      heldUnclaimed: [{ ...entry('shared'), claimedHere: false }],
    });
    const nothingDone = () => {
      expect(released).toEqual([]);
      expect(doneMock).not.toHaveBeenCalled();
      expect(closeProject).not.toHaveBeenCalled();
    };
    const answers: Array<[string, { openAnswered: boolean; closesProject: boolean }, () => Promise<void>]> = [
      ['Keep', { openAnswered: true, closesProject: false }, async () => {
        await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
      }],
      ['Upload', { openAnswered: true, closesProject: false }, async () => {
        await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
        await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
        await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
      }],
      ['Discard', { openAnswered: true, closesProject: true }, async () => {
        await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
        await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
      }],
    ];

    it.each(answers)('%s: a Cancel in the last question leaves every lock and all work', async (_name, expected, press) => {
      commit.mockResolvedValue(false);
      const answer = show(full());
      await userEvent.click(screen.getByTestId('speleodb-signout-release-anyway-shared'));
      await press();
      expect(await answer).toBe(false);
      expect(commit).toHaveBeenCalledOnce();
      expect(commit).toHaveBeenCalledWith(expect.objectContaining(expected));
      nothingDone();
    });

    it.each(answers)('%s: nothing runs while the last question is still open', async (_name, _expected, press) => {
      let decide!: (go: boolean) => void;
      commit.mockImplementation(() => new Promise((resolve) => { decide = resolve; }));
      const answer = show(full());
      await press();
      nothingDone();
      expect(screen.getAllByRole('button').filter((b) => screen.getByTestId('speleodb-signout-footer').contains(b))
        .every((b) => (b as HTMLButtonElement).disabled)).toBe(true);
      decide(true);
      expect(await answer).toBe(true);
    });

    it('"Disconnect anyway" after a failed check still asks what is left', async () => {
      commit.mockResolvedValue(false);
      const answer = show(null);
      await userEvent.click(screen.getByTestId('speleodb-signout-anyway'));
      expect(await answer).toBe(false);
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ openAnswered: false }));
    });

    it('questions that throw leave the dialog usable, with the reason', async () => {
      commit.mockRejectedValueOnce(new Error('Synthetic question failure'));
      void show(full());
      await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
      expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent('Synthetic question failure');
      expect(screen.getByTestId('speleodb-signout-cancel')).toBeEnabled();
      nothingDone();
    });
  });

  it('a re-check whose questions throw does not leave the dialog busy for good', async () => {
    commit.mockRejectedValueOnce(new Error('Synthetic question failure'));
    void show(null);
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent('Synthetic question failure');
    expect(screen.getByTestId('speleodb-signout-cancel')).toBeEnabled();
  });

  it('a session that ended behind the dialog discards nothing for it', async () => {
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_release_lock') throw new Error('Synthetic offline');
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    const anyway = await screen.findByTestId('speleodb-signout-anyway');
    act(() => useSpeleoStore.setState((s) => ({ sessionGeneration: s.sessionGeneration + 1 })));
    await userEvent.click(anyway);
    expect(await answer).toBe(false);
    expect(closeProject).not.toHaveBeenCalled();
  });

  // The backend's own unsaved changes (`isDirty` false): Keep handed the lock back
  // over them and left them to a later question that offered Cancel.
  it('Keep saves changes only the backend knows of, before any lock goes back', async () => {
    const order: string[] = [];
    const saveProject = vi.fn(async () => { order.push('save'); return ok; });
    useProjectStore.setState({ isDirty: false, saveProject } as never);
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return true;
      if (command === 'speleodb_release_lock') order.push('release');
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await answer).toBe(true);
    expect(order).toEqual(['save', 'release']);
  });

  it('Keep steps aside for the save prompt when another program changed the file', async () => {
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog: openDialog as never });
    const saveProject = vi.fn(async () => ({ success: false, error: 'EXTERNALLY_MODIFIED: synthetic' }));
    useProjectStore.setState({ isDirty: true, saveProject } as never);
    const answer = show({ openProject: entry('open'), releasable: [entry('a')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await answer).toBe(false);
    expect(openDialog).toHaveBeenCalledWith('save-conflict', { error: 'EXTERNALLY_MODIFIED: synthetic' });
    expect(released).toEqual([]);
  });

  it('the discard runs last: a lock that cannot go back leaves the work, and staying keeps it', async () => {
    invokeIpcMock.mockImplementation(async (command: string, args: { projectId: string }) => {
      if (command !== 'speleodb_release_lock') return null;
      if (args.projectId === 'b') throw new Error('Synthetic offline');
      released.push(args.projectId);
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('a'), entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await screen.findByTestId('speleodb-signout-release-failed')).toHaveTextContent('Cave b');
    expect(closeProject).not.toHaveBeenCalled();
    // What cannot be taken back is said, and the way out no longer reads as an undo.
    expect(screen.getByTestId('speleodb-signout-handed-back')).toHaveTextContent('Cave a');
    expect(screen.getByTestId('speleodb-signout-cancel')).toHaveTextContent('Stay connected');
    await userEvent.click(screen.getByTestId('speleodb-signout-cancel'));
    expect(await answer).toBe(false);
    expect(closeProject).not.toHaveBeenCalled();
  });

  it('"Disconnect anyway" still carries out the confirmed discard', async () => {
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_release_lock') throw new Error('Synthetic offline');
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    await userEvent.click(await screen.findByTestId('speleodb-signout-anyway'));
    expect(await answer).toBe(true);
    expect(closeProject).toHaveBeenCalledOnce();
  });

  it('retrying another lock release keeps the original discard consent', async () => {
    const expected = { project_edits: '12' };
    let reads = 0;
    let fail = true;
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'speleodb_project_access_at') {
        reads += 1;
        return { release_context: expected };
      }
      if (command === 'speleodb_release_lock' && fail) throw new Error('Synthetic offline');
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    await screen.findByTestId('speleodb-signout-release-failed');
    expect(closeProject).not.toHaveBeenCalled();
    fail = false;
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await answer).toBe(true);
    expect(reads).toBe(1);
    expect(closeProject).toHaveBeenCalledWith({ discardLocal: { expected } });
  });

  it('a retry does each approved step once: one upload, one release per project, the questions once', async () => {
    let failB = true;
    invokeIpcMock.mockImplementation(async (command: string, args: { projectId: string }) => {
      if (command !== 'speleodb_release_lock') return null;
      if (args.projectId === 'b' && failB) throw new Error('Synthetic offline');
      released.push(args.projectId);
      return null;
    });
    const answer = show({ openProject: entry('open'), releasable: [entry('a'), entry('b')], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    await screen.findByTestId('speleodb-signout-release-failed');
    expect(screen.getByTestId('speleodb-signout-handed-back')).toHaveTextContent('Cave open, Cave a');
    failB = false;
    await userEvent.click(screen.getByTestId('speleodb-signout-retry'));
    expect(await answer).toBe(true);
    expect(doneMock).toHaveBeenCalledOnce();
    expect(released).toEqual(['a', 'b']);
    expect(commit).toHaveBeenCalledOnce();
  });

  it('after a failed upload, Discard asks again: it drops drafts the upload did not', async () => {
    doneMock.mockResolvedValue(null);
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    await vi.waitFor(() => expect(screen.getByTestId('speleodb-signout-open-back')).toBeEnabled());
    await userEvent.click(screen.getByTestId('speleodb-signout-open-back'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard'));
    await userEvent.click(screen.getByTestId('speleodb-signout-open-discard-confirm'));
    expect(await answer).toBe(true);
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenLastCalledWith(expect.objectContaining({ closesProject: true }));
  });

  it('edits made during the upload: back to the choices, without an Upload that has no lock', async () => {
    doneMock.mockImplementation(async () => {
      useSpeleoStore.setState({ link: link({ editState: 'read-only', hasUnpushedEdits: true }) });
      return { kind: 'released' };
    });
    const answer = show({ openProject: entry('open'), releasable: [], unuploaded: [], heldUnclaimed: [] });
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload'));
    await userEvent.type(screen.getByTestId('speleodb-signout-message'), 'm');
    await userEvent.click(screen.getByTestId('speleodb-signout-open-upload-confirm'));
    expect(await screen.findByTestId('speleodb-signout-error')).toHaveTextContent('more changes while uploading');
    expect(screen.queryByTestId('speleodb-signout-open-upload')).toBeNull();
    await userEvent.click(screen.getByTestId('speleodb-signout-open-keep'));
    expect(await answer).toBe(true);
    // The upload handed the open project back already.
    expect(released).toEqual([]);
  });
});

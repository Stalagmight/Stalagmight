/**
 * #840 S5: Cancel in a sign-out or an account switch must come before anything it
 * is meant to prevent. Driven through the real store action, survey, sign-out
 * dialog and question dialog, over a recorded IPC. Synthetic projects only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const invokeIpcMock = vi.hoisted(() => vi.fn());
const doneMock = vi.hoisted(() => vi.fn());
vi.mock('../ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown, f?: string) => (e as { message?: string })?.message ?? f ?? 'error',
}));
vi.mock('../../hooks/useSpeleoActions', () => ({ useSpeleoActions: () => ({ done: doneMock, busy: false }) }));

import ExitConfirmDialog from '../../components/Dialogs/ExitConfirmDialog';
import SpeleoSignOutDialog from '../../components/Dialogs/SpeleoSignOutDialog';
import { useAutoSave } from '../../hooks/useAutoSave';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore, type SpeleoLinkState } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import type { SpeleoLocalProjectState, SpeleoProjectSummary } from '../../types/ipc.generated';
import { useExitConfirm } from '../exitConfirm';
import { useSpeleoSignOut } from '../speleoSignOut';
import { captureUploadOwner, getUploadContinuation, setUploadContinuation } from '../uploadContinuation';

const ME = 'diver@example.com';
const ENDPOINT = 'https://sdb.example';
const PATH = '/synthetic/open/project.stalx';
const ok = { success: true, warnings: [], error: null, line_ids: [] };
const summary = (id: string): SpeleoProjectSummary => ({
  id, name: `Cave ${id}`, permission: 'READ_AND_WRITE', lock_holder: ME, type_tag: 'stalx', latest_commit_sha: null,
});
const localState = (o: Partial<SpeleoLocalProjectState> = {}): SpeleoLocalProjectState => ({
  has_local_copy: true, has_unpushed_edits: false, last_edit_at: null, is_open: false, state_unknown: false,
  lock_claimed_here: true, edits_on_other_server: false, ...o,
});
const link = (o: Partial<SpeleoLinkState> = {}): SpeleoLinkState => ({
  permission: 'READ_AND_WRITE', editState: 'editing', lockHolder: ME, lockedByOther: false,
  hasUnpushedEdits: false, unwound: false, undoMode: 'full', remoteState: 'up_to_date',
  noAccess: false, serverError: null, ...o,
});

/** Calls that change the server, the disk copy or the session, in order. */
let acts: string[];
let replies: Record<string, (args?: Record<string, unknown>) => unknown>;
let closeProject: ReturnType<typeof vi.fn>;
let saveProject: ReturnType<typeof vi.fn>;
const original = { speleo: useSpeleoStore.getState(), project: useProjectStore.getState(), ui: useUIStore.getState() };
const ACTS = new Set(['speleodb_release_lock', 'speleodb_logout', 'speleodb_login']);

beforeEach(() => {
  acts = [];
  replies = {
    speleodb_list_projects: () => [summary('open'), summary('a')],
    speleodb_local_project_states: () => ({ open: localState({ is_open: true }), a: localState() }),
    speleodb_login: () => ({ user_email: 'other@example.com', endpoint: ENDPOINT }),
    speleodb_check_login: () => ({ user_email: 'other@example.com', endpoint: ENDPOINT }),
    has_unsaved_changes: () => false,
  };
  doneMock.mockReset();
  invokeIpcMock.mockReset().mockImplementation(async (command: string, args?: { projectId?: string }) => {
    if (ACTS.has(command)) acts.push(args?.projectId ? `${command}:${args.projectId}` : command);
    return replies[command]?.(args) ?? null;
  });
  saveProject = vi.fn(async () => { acts.push('save'); useProjectStore.setState({ isDirty: false }); return ok; });
  closeProject = vi.fn(async (opts?: { discardLocal?: boolean }) => {
    acts.push(opts?.discardLocal ? 'discard' : 'close');
    useProjectStore.setState({ project: null, isDirty: false });
    return ok;
  });
  useProjectStore.setState({
    project: { name: 'Cave open', file_path: PATH, created_at: 'synthetic' } as never,
    isDirty: false, recentProjects: [], config: null, saveProject, closeProject,
    loadProject: vi.fn(async () => { acts.push('reopen'); return { success: true }; }),
    loadConfig: vi.fn(async () => {}), loadRecentProjects: vi.fn(async () => {}),
  } as never);
  useSpeleoStore.setState({
    session: { loggedIn: true, userEmail: ME, endpoint: ENDPOINT }, pendingAuth: null, busy: false,
    link: link(), remoteProjectId: 'open',
    refreshLinkStatus: vi.fn(async () => {}), scanLocksOnOpen: vi.fn(async () => {}),
  });
  useSpeleoSignOut.setState({ request: null });
  useExitConfirm.setState({ request: null });
  setUploadContinuation(null);
});
afterEach(() => {
  setUploadContinuation(null);
  useSpeleoStore.setState(original.speleo, true);
  useProjectStore.setState(original.project, true);
  useUIStore.setState(original.ui, true);
});

function start(kind: 'logout' | 'switch') {
  useSpeleoStore.getState().setPendingAuth(kind === 'logout'
    ? { kind: 'logout' }
    : { kind: 'login', email: 'other@example.com', password: '<your_password_here>', token: '', useToken: false });
  render(<><SpeleoSignOutDialog /><ExitConfirmDialog /></>);
  let result!: ReturnType<ReturnType<typeof useSpeleoStore.getState>['applyPendingAuth']>;
  act(() => { result = useSpeleoStore.getState().applyPendingAuth(ENDPOINT); });
  return result;
}
const press = async (id: string) => userEvent.click(await screen.findByTestId(id));
const parkDraft = () => setUploadContinuation(
  { path: PATH, message: 'Synthetic description', closeAfterSave: false }, captureUploadOwner());

describe('a cancelled question leaves the work, the locks and the drafts', () => {
  it('switch, a held project and an unsent draft: cancelling the drafts question releases nothing', async () => {
    useSpeleoStore.setState({ link: link({ hasUnpushedEdits: true }) });
    parkDraft();
    const result = start('switch');
    await press('speleodb-signout-open-keep');
    expect(await screen.findByTestId('exit-confirm-message')).toHaveTextContent('the description of your upload');
    expect(acts).toEqual([]);
    await press('exit-confirm-cancel');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(acts).toEqual([]);
    expect(getUploadContinuation(PATH)?.message).toBe('Synthetic description');
    expect(useSpeleoStore.getState().link?.editState).toBe('editing');
    expect(useSpeleoSignOut.getState()).toMatchObject({ request: null });
  });

  it.each(['logout', 'switch'] as const)('%s, changes only the backend tracks: cancelling releases nothing', async (kind) => {
    replies.has_unsaved_changes = () => true;
    const result = start(kind);
    await press('speleodb-signout-go');
    await press('exit-confirm-cancel');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(acts).toEqual([]);
  });

  it('sign-out, Discard with an unsent draft: the draft is asked about before the discard, once', async () => {
    useSpeleoStore.setState({ link: link({ hasUnpushedEdits: true }) });
    parkDraft();
    const result = start('logout');
    await press('speleodb-signout-open-discard');
    await press('speleodb-signout-open-discard-confirm');
    // A plain sign-out keeps the draft; closing the project does not.
    expect(await screen.findByTestId('exit-confirm-message')).toHaveTextContent('the description of your upload');
    expect(acts).toEqual([]);
    await press('exit-confirm-ok');
    expect(await result).toEqual({ ok: true });
    expect(acts).toEqual(['speleodb_release_lock:a', 'discard', 'speleodb_logout']);
  });

  it('offline "Disconnect anyway", then Cancel: still connected, nothing sent', async () => {
    replies.speleodb_list_projects = () => { throw new Error('Synthetic offline'); };
    useProjectStore.setState({ isDirty: true });
    const result = start('logout');
    await press('speleodb-signout-anyway');
    await press('exit-confirm-cancel');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(acts).toEqual([]);
    expect(useSpeleoStore.getState().session?.loggedIn).toBe(true);
  });

  it('staged settings that do not save stop the switch before any lock goes back', async () => {
    useSpeleoStore.getState().setPendingAuth({ kind: 'login', email: 'other@example.com', password: '<your_password_here>', token: '', useToken: false });
    render(<SpeleoSignOutDialog />);
    let result!: Promise<unknown>;
    act(() => { result = useSpeleoStore.getState().applyPendingAuth(ENDPOINT, false, { beforeApply: async () => false }); });
    await press('speleodb-signout-go');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(acts).toEqual([]);
  });
});

describe('the approved work runs once, in order', () => {
  it('unsaved changes saved, locks back, then the account', async () => {
    replies.has_unsaved_changes = () => true;
    const result = start('logout');
    await press('speleodb-signout-go');
    await press('exit-confirm-save');
    expect(await result).toEqual({ ok: true });
    expect(acts).toEqual(['save', 'speleodb_release_lock:open', 'speleodb_release_lock:a', 'speleodb_logout']);
  });

  it('unsaved changes discarded only after the locks, without asking for a release again', async () => {
    replies.has_unsaved_changes = () => true;
    const result = start('logout');
    await press('speleodb-signout-go');
    await press('exit-confirm-ok');
    expect(await result).toEqual({ ok: true });
    expect(acts).toEqual(['speleodb_release_lock:open', 'speleodb_release_lock:a', 'close', 'reopen', 'speleodb_logout']);
    expect(closeProject).toHaveBeenCalledWith(expect.objectContaining({ releaseLock: false }));
  });

  it('a save that conflicts yields to the save prompt: connected, locks kept', async () => {
    replies.has_unsaved_changes = () => true;
    saveProject.mockResolvedValue({ ...ok, success: false, error: 'EXTERNALLY_MODIFIED: synthetic' });
    const result = start('logout');
    await press('speleodb-signout-go');
    await press('exit-confirm-save');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(useUIStore.getState().activeDialog).toBe('save-conflict');
    expect(screen.queryByTestId('speleodb-signout-dialog')).toBeNull();
    expect(acts).toEqual([]);
  });

  it('unsaved changes that could not be dropped are an error, not a silent cancel', async () => {
    replies.has_unsaved_changes = () => true;
    closeProject.mockResolvedValue({ ...ok, success: false, error: 'Synthetic close failure' });
    const result = start('logout');
    await press('speleodb-signout-go');
    await press('exit-confirm-ok');
    expect(await result).toMatchObject({ ok: false, error: { message: 'Synthetic close failure' } });
    expect(acts).not.toContain('speleodb_logout');
    // The locks did go back: the shell is brought in line.
    expect(useSpeleoStore.getState().refreshLinkStatus).toHaveBeenCalled();
  });
});

describe('an account switch checks the new credentials first', () => {
  it('refused credentials ask nothing and release nothing', async () => {
    const refused = { message: 'Invalid credentials', action: 'ReLogin', status: 400 };
    replies.speleodb_check_login = () => { throw refused; };
    expect(await start('switch')).toEqual({ ok: false, error: refused });
    expect(screen.queryByTestId('speleodb-signout-dialog')).toBeNull();
    expect(acts).toEqual([]);
    expect(useSpeleoStore.getState().session?.userEmail).toBe(ME);
  });

  it('signed out with unsaved edits: refused credentials drop nothing', async () => {
    useSpeleoStore.setState({ session: null });
    useProjectStore.setState({ isDirty: true });
    replies.speleodb_check_login = () => { throw new Error('Synthetic refusal'); };
    expect(await start('switch')).toMatchObject({ ok: false, error: { message: 'Synthetic refusal' } });
    expect(useExitConfirm.getState().request).toBeNull();
    expect(acts).toEqual([]);
    expect(useProjectStore.getState().isDirty).toBe(true);
  });

  it('are not checked for a sign-out or a same-account recovery', async () => {
    replies.speleodb_list_projects = () => [];
    expect(await start('logout')).toEqual({ ok: true });
    useSpeleoStore.setState({ session: { loggedIn: true, userEmail: ME, endpoint: ENDPOINT } });
    useSpeleoStore.getState().setPendingAuth({ kind: 'login', email: ME, password: '<your_password_here>', token: '', useToken: false });
    expect(await useSpeleoStore.getState().applyPendingAuth(ENDPOINT)).toEqual({ ok: true });
    expect(invokeIpcMock.mock.calls.map((c) => c[0])).not.toContain('speleodb_check_login');
  });

  it('a login that still fails shows the locks as they are now', async () => {
    replies.speleodb_login = () => { throw new Error('Synthetic network loss'); };
    const result = start('switch');
    await press('speleodb-signout-go');
    expect(await result).toMatchObject({ ok: false, error: { message: 'Synthetic network loss' } });
    expect(useSpeleoStore.getState().refreshLinkStatus).toHaveBeenCalled();
    expect(useSpeleoStore.getState().scanLocksOnOpen).toHaveBeenCalled();
  });
});

describe('races', () => {
  it('autosave does not write the edits chosen to be discarded while a lock goes back', async () => {
    let land!: () => void;
    replies.speleodb_release_lock = () => new Promise((resolve) => { land = () => resolve(null); });
    replies.speleodb_list_projects = () => [summary('a')];
    useProjectStore.setState({ config: { general: { auto_save: true, auto_save_interval_seconds: 1 } } as never });
    useSpeleoStore.setState({ link: null, remoteProjectId: null });
    renderHook(() => useAutoSave());
    const result = start('logout');
    await screen.findByTestId('speleodb-signout-go');
    act(() => useProjectStore.setState({ isDirty: true }));
    await press('speleodb-signout-go');
    await press('exit-confirm-ok');
    await waitFor(() => expect(acts).toEqual(['speleodb_release_lock:a']));
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 1500); }); });
    expect(saveProject).not.toHaveBeenCalled();
    await act(async () => land());
    expect(await result).toEqual({ ok: true });
    expect(acts).toEqual(['speleodb_release_lock:a', 'close', 'reopen', 'speleodb_logout']);
  });

  it('a project that changed under the approved work is said, never a silent cancel', async () => {
    let land!: () => void;
    replies.has_unsaved_changes = () => true;
    replies.speleodb_release_lock = () => new Promise((resolve) => { land = () => resolve(null); });
    replies.speleodb_list_projects = () => [summary('a')];
    const result = start('logout');
    await press('speleodb-signout-go');
    await press('exit-confirm-ok');
    await waitFor(() => expect(land).toBeDefined());
    act(() => useProjectStore.setState({ project: { file_path: '/synthetic/else.stalx' } as never }));
    await act(async () => land());
    expect(await result).toMatchObject({ ok: false, error: { message: expect.stringContaining('account was not changed') } });
    expect(closeProject).not.toHaveBeenCalled();
  });

  it('a second request while the work runs is refused, and the first one finishes', async () => {
    let land!: () => void;
    replies.speleodb_release_lock = () => new Promise((resolve) => { land = () => resolve(null); });
    replies.speleodb_list_projects = () => [summary('a')];
    const first = start('logout');
    await press('speleodb-signout-go');
    await waitFor(() => expect(acts).toEqual(['speleodb_release_lock:a']));
    expect(await useSpeleoStore.getState().applyPendingAuth(ENDPOINT)).toEqual({ ok: false, cancelled: true });
    await act(async () => land());
    expect(await first).toEqual({ ok: true });
    expect(acts).toEqual(['speleodb_release_lock:a', 'speleodb_logout']);
  });

  it('a request superseded while SpeleoDB is asked raises no dialog over the newer one', async () => {
    let list!: (value: unknown) => void;
    replies.speleodb_list_projects = () => new Promise((resolve) => { list = resolve; });
    const first = start('logout');
    await waitFor(() => expect(list).toBeDefined());
    const answerFirst = list;
    replies.speleodb_list_projects = () => [summary('a')];
    const second = useSpeleoStore.getState().applyPendingAuth(ENDPOINT);
    await screen.findByTestId('speleodb-signout-go');
    const shown = useSpeleoSignOut.getState().request?.id;
    await act(async () => answerFirst([summary('a')]));
    expect(await first).toEqual({ ok: false, cancelled: true });
    expect(useSpeleoSignOut.getState().request?.id).toBe(shown);
    await press('speleodb-signout-cancel');
    expect(await second).toEqual({ ok: false, cancelled: true });
    expect(acts).toEqual([]);
  });

  it('staying connected after a partial hand-back re-reads the link and the badges', async () => {
    replies.speleodb_release_lock = (args) => {
      if (args?.projectId === 'a') throw new Error('Synthetic offline');
      return null;
    };
    const result = start('logout');
    await press('speleodb-signout-go');
    expect(await screen.findByTestId('speleodb-signout-handed-back')).toHaveTextContent('Cave open');
    // The open project's gate shut with its release; it must not still look editable.
    expect(useSpeleoStore.getState().link?.editState).toBe('read-only');
    await press('speleodb-signout-cancel');
    expect(await result).toEqual({ ok: false, cancelled: true });
    expect(useSpeleoStore.getState().refreshLinkStatus).toHaveBeenCalled();
    expect(useSpeleoStore.getState().scanLocksOnOpen).toHaveBeenCalled();
  });
});

it('un-uploaded work the frontend has not heard of yet still gets the open project\'s answer', async () => {
  replies.speleodb_local_project_states = () => ({ open: localState({ is_open: true, has_unpushed_edits: true }), a: localState() });
  const result = start('logout');
  expect(await screen.findByTestId('speleodb-signout-open-upload')).toBeEnabled();
  await press('speleodb-signout-cancel');
  await result;
  expect(acts).toEqual([]);
});

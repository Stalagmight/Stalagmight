/**
 * #840 S6: what an account or server change leaves in the store.
 *
 * Everything SpeleoDB answered (permission, lock, people, listing, held locks,
 * notices) belongs to one account on one server. Another account signing in starts
 * with none of it, whichever way it arrives; the same account signing in again keeps
 * it. A late answer for the previous account changes nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/speleoSignOut', () => ({ guardSpeleoSignOut: vi.fn(
  async (_kind: string, commit: (a: { openAnswered: boolean }) => Promise<boolean>) => commit({ openAnswered: false })) }));
const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown, fallback?: string) => (e as { message?: string })?.message ?? fallback ?? 'error',
}));

import { sameSpeleoAccount, useSpeleoStore, type SpeleoLinkState } from '../speleoStore';
import { useProjectStore } from '../projectStore';
import { useSpeleoReadOnlyNotice } from '../../utils/autoAcquireSpeleoLock';
import type { SpeleoLinkStatus, SpeleoProjectSummary } from '../../types/ipc.generated';

const SERVER = 'https://speleodb.example';
const FIRST = { user_email: 'first@example.com', endpoint: SERVER };
const SECOND = { user_email: 'second@example.com', endpoint: SERVER };
const PATH = '/synthetic/cave.stalx';

const store = () => useSpeleoStore.getState();
const initial = useSpeleoStore.getState();

const EDITING: SpeleoLinkState = {
  permission: 'ADMIN', editState: 'editing', lockHolder: FIRST.user_email, lockedByOther: false,
  hasUnpushedEdits: true, unwound: true, undoMode: 'full', remoteState: 'up_to_date',
  noAccess: false, serverError: null,
};

const status = (over: Partial<SpeleoLinkStatus> = {}): SpeleoLinkStatus => ({
  is_remote: true, edit_enabled: false, has_unpushed_edits: true, unwound: true, permission: 'READ_ONLY',
  lock_holder: null, remote_state: 'up_to_date', access_denied: false, server_error: null,
  undo_mode: 'full', project_id: 'p-1', ...over,
});

const summary = (id: string, holder: string | null): SpeleoProjectSummary => ({
  id, name: `Cave ${id}`, permission: 'ADMIN', lock_holder: holder, type_tag: 'STALAGMIGHT',
  latest_commit_sha: null,
});

/** Every slot filled with something the first account was told. */
function firstIsEditing() {
  useSpeleoStore.setState({
    session: { loggedIn: true, userEmail: FIRST.user_email, endpoint: SERVER },
    projectLinkKind: 'remote', linkPath: PATH, remoteProjectId: 'p-1', link: EDITING,
    divergence: 'push', banner: { kind: 'push_failed', message: 'x', origin: 'push', pushMessage: 'mine' },
    replacedRevisions: [{ id: 'a', parent_ids: [], author_email: FIRST.user_email, authored_date: null, message: null }],
    remoteLocks: { 'p-1': FIRST.user_email }, remoteProjects: { 'p-1': 'Cave p-1' },
    remoteSummaries: { 'p-1': summary('p-1', FIRST.user_email) },
    heldLocks: [{ projectId: 'p-2', projectName: 'Cave p-2' }], heldLockPromptOpen: true,
  });
}

function expectNothingInherited() {
  expect(store()).toMatchObject({
    divergence: null, banner: null, replacedRevisions: null,
    remoteLocks: {}, remoteProjects: {}, remoteSummaries: {}, heldLocks: null, heldLockPromptOpen: false,
  });
  expect(store().link).toEqual({
    permission: null, editState: 'read-only', lockHolder: null, lockedByOther: false,
    remoteState: 'unknown', noAccess: false, serverError: null,
    // The file's own facts: whoever is signed in, this work is not on the server.
    hasUnpushedEdits: true, unwound: true, undoMode: 'full',
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, no) => { resolve = ok; reject = no; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  invokeIpcMock.mockReset();
  invokeIpcMock.mockResolvedValue(null);
  useSpeleoStore.setState(initial, true);
  useSpeleoReadOnlyNotice.setState({ notice: null });
  useProjectStore.setState({
    project: { file_path: PATH } as never, isDirty: false, config: null,
    loadConfig: vi.fn(async () => {}), loadRecentProjects: vi.fn(async () => {}),
  });
});

describe('another account signs in', () => {
  beforeEach(firstIsEditing);

  it('over the live session: nothing of the first account is left', () => {
    const generation = store().sessionGeneration;
    store().setSessionFromLogin(SECOND);
    expectNothingInherited();
    expect(store().sessionGeneration).toBe(generation + 1);
    // Still the same project on the same server.
    expect(store().remoteProjectId).toBe('p-1');
  });

  it('after a sign-out: the permission tier kept for the first account goes too', () => {
    store().clearSession();
    expect(store().link?.permission).toBe('ADMIN');
    store().setSessionFromLogin(SECOND);
    expectNothingInherited();
  });

  it('with the first account never heard of: unknown is not the same account', () => {
    useSpeleoStore.setState({ session: null, lastAccount: null });
    store().setSessionFromLogin(SECOND);
    expectNothingInherited();
  });

  it('the same email on another server is another account, and the project id is not its', () => {
    store().setSessionFromLogin({ user_email: FIRST.user_email, endpoint: 'https://other.example' });
    expectNothingInherited();
    expect(store().remoteProjectId).toBeNull();
  });

  it('a first reply that omits the permission does not bring the old one back', () => {
    store().setSessionFromLogin(SECOND);
    store().seedFromStatus(status({ permission: null, remote_state: 'unknown' }));
    expect(store().link?.permission).toBeNull();
  });

  it('is not told it lost the first account\'s lock', async () => {
    store().setSessionFromLogin(SECOND);
    invokeIpcMock.mockResolvedValue(status({ permission: 'READ_AND_WRITE' }));
    await store().refreshLinkStatus();
    expect(useSpeleoReadOnlyNotice.getState().notice).toBeNull();
    expect(store().link?.permission).toBe('READ_AND_WRITE');
  });
});

describe('the same account signs in again', () => {
  it.each([
    ['over the live session', FIRST],
    ['with its email and server spelled differently', { user_email: 'First@Example.com', endpoint: 'https://SpeleoDB.example:443/' }],
  ])('%s: keeps what it was told, but not the edit session the backend ended', (_label, login) => {
    firstIsEditing();
    const before = store();
    store().setSessionFromLogin(login);
    expect(store().link).toEqual({ ...EDITING, editState: 'read-only' });
    for (const key of ['banner', 'divergence', 'remoteLocks', 'remoteSummaries', 'heldLocks', 'remoteProjectId'] as const) {
      expect(store()[key]).toBe(before[key]);
    }
  });

  it('after a dropped session: its permission tier is still there while offline', () => {
    firstIsEditing();
    store().clearSession();
    store().setSessionFromLogin(FIRST);
    store().seedFromStatus(status({ permission: null, remote_state: 'unknown' }));
    expect(store().link?.permission).toBe('ADMIN');
  });

  it('still hears that its lock went to somebody else meanwhile', async () => {
    firstIsEditing();
    store().setSessionFromLogin(FIRST);
    invokeIpcMock.mockResolvedValue(status({ permission: 'ADMIN', lock_holder: 'third@example.com' }));
    await store().refreshLinkStatus();
    expect(useSpeleoReadOnlyNotice.getState().notice).toMatchObject({ kind: 'lockLost' });
  });
});

describe('a session read that finds another account (settings re-read from disk)', () => {
  const reads = (session: unknown) => invokeIpcMock.mockImplementation(async (command: string) => {
    if (command === 'speleodb_session') return session;
    if (command === 'speleodb_list_projects') return [summary('p-1', null)];
    if (command === 'speleodb_link_status') return status();
    return null;
  });

  it('changes accounts like a login does, and reads the new one\'s state', async () => {
    firstIsEditing();
    reads({ logged_in: true, ...SECOND });
    const generation = store().sessionGeneration;
    const pending = store().refreshSession();
    await pending;
    expect(store().session?.userEmail).toBe(SECOND.user_email);
    expect(store().sessionGeneration).toBe(generation + 1);
    await vi.waitFor(() => {
      expect(store().link?.permission).toBe('READ_ONLY');
      expect(store().remoteLocks).toEqual({ 'p-1': null });
    });
    expect(store().heldLocks).toBeNull();
  });

  it('a read of the account already signed in changes nothing and asks nothing', async () => {
    firstIsEditing();
    reads({ logged_in: true, ...FIRST });
    const before = store();
    await store().refreshSession();
    expect(store().link).toBe(before.link);
    expect(store().sessionGeneration).toBe(before.sessionGeneration);
    expect(invokeIpcMock.mock.calls.map(([c]) => c)).toEqual(['speleodb_session']);
  });

  it('the first account of the run adopts what is on screen: it was read with its token', async () => {
    useSpeleoStore.setState({ link: EDITING, projectLinkKind: 'remote', remoteProjectId: 'p-1' });
    reads({ logged_in: true, ...FIRST });
    await store().refreshSession();
    expect(store().link).toBe(EDITING);
    expect(store().lastAccount).toEqual({ email: FIRST.user_email, endpoint: SERVER });
  });
});

describe('a late answer for the previous account', () => {
  it('a status, a listing and a release change nothing of the new one', async () => {
    firstIsEditing();
    const late: Record<string, ReturnType<typeof deferred<unknown>>> = {
      speleodb_link_status: deferred(), speleodb_list_projects: deferred(), speleodb_release_lock: deferred(),
    };
    invokeIpcMock.mockImplementation((command: string) => late[command]?.promise ?? Promise.resolve(null));
    const calls = [store().refreshLinkStatus(), store().scanLocksOnOpen({ prompt: true }), store().releaseLock('p-1')];
    store().setSessionFromLogin(SECOND);
    useSpeleoStore.setState((s) => ({
      link: { ...s.link!, permission: 'READ_AND_WRITE', editState: 'editing', lockHolder: SECOND.user_email },
      remoteLocks: { 'p-1': SECOND.user_email }, heldLocks: [{ projectId: 'p-1', projectName: 'Cave p-1' }],
    }));
    const now = store();
    late.speleodb_link_status!.resolve(status({ permission: 'ADMIN', edit_enabled: true }));
    late.speleodb_list_projects!.resolve([summary('p-1', FIRST.user_email), summary('p-9', null)]);
    late.speleodb_release_lock!.resolve(null);
    await Promise.all(calls);
    for (const key of ['link', 'remoteLocks', 'remoteSummaries', 'heldLocks', 'heldLockPromptOpen'] as const) {
      expect(store()[key]).toBe(now[key]);
    }
  });
});

it('a release that fails after the switch is not the new account\'s error', async () => {
  firstIsEditing();
  const release = deferred<unknown>();
  invokeIpcMock.mockImplementation((command: string) =>
    (command === 'speleodb_release_lock' ? release.promise : Promise.resolve(null)));
  const pending = store().releaseLock('p-1');
  store().setSessionFromLogin(SECOND);
  release.reject(new Error('late'));
  await expect(pending).resolves.toBeUndefined();
});

describe('a login whose session moved while it was out', () => {
  const stage = () => store().setPendingAuth({
    kind: 'login', email: SECOND.user_email, password: '[password]', token: '', useToken: false,
  });

  it.each([
    ['the backend confirms it: signed in', SECOND, { ok: true }, SECOND.user_email],
    ['the backend does not: cancelled', null, { ok: false, cancelled: true }, undefined],
  ])('%s', async (_label, confirmed, outcome, email) => {
    firstIsEditing();
    const login = deferred<unknown>();
    invokeIpcMock.mockImplementation((command: string) => {
      if (command === 'speleodb_login') return login.promise;
      if (command === 'speleodb_session') {
        return Promise.resolve(confirmed ? { logged_in: true, ...confirmed } : { logged_in: false, user_email: null, endpoint: null });
      }
      return Promise.resolve(command === 'speleodb_list_projects' ? [] : null);
    });
    stage();
    const pending = store().applyPendingAuth(SERVER);
    await vi.waitFor(() => expect(invokeIpcMock.mock.calls.some(([c]) => c === 'speleodb_login')).toBe(true));
    // The first account's late "sign in again" ends its session here.
    store().clearSession();
    login.resolve(SECOND);
    expect(await pending).toEqual(outcome);
    expect(store().session?.userEmail ?? undefined).toBe(email);
    expectNothingOfFirst();
  });

  function expectNothingOfFirst() {
    expect(store().link?.editState).toBe('read-only');
    expect(store().link?.lockHolder).toBeNull();
    expect(store().remoteSummaries).toEqual({});
  }
});

describe('a listing that answers while the project status never did', () => {
  const listing = () => invokeIpcMock.mockImplementation(async (command: string) => {
    if (command === 'speleodb_list_projects') return [summary('p-1', null)];
    if (command === 'speleodb_link_status') return status();
    return null;
  });
  const statusReads = () => invokeIpcMock.mock.calls.filter(([c]) => c === 'speleodb_link_status').length;

  it('asks for the status again', async () => {
    firstIsEditing();
    store().setSessionFromLogin(SECOND);
    listing();
    await store().scanLocksOnOpen();
    await vi.waitFor(() => expect(store().link?.permission).toBe('READ_ONLY'));
    expect(statusReads()).toBe(1);
    await store().scanLocksOnOpen();
    expect(statusReads()).toBe(1);
  });

  it('asks again too when the listing came first and the status then failed', async () => {
    firstIsEditing();
    store().setSessionFromLogin(SECOND);
    const first = deferred<unknown>();
    let reads = 0;
    invokeIpcMock.mockImplementation((command: string) => {
      if (command === 'speleodb_list_projects') return Promise.resolve([summary('p-1', null)]);
      if (command === 'speleodb_link_status') return ++reads === 1 ? first.promise : Promise.resolve(status());
      return Promise.resolve(null);
    });
    const pending = store().refreshLinkStatus();
    await store().scanLocksOnOpen();
    expect(reads).toBe(1);
    first.resolve(status({ permission: null, remote_state: 'unknown' }));
    await pending;
    await vi.waitFor(() => expect(store().link?.permission).toBe('READ_ONLY'));
    expect(reads).toBe(2);
  });

  it('does not keep asking a server that never answers the status', async () => {
    firstIsEditing();
    store().setSessionFromLogin(SECOND);
    invokeIpcMock.mockImplementation(async (command: string) => (command === 'speleodb_list_projects'
      ? [summary('p-1', null)] : status({ permission: null, remote_state: 'unknown' })));
    await store().scanLocksOnOpen();
    await vi.waitFor(() => expect(store().statusRefreshCount).toBe(0));
    expect(statusReads()).toBe(1);
  });

  it.each([
    ['refused', { noAccess: true }],
    ['answered with an error', { serverError: { message: 'gone', action: 'Fatal', status: 404 } as never }],
  ])('leaves a status that was %s alone', async (_label, over) => {
    firstIsEditing();
    store().setSessionFromLogin(SECOND);
    useSpeleoStore.setState((s) => ({ link: { ...s.link!, ...over } }));
    listing();
    await store().scanLocksOnOpen();
    expect(statusReads()).toBe(0);
  });
});

it('sameSpeleoAccount needs both halves known and matching', () => {
  const a = { email: 'a@x.org', endpoint: SERVER };
  expect(sameSpeleoAccount(a, { email: ' A@X.org ', endpoint: `${SERVER}/` })).toBe(true);
  expect(sameSpeleoAccount(a, { ...a, email: 'b@x.org' })).toBe(false);
  expect(sameSpeleoAccount(a, { ...a, endpoint: 'http://speleodb.example' })).toBe(false);
  expect(sameSpeleoAccount(a, null)).toBe(false);
  expect(sameSpeleoAccount({ email: null, endpoint: SERVER }, { email: null, endpoint: SERVER })).toBe(false);
});

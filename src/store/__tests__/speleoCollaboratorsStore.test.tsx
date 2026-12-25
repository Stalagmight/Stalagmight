/**
 * The linked SpeleoDB project's collaborators: fetched in the background only
 * for a linked project with a signed-in account, once per (server, account,
 * project), never blocking anything, and silent when the fetch fails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

import {
  RETRY_AFTER_MS,
  collaboratorPerson,
  useCollaboratorsSync,
  useLinkedCollaborators,
  useSpeleoCollaboratorsStore,
} from '../speleoCollaboratorsStore';
import { useSpeleoStore } from '../speleoStore';

const calls = () => invokeIpcMock.mock.calls.filter(([cmd]) => cmd === 'speleodb_project_collaborators');

function useBoth() {
  useCollaboratorsSync();
  return useLinkedCollaborators();
}

function linked(
  projectId: string | null,
  loggedIn = true,
  userEmail = 'me@caves.example',
  endpoint = 'https://speleodb.internal',
) {
  useSpeleoStore.setState({
    projectLinkKind: projectId ? 'remote' : 'local',
    remoteProjectId: projectId,
    session: { loggedIn, userEmail, endpoint },
  });
}

beforeEach(() => {
  invokeIpcMock.mockReset();
  invokeIpcMock.mockResolvedValue([
    { name: 'Ann Diver', email: 'ann@caves.example', level: 'READ_AND_WRITE' },
    { name: null, email: 'quiet@caves.example', level: 'READ_ONLY' },
  ]);
  useSpeleoCollaboratorsStore.getState().reset();
});

describe('collaborator suggestions', () => {
  it('fetches once for a linked project with a signed-in account', async () => {
    linked('p-1');
    const { result, rerender } = renderHook(() => useBoth());
    expect(result.current).toEqual([]); // nothing waits for it
    await waitFor(() => expect(result.current).toHaveLength(2));
    expect(calls()).toEqual([['speleodb_project_collaborators', { projectId: 'p-1' }, expect.anything()]]);
    rerender();
    renderHook(() => useBoth());
    expect(calls()).toHaveLength(1);
  });

  it('names a collaborator with no known name by their email local part, never the address', () => {
    // The NAME reaches lines.surveyor and the TML / JSON exports, which must
    // not carry an email.
    expect(collaboratorPerson({ name: null, email: ' quiet@caves.example ', level: 'READ_ONLY' })).toEqual({
      name: 'quiet',
      email: 'quiet@caves.example',
    });
    expect(collaboratorPerson({ name: '  ', email: 'a.b@x.org', level: 'ADMIN' }).name).toBe('a.b');
    expect(collaboratorPerson({ name: 'Ann Smith', email: 'ann@x.org', level: 'ADMIN' }).name).toBe('Ann Smith');
  });

  it('never asks for a local project or while signed out', () => {
    linked(null);
    renderHook(() => useBoth());
    linked('p-1', false);
    renderHook(() => useBoth());
    expect(calls()).toHaveLength(0);
  });

  it('asks again for another account or project', async () => {
    linked('p-1');
    const { result } = renderHook(() => useBoth());
    await waitFor(() => expect(result.current).toHaveLength(2));
    act(() => linked('p-1', true, 'other@caves.example'));
    await waitFor(() => expect(calls()).toHaveLength(2));
    act(() => linked('p-2', true, 'other@caves.example'));
    await waitFor(() => expect(calls()).toHaveLength(3));
  });

  it('asks once for one server spelled two ways, and again for another server', async () => {
    linked('p-1');
    const { result } = renderHook(() => useBoth());
    await waitFor(() => expect(result.current).toHaveLength(2));
    act(() => linked('p-1', true, undefined, 'https://SpeleoDB.internal:443/'));
    expect(result.current).toHaveLength(2);
    expect(calls()).toHaveLength(1);
    act(() => linked('p-1', true, undefined, 'https://speleodb.internal:8443'));
    await waitFor(() => expect(calls()).toHaveLength(2));
  });

  it('a failed fetch leaves no suggestions, no retry loop and no error', async () => {
    invokeIpcMock.mockRejectedValue(new Error('offline'));
    linked('p-9');
    const { result, rerender } = renderHook(() => useBoth());
    await waitFor(() => expect(useSpeleoCollaboratorsStore.getState().entries).not.toEqual({}));
    await waitFor(() =>
      expect(Object.values(useSpeleoCollaboratorsStore.getState().entries)[0]).toMatchObject({ status: 'failed' }),
    );
    rerender();
    expect(result.current).toEqual([]);
    expect(calls()).toHaveLength(1);
  });

  it('tries a failed fetch again after the back-off, not before', async () => {
    vi.useFakeTimers();
    try {
      invokeIpcMock.mockRejectedValueOnce(new Error('offline'));
      linked('p-9');
      const { result } = renderHook(() => useBoth());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(Object.values(useSpeleoCollaboratorsStore.getState().entries)[0]).toMatchObject({ status: 'failed' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RETRY_AFTER_MS - 1_000);
      });
      expect(calls()).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(calls()).toHaveLength(2);
      expect(result.current).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops a reply to a request made before a reset (a sign-out)', async () => {
    let answer: (list: unknown) => void = () => {};
    invokeIpcMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    useSpeleoCollaboratorsStore.getState().ensure('k', 'p-1');
    expect(useSpeleoCollaboratorsStore.getState().entries).toEqual({ k: { status: 'loading' } });
    useSpeleoCollaboratorsStore.getState().reset();
    await act(async () => {
      answer([{ name: 'Late', email: 'late@caves.example', level: 'ADMIN' }]);
    });
    expect(useSpeleoCollaboratorsStore.getState().entries).toEqual({});
  });

  // #840 S6: the sign-out and the next sign-in can land in one render, so an effect
  // on "signed in" never saw the change.
  it.each([
    ['another account', { userEmail: 'other@caves.example', endpoint: 'https://speleodb.internal' }],
    ['the same email on another server', { userEmail: 'me@caves.example', endpoint: 'https://other.internal' }],
  ])('%s forgets them, and a late listing for the first', async (_label, next) => {
    linked('p-1');
    const { result } = renderHook(() => useBoth());
    await waitFor(() => expect(result.current).toHaveLength(2));
    let answer: (list: unknown) => void = () => {};
    invokeIpcMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    act(() => linked('p-2'));
    invokeIpcMock.mockReturnValue(new Promise(() => {}));
    act(() => {
      useSpeleoStore.setState({ session: null });
      useSpeleoStore.setState({ session: { loggedIn: true, ...next } });
    });
    expect(result.current).toEqual([]);
    await act(async () => {
      answer([{ name: 'Late', email: 'late@caves.example', level: 'ADMIN' }]);
    });
    const entries = Object.entries(useSpeleoCollaboratorsStore.getState().entries);
    expect(entries.map(([key, entry]) => [key.startsWith(next.endpoint) && key.includes(next.userEmail), entry.status]))
      .toEqual([[true, 'loading']]);
  });

  it('the same account signing in again keeps them', async () => {
    linked('p-1');
    const { result } = renderHook(() => useBoth());
    await waitFor(() => expect(result.current).toHaveLength(2));
    act(() => linked('p-1', true, 'ME@caves.example'));
    expect(result.current).toHaveLength(2);
    expect(calls()).toHaveLength(1);
  });

  it('signing out forgets the collaborators', async () => {
    linked('p-1');
    const { result } = renderHook(() => useBoth());
    await waitFor(() => expect(result.current).toHaveLength(2));
    act(() => linked('p-1', false));
    expect(useSpeleoCollaboratorsStore.getState().entries).toEqual({});
  });
});

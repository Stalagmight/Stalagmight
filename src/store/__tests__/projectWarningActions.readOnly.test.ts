/**
 * Ignoring and un-ignoring a validation warning are persisted survey edits, so
 * both must check the active edit restriction at invocation time (Closures
 * Computed View, Plan and Export modes, read-only newer-format files, and
 * read-only linked SpeleoDB sessions) AND route backend refusals through one
 * clear explanation with no dirty flag or duplicate error toasts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n';
import { useProjectStore } from '../projectStore';
import { useSpeleoStore } from '../speleoStore';
import { useUIStore, TOAST_DEDUP_WINDOW_MS } from '../uiStore';
import { FILE_STATUS_CLEARED } from '../projectFileStatusActions';
import {
  EDIT_DISABLED,
  EDIT_REVERIFY_DIVERGED,
  READ_ONLY_EDIT_NOTICE,
  READ_ONLY_FILE,
  READ_ONLY_FILE_NOTICE,
} from '../../utils/editErrors';
import { TOAST_KEYS } from '../../utils/toastKeys';

const ipc = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: ipc }));

function makeSpeleoLink(overrides: Partial<{
  permission: 'READ_ONLY' | 'READ_AND_WRITE' | 'ADMIN' | null;
  editState: 'read-only' | 'editing';
  unwound: boolean;
  noAccess: boolean;
}> = {}) {
  return {
    permission: 'READ_AND_WRITE' as const,
    editState: 'read-only' as const,
    lockHolder: null,
    lockedByOther: false,
    hasUnpushedEdits: false,
    unwound: true,
    undoMode: 'full' as const,
    remoteState: 'up_to_date' as const,
    noAccess: false,
    serverError: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  ipc.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const loading = useProjectStore.getState().loading;
  useProjectStore.setState({
    ...FILE_STATUS_CLEARED,
    project: { file_path: '/survey.stalx', created_at: '2026-01-01T00:00:00Z' } as never,
    loading: { ...loading, clientOpId: 1 },
    databaseOpen: true,
    isDirty: false,
    projectTreeGeneration: 5,
    warnings: [],
  });
  useSpeleoStore.setState({
    link: null,
    projectLinkKind: 'local',
    session: null,
    divergence: null,
  } as never);
  useUIStore.setState({
    appMode: 'survey',
    geometryMode: 'measured',
    toasts: [],
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('projectWarningActions read-only gating', () => {
  const cases = [
    {
      name: 'Closures Computed View',
      setup: () => useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never),
      expectedNotice: 'Closures Computed View is read-only - switch to Raw Data View to edit.',
    },
    {
      name: 'Plan mode (even when geometryMode is measured)',
      setup: () => useUIStore.setState({ appMode: 'plan', geometryMode: 'measured' } as never),
      expectedNotice: 'This mode is read-only - switch to Survey mode to edit.',
    },
    {
      name: 'Export mode (even when geometryMode is measured)',
      setup: () => useUIStore.setState({ appMode: 'export', geometryMode: 'measured' } as never),
      expectedNotice: 'This mode is read-only - switch to Survey mode to edit.',
    },
    {
      name: 'read-only newer-format file',
      setup: () => useProjectStore.setState({ fileReadOnlyReason: 'made with a newer Stalagmight' }),
      expectedNotice: READ_ONLY_FILE_NOTICE(),
    },
    {
      name: 'linked SpeleoDB project without write lock',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_AND_WRITE' }),
        projectLinkKind: 'remote',
        session: { loggedIn: true } as never,
      } as never),
      expectedNotice: READ_ONLY_EDIT_NOTICE(),
    },
    {
      name: 'linked SpeleoDB project with READ_ONLY permission',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_ONLY' }),
        projectLinkKind: 'remote',
        session: { loggedIn: true } as never,
      } as never),
      expectedNotice: 'Read-only - your SpeleoDB access does not allow editing',
    },
    {
      name: 'linked SpeleoDB project with noAccess while signed in',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: null, noAccess: true }),
        projectLinkKind: 'remote',
        session: { loggedIn: true } as never,
      } as never),
      expectedNotice: 'Your SpeleoDB account has no access to this project.',
    },
    {
      name: 'linked SpeleoDB project while signed out (loggedIn: false)',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_AND_WRITE' }),
        projectLinkKind: 'remote',
        session: { loggedIn: false } as never,
      } as never),
      expectedNotice: 'Read-only copy - connect to SpeleoDB to edit',
    },
    {
      name: 'linked SpeleoDB project after clearSession (session: null)',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_AND_WRITE' }),
        projectLinkKind: 'remote',
        session: null,
      } as never),
      expectedNotice: 'Read-only copy - connect to SpeleoDB to edit',
    },
    {
      name: 'linked SpeleoDB project after clearSession with cached READ_ONLY permission',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_ONLY' }),
        projectLinkKind: 'remote',
        session: null,
      } as never),
      expectedNotice: 'Read-only copy - connect to SpeleoDB to edit',
    },
    {
      name: 'unknown link kind (fail-closed startup window)',
      setup: () => useSpeleoStore.setState({ link: null, projectLinkKind: 'unknown' } as never),
      expectedNotice: READ_ONLY_EDIT_NOTICE(),
    },
  ] as const;

  for (const action of ['resolveWarning', 'unresolveWarning'] as const) {
    describe(action, () => {
      it.each(cases)('refuses in $name without IPC, dirty flag, or forward edit', async ({ setup, expectedNotice }) => {
        setup();
        const genBefore = useProjectStore.getState().projectTreeGeneration;
        const unwoundBefore = useSpeleoStore.getState().link?.unwound;

        const ok = action === 'resolveWarning'
          ? await useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION')
          : await useProjectStore.getState().unresolveWarning(1, 2, 'AZIMUTH_DEVIATION');

        expect(ok).toBe(false);
        expect(ipc).not.toHaveBeenCalled();
        expect(useProjectStore.getState().isDirty).toBe(false);
        expect(useProjectStore.getState().projectTreeGeneration).toBe(genBefore);
        expect(useSpeleoStore.getState().link?.unwound).toBe(unwoundBefore);

        const toasts = useUIStore.getState().toasts;
        expect(toasts).toHaveLength(1);
        expect(toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
        expect(toasts[0]?.kind).toBe('warning');
        expect(toasts[0]?.message).toBe(expectedNotice);
      });
    });
  }

  it('suppresses repeated blocked notices while one is still visible past the burst window', async () => {
    vi.useFakeTimers();
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);
    await useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION');
    const firstId = useUIStore.getState().toasts[0]?.id;
    expect(firstId).toBeDefined();

    // Advance past the store's burst-dedup window while the warning toast is still on screen.
    vi.advanceTimersByTime(TOAST_DEDUP_WINDOW_MS + 500);
    await useProjectStore.getState().unresolveWarning(1, 2, 'AZIMUTH_DEVIATION');

    expect(ipc).not.toHaveBeenCalled();
    expect(useUIStore.getState().toasts).toHaveLength(1);
    expect(useUIStore.getState().toasts[0]?.id).toBe(firstId);
    expect(useProjectStore.getState().isDirty).toBe(false);
  });

  it('succeeds in editable Raw Data View and refuses after switching to Closures Computed View', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return true;
      if (command === 'get_project_warnings') return [];
      return undefined;
    });

    const firstOk = await useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION');
    expect(firstOk).toBe(true);
    expect(useProjectStore.getState().isDirty).toBe(true);

    // Save/clean, then switch to read-only computed view before invoking again.
    ipc.mockClear();
    useProjectStore.setState({ isDirty: false });
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);

    const secondOk = await useProjectStore.getState().unresolveWarning(1, 2, 'AZIMUTH_DEVIATION');
    expect(secondOk).toBe(false);
    expect(ipc).not.toHaveBeenCalled();
    expect(useProjectStore.getState().isDirty).toBe(false);
    expect(useUIStore.getState().toasts).toHaveLength(1);
  });
});

describe('projectWarningActions backend refusal and session correlation', () => {
  for (const action of ['resolveWarning', 'unresolveWarning'] as const) {
    const call = () => (
      action === 'resolveWarning'
        ? useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION')
        : useProjectStore.getState().unresolveWarning(1, 2, 'AZIMUTH_DEVIATION')
    );

    describe(action, () => {
      it('routes EDIT_DISABLED to one read-only warning toast without dirtying', async () => {
        ipc.mockRejectedValueOnce(`${EDIT_DISABLED}: Resolve warning is disabled`);

        await expect(call()).resolves.toBe(false);

        expect(useProjectStore.getState().isDirty).toBe(false);
        const toasts = useUIStore.getState().toasts;
        expect(toasts).toHaveLength(1);
        expect(toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
        expect(toasts[0]?.kind).toBe('warning');
        expect(toasts[0]?.message).toBe(READ_ONLY_EDIT_NOTICE());
      });

      it('routes READ_ONLY_FILE to one read-only file warning toast without dirtying', async () => {
        ipc.mockRejectedValueOnce(`${READ_ONLY_FILE}: newer Stalagmight`);

        await expect(call()).resolves.toBe(false);

        expect(useProjectStore.getState().isDirty).toBe(false);
        const toasts = useUIStore.getState().toasts;
        expect(toasts).toHaveLength(1);
        expect(toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
        expect(toasts[0]?.kind).toBe('warning');
        expect(toasts[0]?.message).toBe(READ_ONLY_FILE_NOTICE());
      });

      it('routes EDIT_REVERIFY_DIVERGED to the divergence prompt with zero toasts and no dirty flag', async () => {
        const notifyReverifyDivergence = vi.fn();
        useSpeleoStore.setState({
          link: makeSpeleoLink({ editState: 'editing' }),
          projectLinkKind: 'remote',
          notifyReverifyDivergence,
        } as never);
        ipc.mockRejectedValueOnce(`${EDIT_REVERIFY_DIVERGED}: write lock lost`);

        await expect(call()).resolves.toBe(false);

        expect(notifyReverifyDivergence).toHaveBeenCalledTimes(1);
        expect(useUIStore.getState().toasts).toHaveLength(0);
        expect(useProjectStore.getState().isDirty).toBe(false);
        expect(useSpeleoStore.getState().link?.unwound).toBe(true);
      });

      it('surfaces unexpected backend errors once as an error toast without dirtying', async () => {
        ipc.mockRejectedValueOnce('Could not ignore this warning: the shot no longer exists.');

        await expect(call()).resolves.toBe(false);

        expect(useProjectStore.getState().isDirty).toBe(false);
        const toasts = useUIStore.getState().toasts;
        expect(toasts).toHaveLength(1);
        expect(toasts[0]?.key).toBe(TOAST_KEYS.WARNING_RESOLVE);
        expect(toasts[0]?.kind).toBe('error');
      });

      it('drops stale rejection and divergence notices if a different project opened meanwhile', async () => {
        const pending = deferred<void>();
        const notifyReverifyDivergence = vi.fn();
        useSpeleoStore.setState({
          link: makeSpeleoLink({ editState: 'editing' }),
          projectLinkKind: 'remote',
          notifyReverifyDivergence,
        } as never);
        ipc.mockReturnValueOnce(pending.promise);

        const inFlight = call();
        // Switch to another open project while IPC is in flight.
        const loading = useProjectStore.getState().loading;
        useProjectStore.setState({
          project: { file_path: '/other.stalx', created_at: '2026-02-01T00:00:00Z' } as never,
          loading: { ...loading, clientOpId: loading.clientOpId + 1 },
          isDirty: false,
        });
        pending.reject(`${EDIT_REVERIFY_DIVERGED}: write lock lost`);

        await expect(inFlight).resolves.toBe(false);
        expect(notifyReverifyDivergence).not.toHaveBeenCalled();
        expect(useUIStore.getState().toasts).toHaveLength(0);
        expect(useProjectStore.getState().isDirty).toBe(false);
      });

      it('returns false and skips state mutation if a different project opened before IPC resolved', async () => {
        const pending = deferred<void>();
        ipc.mockReturnValueOnce(pending.promise);

        const inFlight = call();
        const loading = useProjectStore.getState().loading;
        useProjectStore.setState({
          project: { file_path: '/other.stalx', created_at: '2026-02-01T00:00:00Z' } as never,
          loading: { ...loading, clientOpId: loading.clientOpId + 1 },
          isDirty: false,
        });
        pending.resolve(undefined);

        await expect(inFlight).resolves.toBe(false);
        expect(useProjectStore.getState().isDirty).toBe(false);
        expect(ipc).toHaveBeenCalledTimes(1);
      });
    });
  }
});

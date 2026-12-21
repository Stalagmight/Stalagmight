/**
 * #841 C1: ignoring and un-ignoring a validation warning are persisted survey
 * edits, so both must check the active edit restriction at invocation time
 * (Closures Computed View, Plan/Export modes, read-only newer-format files,
 * and read-only linked SpeleoDB sessions) AND route backend refusals through
 * one clear explanation with no dirty flag or duplicate error toasts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../i18n';
import { useProjectStore } from '../projectStore';
import { useSpeleoStore } from '../speleoStore';
import { useUIStore } from '../uiStore';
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

beforeEach(() => {
  ipc.mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  useProjectStore.setState({
    ...FILE_STATUS_CLEARED,
    project: { file_path: '/survey.stalx', created_at: '2026-01-01T00:00:00Z' } as never,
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

describe('projectWarningActions read-only gating (#841 C1)', () => {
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
      name: 'linked SpeleoDB project while signed out',
      setup: () => useSpeleoStore.setState({
        link: makeSpeleoLink({ editState: 'read-only', permission: 'READ_AND_WRITE' }),
        projectLinkKind: 'remote',
        session: { loggedIn: false } as never,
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

  it('deduplicates repeated blocked invocations into one visible toast', async () => {
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);
    await useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION');
    await useProjectStore.getState().unresolveWarning(1, 2, 'AZIMUTH_DEVIATION');

    expect(ipc).not.toHaveBeenCalled();
    expect(useUIStore.getState().toasts).toHaveLength(1);
    expect(useProjectStore.getState().isDirty).toBe(false);
  });

  it('refuses after a live mode switch from editable Raw Data View to Closures Computed View', async () => {
    ipc.mockImplementation(async (command: string) => {
      if (command === 'has_unsaved_changes') return true;
      if (command === 'get_project_warnings') return [];
      return undefined;
    });

    // Switch to read-only before invoking.
    useUIStore.setState({ appMode: 'survey', geometryMode: 'closureAdjusted' } as never);
    const ok = await useProjectStore.getState().resolveWarning(1, 2, 'AZIMUTH_DEVIATION');

    expect(ok).toBe(false);
    expect(ipc).not.toHaveBeenCalled();
    expect(useProjectStore.getState().isDirty).toBe(false);
    expect(useUIStore.getState().toasts).toHaveLength(1);
  });
});

describe('projectWarningActions backend refusal and error routing (#841 C1)', () => {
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
    });
  }
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { useProjectStore } from '../projectStore';
import { encodeBinaryProjectState } from '../../test/encodeBinaryState';
import { useSpeleoStore } from '../speleoStore';
import { useUIStore } from '../uiStore';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProject(createdAt: string, filePath: string | null = `/caves/${createdAt}.stalx`) {
  return {
    id: 1,
    name: createdAt,
    location: null,
    created_at: createdAt,
    modified_at: createdAt,
    file_path: filePath,
    lines: [],
    station_merges: [],
    zero_datums: [],
    loop_closures: [],
    cave_sections: [],
  } as never;
}

describe('issue #841 C2 - no_change results, session guards, and closed-project renames', () => {
  let refreshProjectState: ReturnType<typeof vi.fn>;
  let markForwardEdit: ReturnType<typeof vi.fn>;
  let markDirty: ReturnType<typeof vi.fn>;
  let showToast: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    refreshProjectState = vi.fn().mockResolvedValue(undefined);
    markForwardEdit = vi.fn();
    markDirty = vi.fn();
    showToast = vi.fn();

    useProjectStore.setState({
      project: makeProject('A'),
      projectOpenGeneration: 10,
      loading: { loadingId: 0n, clientOpId: 1, isLoading: false, overallProgress: 0 },
      isDirty: false,
      databaseOpen: false,
      canUndo: false,
      canRedo: false,
      warnings: [],
      refreshProjectState,
    } as Partial<ReturnType<typeof useProjectStore.getState>> as never);

    useSpeleoStore.setState({
      markForwardEdit,
      markDirty,
    } as Partial<ReturnType<typeof useSpeleoStore.getState>> as never);

    useUIStore.setState({
      showToast,
    } as Partial<ReturnType<typeof useUIStore.getState>> as never);
  });

  describe('explicit no_change results', () => {
    it('leaves a clean project clean when applyCaveSectionColor returns no_change', async () => {
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().applyCaveSectionColor(1);

      expect(result.success).toBe(true);
      expect(result.no_change).toBe(true);
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('marks dirty and refreshes on a genuine applyCaveSectionColor change', async () => {
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
      });

      const result = await useProjectStore.getState().applyCaveSectionColor(1);

      expect(result.success).toBe(true);
      expect(refreshProjectState).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().isDirty).toBe(true);
      expect(markForwardEdit).toHaveBeenCalledTimes(1);
    });

    it('does not flip databaseOpen or dirty on a no_change import', async () => {
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().executeTmlImport('/caves/empty.tml');

      expect(result.success).toBe(true);
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(useProjectStore.getState().databaseOpen).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });
  });

  describe('delayed edit replies across session changes', () => {
    it.each([
      [
        'switched to another project',
        () =>
          useProjectStore.setState({
            project: makeProject('B'),
            projectOpenGeneration: 11,
            isDirty: false,
            databaseOpen: false,
          } as never),
      ],
      [
        'closed the project',
        () =>
          useProjectStore.setState({
            project: null,
            projectOpenGeneration: 11,
            isDirty: false,
            databaseOpen: false,
          } as never),
      ],
      [
        'reopened the same file (same created_at, new open generation)',
        () =>
          useProjectStore.setState({
            project: makeProject('A'),
            projectOpenGeneration: 11,
            loading: { loadingId: 0n, clientOpId: 2, isLoading: false, overallProgress: 0 },
            isDirty: false,
            databaseOpen: false,
          } as never),
      ],
    ])('ignores dirty, SpeleoDB, import bookkeeping, and refresh when %s mid-command', async (_label, mutateSession) => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'execute_tml_import') return pending.promise;
        return null;
      });

      const run = useProjectStore.getState().executeTmlImport('/caves/cave.tml');
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('execute_tml_import', expect.anything(), expect.anything()),
      );

      mutateSession();
      pending.resolve({ success: true, warnings: [], error: null, line_ids: [1] });
      await run;

      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(useProjectStore.getState().databaseOpen).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('drops dirty/sync/import bookkeeping if the session switches while refreshProjectState is in flight', async () => {
      const refreshGate = deferred<void>();
      refreshProjectState.mockImplementation(() => refreshGate.promise);
      invokeIpcMock.mockResolvedValue({ success: true, warnings: [], error: null, line_ids: [1] });

      const run = useProjectStore.getState().executeTmlImport('/caves/cave.tml');
      await vi.waitFor(() => expect(refreshProjectState).toHaveBeenCalledTimes(1));

      useProjectStore.setState({
        project: makeProject('B'),
        projectOpenGeneration: 11,
        isDirty: false,
        databaseOpen: false,
      } as never);
      refreshGate.resolve();
      await run;

      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(useProjectStore.getState().databaseOpen).toBe(false);
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('keeps a committed edit reply when startLoading bumps clientOpId without changing projectOpenGeneration', async () => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'apply_cave_section_color') return pending.promise;
        return null;
      });

      const run = useProjectStore.getState().applyCaveSectionColor(1);
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('apply_cave_section_color', expect.anything(), expect.anything()),
      );

      // Simulate an in-session import or failed load that bumps clientOpId while leaving the same project open.
      useProjectStore.setState((s) => ({
        loading: { ...s.loading, clientOpId: s.loading.clientOpId + 1 },
      }));

      pending.resolve({ success: true, warnings: [], error: null, line_ids: [] });
      await run;

      expect(refreshProjectState).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().isDirty).toBe(true);
      expect(markForwardEdit).toHaveBeenCalledTimes(1);
    });

    it('suppresses failure toasts and refresh when an edit failure arrives after switching projects', async () => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'apply_cave_section_color') return pending.promise;
        return null;
      });

      const run = useProjectStore.getState().applyCaveSectionColor(1);
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('apply_cave_section_color', expect.anything(), expect.anything()),
      );

      useProjectStore.setState({
        project: makeProject('B'),
        projectOpenGeneration: 11,
        isDirty: false,
      } as never);
      pending.resolve({ success: false, warnings: [], error: 'EDIT_DISABLED: read-only', line_ids: [] });
      await run;

      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    });
  });

  describe('delayed undo and redo replies across session changes', () => {
    it.each([
      ['switch', () => useProjectStore.setState({ project: makeProject('B'), projectOpenGeneration: 11, isDirty: false } as never)],
      ['close', () => useProjectStore.setState({ project: null, projectOpenGeneration: 11, isDirty: false } as never)],
      ['reopen same file', () => useProjectStore.setState({ project: makeProject('A'), projectOpenGeneration: 11, isDirty: false } as never)],
    ])('does not dirty, mark SpeleoDB, or refresh on delayed undo reply after %s', async (_label, mutateSession) => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'undo') return pending.promise;
        return null;
      });

      const run = useProjectStore.getState().undo();
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('undo', undefined, expect.anything()),
      );

      mutateSession();
      pending.resolve({ success: true, warnings: [], error: null, line_ids: [] });
      await run;

      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(markDirty).not.toHaveBeenCalled();
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('does not dirty or toast on a delayed partial-failure undoTo reply after switching projects', async () => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'undo_to') return pending.promise;
        return null;
      });

      const run = useProjectStore.getState().undoTo(2);
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('undo_to', { index: 2 }, expect.anything()),
      );

      useProjectStore.setState({
        project: makeProject('B'),
        projectOpenGeneration: 11,
        isDirty: false,
      } as never);
      pending.resolve({
        success: false,
        warnings: [],
        error: 'Undo failed at step 2 of 3: boom',
        line_ids: [],
      });
      await run;

      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(markDirty).not.toHaveBeenCalled();
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
    });

    it('does not dirty or refresh when undo returns no_change', async () => {
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().undo();

      expect(result.success).toBe(true);
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(markDirty).not.toHaveBeenCalled();
      expect(refreshProjectState).not.toHaveBeenCalled();
    });
  });

  describe('stale refresh replies after reopen of same file', () => {
    it('drops stale refreshProjectState, refreshUndoState, and refreshWarnings after open generation bumps', async () => {
      // Restore real refreshProjectState for this test.
      const realRefresh = useProjectStore.getInitialState().refreshProjectState;
      useProjectStore.setState({ refreshProjectState: realRefresh } as never);

      const stateReply = deferred<unknown>();
      const undoReply = deferred<boolean>();
      const warningsReply = deferred<unknown[]>();

      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'get_project_state_binary') return stateReply.promise;
        if (cmd === 'can_undo' || cmd === 'can_redo') return undoReply.promise;
        if (cmd === 'get_project_warnings') return warningsReply.promise;
        return null;
      });

      const p1 = useProjectStore.getState().refreshProjectState();
      const p2 = useProjectStore.getState().refreshUndoState();
      const p3 = useProjectStore.getState().refreshWarnings();

      await vi.waitFor(() => {
        expect(invokeIpcMock).toHaveBeenCalledWith('get_project_state_binary', undefined, expect.anything());
        expect(invokeIpcMock).toHaveBeenCalledWith('can_undo', undefined, expect.anything());
        expect(invokeIpcMock).toHaveBeenCalledWith('get_project_warnings', undefined, expect.anything());
      });

      // Same file reopened: identical created_at ('A'), new openGeneration + clientOpId.
      useProjectStore.setState({
        project: makeProject('A'),
        projectOpenGeneration: 11,
        loading: { loadingId: 0n, clientOpId: 2, isLoading: false, overallProgress: 0 },
        canUndo: false,
        canRedo: false,
        warnings: [],
      } as never);

      stateReply.resolve(encodeBinaryProjectState({
        project: { ...(makeProject('A') as Record<string, unknown>), name: 'STALE A' },
        stations: [],
        stats: null,
        frozen_shots: [],
        warnings: [{ line_id: 1, shot_id: 1, warning_code: 'SHORT_SHOT' }],
      }));
      undoReply.resolve(true);
      warningsReply.resolve([{ line_id: 1, shot_id: 1, warning_code: 'SHORT_SHOT' }]);
      await Promise.all([p1, p2, p3]);

      expect(useProjectStore.getState().project?.name).toBe('A');
      expect(useProjectStore.getState().canUndo).toBe(false);
      expect(useProjectStore.getState().canRedo).toBe(false);
      expect(useProjectStore.getState().warnings).toEqual([]);
    });
  });

  describe('setProjectNameForPath (closed and open project renames)', () => {
    it('keeps a clean open project clean when renaming a closed project', async () => {
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().setProjectNameForPath('/caves/Closed.stalx', 'New Closed Name');

      expect(result.success).toBe(true);
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('keeps isDirty false when renaming a closed project with no open project', async () => {
      useProjectStore.setState({ project: null, isDirty: false } as never);
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().setProjectNameForPath('/caves/Closed.stalx', 'New Closed Name');

      expect(result.success).toBe(true);
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('refreshes and marks SpeleoDB forward edit without falsely dirtying an open V2 rename persisted directly to disk', async () => {
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'set_project_name_for_path') {
          return { success: true, warnings: [], error: null, line_ids: [] };
        }
        if (cmd === 'has_unsaved_changes') return false;
        return null;
      });

      const result = await useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed A');

      expect(result.success).toBe(true);
      expect(refreshProjectState).toHaveBeenCalledTimes(1);
      expect(markForwardEdit).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().isDirty).toBe(false);
    });

    it('marks dirty when renaming an open legacy/unsaved project that dirties backend file state', async () => {
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'set_project_name_for_path') {
          return { success: true, warnings: [], error: null, line_ids: [] };
        }
        if (cmd === 'has_unsaved_changes') return true;
        return null;
      });

      const result = await useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed Legacy');

      expect(result.success).toBe(true);
      expect(refreshProjectState).toHaveBeenCalledTimes(1);
      expect(markForwardEdit).toHaveBeenCalledTimes(1);
      expect(useProjectStore.getState().isDirty).toBe(true);
    });

    it('drops open-project rename aftermath if another project opens before the reply returns', async () => {
      const pending = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'set_project_name_for_path') return pending.promise;
        if (cmd === 'has_unsaved_changes') return true;
        return null;
      });

      const run = useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed A');
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('set_project_name_for_path', expect.anything(), expect.anything()),
      );

      useProjectStore.setState({
        project: makeProject('B'),
        projectOpenGeneration: 11,
        isDirty: false,
      } as never);
      pending.resolve({ success: true, warnings: [], error: null, line_ids: [] });
      await run;

      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
      expect(markForwardEdit).not.toHaveBeenCalled();
    });

    it('refuses a queued setProjectNameForPath before invoking IPC when the session changes while waiting', async () => {
      const firstGate = deferred<unknown>();
      invokeIpcMock.mockImplementation(async (cmd: string) => {
        if (cmd === 'apply_cave_section_color') return firstGate.promise;
        return { success: true, warnings: [], error: null, line_ids: [] };
      });

      const first = useProjectStore.getState().applyCaveSectionColor(1);
      await vi.waitFor(() =>
        expect(invokeIpcMock).toHaveBeenCalledWith('apply_cave_section_color', expect.anything(), expect.anything()),
      );

      const queuedRename = useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed A');
      // Project closes while the rename is still waiting in the mutation queue.
      useProjectStore.setState({
        project: null,
        projectOpenGeneration: 11,
        isDirty: false,
      } as never);

      firstGate.resolve({ success: true, warnings: [], error: null, line_ids: [] });
      const [, renameResult] = await Promise.all([first, queuedRename]);

      expect(renameResult.success).toBe(false);
      expect(renameResult.error).toContain('project changed');
      expect(invokeIpcMock).not.toHaveBeenCalledWith(
        'set_project_name_for_path',
        expect.anything(),
        expect.anything(),
      );
    });

    it('still renames a closed project when the currently open project is unsaved (file_path: null)', async () => {
      useProjectStore.setState({
        project: makeProject('A', null),
        projectOpenGeneration: 10,
        isDirty: false,
      } as never);
      invokeIpcMock.mockResolvedValue({
        success: true,
        warnings: [],
        error: null,
        line_ids: [],
        no_change: true,
      });

      const result = await useProjectStore.getState().setProjectNameForPath('/caves/Closed.stalx', 'Renamed Closed');

      expect(result.success).toBe(true);
      expect(invokeIpcMock).toHaveBeenCalledWith(
        'set_project_name_for_path',
        { path: '/caves/Closed.stalx', name: 'Renamed Closed' },
        expect.anything(),
      );
      expect(useProjectStore.getState().isDirty).toBe(false);
      expect(refreshProjectState).not.toHaveBeenCalled();
    });
  });
});

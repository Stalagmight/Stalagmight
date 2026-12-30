/**
 * A failed reload (or failed open / new project) must NOT clear
 * `autosaveFailure` / `autosaveFailureKind` or resume the autosave countdown
 * while the dirty project and its unsaved edits remain open. Those fields
 * reset only once a replacement session commits (successful reload/open,
 * successful new project, tree replacement, or close), and no autosave retry
 * fires while a load/reload is pending or after it fails.
 *
 * `.tsx` is load-bearing - `vite.config.ts` routes only `*.test.tsx` to jsdom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const invokeIpcMock = vi.hoisted(() => vi.fn());
const loadBinaryMock = vi.hoisted(() => vi.fn());
const reloadBinaryMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
}));

vi.mock('../../utils/loadProjectBinary', () => ({
  loadProjectFullBinary: loadBinaryMock,
  reloadProjectFullBinary: reloadBinaryMock,
}));

vi.mock('../../utils/memoryProbe', () => ({
  recordPerfTiming: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

import { useAutoSave } from '../useAutoSave';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import { applySpeleoTreeReplacement } from '../../utils/speleoTreeReplacement';
import type { CommandResult } from '../../types/commands';
import type { DisplaySettings } from '../../types/loading';

const EXTERNALLY_MODIFIED_RESULT: CommandResult = {
  success: false,
  error: 'EXTERNALLY_MODIFIED: /cave.stalx was changed by another program since it was opened',
  warnings: [],
  line_ids: [],
};

const SAVED_RESULT: CommandResult = {
  success: true,
  error: null,
  saved_path: '/cave.stalx',
  warnings: [],
  line_ids: [],
};

const DISPLAY_SETTINGS: DisplaySettings = {
  showStations: true,
  showShots: true,
  showLineNames: true,
  showStationLabels: false,
  showStationNames: false,
  showShotData: false,
  showShotErrors: false,
  showReferenceShots: true,
  showJumps: true,
  showZeroDatum: true,
  showGrid: false,
  showSatellite: false,
  showDepthGradient: false,
  showStationComments: false,
  showShotComments: false,
  gridSpacing: 10,
  geometryMode: 'measured',
  hiddenSections: [],
};

function makeProject(name: string, filePath: string) {
  const now = new Date().toISOString();
  return {
    name,
    location: null,
    created_at: now,
    modified_at: now,
    lines: [],
    station_merges: [],
    zero_datums: [],
    loop_closures: [],
    file_path: filePath,
    next_line_id: 1,
    imported_file_hashes: [],
    imported_line_hashes: [],
    next_closure_id: 1n,
  };
}

function makeLoadResult(name: string, filePath: string) {
  return {
    loadingId: 1n,
    isRemote: false,
    project: makeProject(name, filePath),
    stations: [],
    surveyData: { shots: [], stations: [] },
    stats: null,
    warnings: [],
    frozen_shots: [],
    displaySettings: DISPLAY_SETTINGS,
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

describe('useAutoSave across reload / open / new-project transitions', () => {
  let saveCalls: number;
  let nextSaveResult: () => CommandResult;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    saveCalls = 0;
    nextSaveResult = () => EXTERNALLY_MODIFIED_RESULT;

    invokeIpcMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'save_project') {
        saveCalls += 1;
        return nextSaveResult();
      }
      if (command === 'list_recent_projects') return [];
      if (command === 'get_undo_redo_state') return { can_undo: false, can_redo: false };
      if (command === 'cancel_loading') return undefined;
      if (command === 'create_project_full') {
        const name = typeof args?.name === 'string' ? args.name : 'New Survey';
        const savePath = typeof args?.savePath === 'string' ? args.savePath : '/new.stalx';
        return {
          loadingId: 2,
          project: makeProject(name, savePath),
          displaySettings: DISPLAY_SETTINGS,
        };
      }
      return undefined;
    });

    loadBinaryMock.mockResolvedValue(makeLoadResult('Other Cave', '/other.stalx'));
    reloadBinaryMock.mockResolvedValue(makeLoadResult('Junction Survey', '/cave.stalx'));

    useUIStore.setState({ activeDialog: null } as never);
    useProjectStore.setState({
      project: makeProject('Junction Survey', '/cave.stalx') as never,
      projectTreeGeneration: 1,
      config: { general: { auto_save: true, auto_save_interval_seconds: 1 } } as never,
      isDirty: false,
      autosaveFailure: null,
      autosaveFailureKind: null,
      loading: {
        loadingId: 0n,
        clientOpId: 0,
        isLoading: false,
        overallProgress: 0,
      },
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    useUIStore.setState({ activeDialog: null } as never);
    useProjectStore.setState({
      project: null,
      isDirty: false,
      autosaveFailure: null,
      autosaveFailureKind: null,
      loading: {
        loadingId: 0n,
        clientOpId: 0,
        isLoading: false,
        overallProgress: 0,
      },
    } as never);
  });

  /** Trigger one debounced autosave that hits EXTERNALLY_MODIFIED and pauses autosave. */
  async function reachPausedExternalChange() {
    const hook = renderHook(() => useAutoSave());
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(saveCalls).toBe(1);
    expect(useProjectStore.getState().autosaveFailure).toBeTruthy();
    expect(useProjectStore.getState().autosaveFailureKind).toBe('externally-modified');
    expect(hook.result.current.status).toBe('error');
    return hook;
  }

  it('keeps the autosave warning and stays paused during a pending reload and after it fails', async () => {
    const hook = await reachPausedExternalChange();
    const bannerBefore = useProjectStore.getState().autosaveFailure;

    // User opens the save conflict prompt and chooses "Use the file's version",
    // which hangs while reading and then fails on an unreadable file.
    const pendingReload = deferred<ReturnType<typeof makeLoadResult>>();
    reloadBinaryMock.mockReturnValueOnce(pendingReload.promise);

    act(() => {
      useUIStore.setState({ activeDialog: 'save-conflict' } as never);
    });

    let reloadPromise!: Promise<{ success: boolean; error?: string }>;
    try {
      await act(async () => {
        reloadPromise = useProjectStore.getState().loadProject('/cave.stalx', { reload: true });
        await vi.advanceTimersByTimeAsync(0);
      });

      // While the reload is in flight: failure state must still be intact and no retry runs.
      expect(useProjectStore.getState().loading.isLoading).toBe(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(useProjectStore.getState().autosaveFailure).toBe(bannerBefore);
      expect(useProjectStore.getState().autosaveFailureKind).toBe('externally-modified');
      expect(saveCalls).toBe(1);
      expect(hook.result.current.status).toBe('error');

      // Reload fails; user chooses "Decide later".
      await act(async () => {
        pendingReload.reject(new Error('File is unreadable'));
        const outcome = await reloadPromise;
        expect(outcome.success).toBe(false);
      });
    } finally {
      pendingReload.reject(new Error('cleanup'));
      await reloadPromise?.catch(() => undefined);
    }
    act(() => {
      useUIStore.setState({ activeDialog: null } as never);
    });

    // Warning remains, project is still dirty, and no countdown or retry resumes.
    expect(useProjectStore.getState().isDirty).toBe(true);
    expect(useProjectStore.getState().autosaveFailure).toBe(bannerBefore);
    expect(useProjectStore.getState().autosaveFailureKind).toBe('externally-modified');
    expect(hook.result.current.status).toBe('error');
    expect(hook.result.current.countdownStore.getState()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);

    // Even another edit while unresolved must not restart the countdown.
    act(() => {
      useProjectStore.setState({ projectTreeGeneration: 2, isDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);
    expect(hook.result.current.status).toBe('error');
  });

  it('suspends an armed countdown during a pending reload even before any prior failure', async () => {
    nextSaveResult = () => SAVED_RESULT;
    const hook = renderHook(() => useAutoSave());
    const pendingReload = deferred<ReturnType<typeof makeLoadResult>>();
    reloadBinaryMock.mockReturnValueOnce(pendingReload.promise);

    // Dirty the project so an autosave countdown is armed (1s).
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    expect(hook.result.current.status).toBe('pending');

    // Start reload before the 1s timer fires.
    let reloadPromise!: Promise<{ success: boolean }>;
    try {
      await act(async () => {
        reloadPromise = useProjectStore.getState().loadProject('/cave.stalx', { reload: true });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(useProjectStore.getState().loading.isLoading).toBe(true);

      // Advance well past the autosave interval while reload is pending: no save fires.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000);
      });
      expect(saveCalls).toBe(0);
      expect(hook.result.current.status).toBe('idle');

      // Finish the reload cleanly.
      await act(async () => {
        pendingReload.resolve(makeLoadResult('Junction Survey', '/cave.stalx'));
        const outcome = await reloadPromise;
        expect(outcome.success).toBe(true);
      });
    } finally {
      pendingReload.resolve(makeLoadResult('Junction Survey', '/cave.stalx'));
      await reloadPromise?.catch(() => undefined);
    }
    expect(saveCalls).toBe(0);
    expect(hook.result.current.status).toBe('idle');
  });

  it('clears the warning and resumes normal autosave once a reload succeeds', async () => {
    const hook = await reachPausedExternalChange();
    nextSaveResult = () => SAVED_RESULT;

    await act(async () => {
      const outcome = await useProjectStore.getState().loadProject('/cave.stalx', { reload: true });
      expect(outcome.success).toBe(true);
    });

    expect(useProjectStore.getState().isDirty).toBe(false);
    expect(useProjectStore.getState().autosaveFailure).toBeNull();
    expect(useProjectStore.getState().autosaveFailureKind).toBeNull();
    expect(hook.result.current.status).toBe('idle');

    // Subsequent edits on the reloaded project autosave normally again.
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    expect(hook.result.current.status).toBe('pending');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(saveCalls).toBe(2);
    expect(useProjectStore.getState().isDirty).toBe(false);
  });

  it('keeps the warning on a failed New Project and clears it once a New Project succeeds', async () => {
    const hook = await reachPausedExternalChange();
    const bannerBefore = useProjectStore.getState().autosaveFailure;

    // 1. Failed New Project: warning and pause must survive.
    const prevImpl = invokeIpcMock.getMockImplementation()!;
    invokeIpcMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'create_project_full') {
        throw new Error('FS_PERMISSION_DENIED: read-only folder');
      }
      return prevImpl(command, args);
    });

    await act(async () => {
      const res = await useProjectStore.getState().createProject('Blocked', undefined, {
        savePath: '/readonly/blocked.stalx',
        deferInitialSave: false,
      });
      expect(res.success).toBe(false);
    });
    act(() => {
      useProjectStore.getState().resetLoading();
    });

    expect(useProjectStore.getState().autosaveFailure).toBe(bannerBefore);
    expect(useProjectStore.getState().autosaveFailureKind).toBe('externally-modified');
    expect(hook.result.current.status).toBe('error');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);

    // 2. Successful New Project: warning clears and autosave works on the new project.
    invokeIpcMock.mockImplementation(prevImpl);
    nextSaveResult = () => ({ ...SAVED_RESULT, saved_path: '/fresh.stalx' });

    await act(async () => {
      const res = await useProjectStore.getState().createProject('Fresh', undefined, {
        savePath: '/fresh.stalx',
        deferInitialSave: false,
      });
      expect(res.success).toBe(true);
    });

    expect(useProjectStore.getState().autosaveFailure).toBeNull();
    expect(useProjectStore.getState().autosaveFailureKind).toBeNull();
    expect(hook.result.current.status).toBe('idle');

    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(saveCalls).toBe(2);
  });

  it('stays in error and paused if useAutoSave remounts while a pausing failure is active', async () => {
    const hook = await reachPausedExternalChange();
    hook.unmount();

    const remounted = renderHook(() => useAutoSave());
    expect(remounted.result.current.status).toBe('error');

    act(() => {
      useProjectStore.setState({ projectTreeGeneration: 2, isDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);
    expect(remounted.result.current.status).toBe('error');
  });

  it('keeps the warning on a failed open of another project and clears it when open succeeds', async () => {
    const hook = await reachPausedExternalChange();
    const bannerBefore = useProjectStore.getState().autosaveFailure;

    loadBinaryMock.mockRejectedValueOnce(new Error('File not found: /other.stalx'));
    await act(async () => {
      const outcome = await useProjectStore.getState().loadProject('/other.stalx', { accessConfirmed: true });
      expect(outcome.success).toBe(false);
    });
    act(() => {
      useProjectStore.getState().resetLoading();
    });

    expect(useProjectStore.getState().autosaveFailure).toBe(bannerBefore);
    expect(useProjectStore.getState().autosaveFailureKind).toBe('externally-modified');
    expect(hook.result.current.status).toBe('error');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);

    // Succeeding open replaces the session cleanly.
    nextSaveResult = () => ({ ...SAVED_RESULT, saved_path: '/other.stalx' });
    await act(async () => {
      const outcome = await useProjectStore.getState().loadProject('/other.stalx', { accessConfirmed: true });
      expect(outcome.success).toBe(true);
    });

    expect(useProjectStore.getState().autosaveFailure).toBeNull();
    expect(useProjectStore.getState().autosaveFailureKind).toBeNull();
    expect(hook.result.current.status).toBe('idle');
  });

  it('ignores a stale in-flight autosave failure that resolves after a reload committed', async () => {
    const pendingSave = deferred<CommandResult>();
    const prevImpl = invokeIpcMock.getMockImplementation()!;
    invokeIpcMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === 'save_project') {
        saveCalls += 1;
        return pendingSave.promise;
      }
      return prevImpl(command, args);
    });

    const hook = renderHook(() => useAutoSave());
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    // Fire the autosave; it stays in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(saveCalls).toBe(1);
    expect(hook.result.current.status).toBe('saving');

    // A reload succeeds while that old autosave is still in flight.
    await act(async () => {
      const outcome = await useProjectStore.getState().loadProject('/cave.stalx', { reload: true });
      expect(outcome.success).toBe(true);
    });
    expect(hook.result.current.status).toBe('idle');

    // User edits the reloaded project before the old save settles.
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    expect(hook.result.current.status).toBe('pending');

    // Now the stale save fails: it must not mark the new session as failed.
    await act(async () => {
      pendingSave.resolve(EXTERNALLY_MODIFIED_RESULT);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(useProjectStore.getState().autosaveFailure).toBeNull();
    expect(hook.result.current.status).toBe('pending');
  });

  it('cancels an armed countdown and enters error immediately when an external autosave records a pausing failure', async () => {
    const hook = renderHook(() => useAutoSave());
    act(() => {
      useProjectStore.setState({ isDirty: true });
    });
    expect(hook.result.current.status).toBe('pending');
    expect(hook.result.current.countdownStore.getState()).toBe(1);

    // Another caller (e.g. post-push flush) triggers saveProject(undefined, true)
    // before the 1s debounce fires and hits EXTERNALLY_MODIFIED.
    await act(async () => {
      const res = await useProjectStore.getState().saveProject(undefined, true);
      expect(res.success).toBe(false);
    });

    expect(saveCalls).toBe(1);
    expect(hook.result.current.status).toBe('error');
    expect(hook.result.current.countdownStore.getState()).toBe(0);

    // Advancing past the original timer and making another edit must not retry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);
    act(() => {
      useProjectStore.setState({ projectTreeGeneration: 2, isDirty: true });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(saveCalls).toBe(1);
    expect(hook.result.current.status).toBe('error');
  });

  it.each(['success', 'failure'] as const)(
    'recovers cleanly when an in-flight autosave (%s) is dropped by a failed reload',
    async (outcome) => {
      const pendingSave = deferred<CommandResult>();
      const prevImpl = invokeIpcMock.getMockImplementation()!;
      let firstSave = true;
      invokeIpcMock.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
        if (command === 'save_project') {
          saveCalls += 1;
          if (firstSave) {
            firstSave = false;
            return pendingSave.promise;
          }
          return SAVED_RESULT;
        }
        return prevImpl(command, args);
      });

      const hook = renderHook(() => useAutoSave());
      act(() => {
        useProjectStore.setState({ isDirty: true });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(saveCalls).toBe(1);
      expect(hook.result.current.status).toBe('saving');

      // A reload starts (bumping loading.clientOpId) and fails while save_project is in flight.
      reloadBinaryMock.mockRejectedValueOnce(new Error('File is unreadable'));
      await act(async () => {
        const res = await useProjectStore.getState().loadProject('/cave.stalx', { reload: true });
        expect(res.success).toBe(false);
      });

      // The in-flight save now settles; projectSaveActions drops it because clientOpId moved.
      await act(async () => {
        pendingSave.resolve(outcome === 'success' ? SAVED_RESULT : EXTERNALLY_MODIFIED_RESULT);
        await vi.advanceTimersByTimeAsync(0);
      });

      // Neither stuck in 'saving' nor showing phantom 'error' without a banner.
      expect(useProjectStore.getState().autosaveFailure).toBeNull();
      expect(hook.result.current.status).toBe('idle');

      // A subsequent edit still autosaves normally (savingRef was not leaked).
      act(() => {
        useProjectStore.setState({ projectTreeGeneration: 2, isDirty: true });
      });
      expect(hook.result.current.status).toBe('pending');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(saveCalls).toBe(2);
      expect(useProjectStore.getState().isDirty).toBe(false);
    },
  );

  it('resets to idle without flashing saved when an in-place SpeleoDB tree replacement commits', async () => {
    const hook = await reachPausedExternalChange();
    useProjectStore.setState({
      refreshProjectState: vi.fn(async () => {}),
      checkHistoryDiscarded: vi.fn(async () => {}),
      checkFileStatus: vi.fn(async () => {}),
    } as never);
    useSpeleoStore.setState({
      refreshLinkStatus: vi.fn(async () => {}),
    } as never);

    await act(async () => {
      const applied = await applySpeleoTreeReplacement(undefined, true);
      expect(applied).toBe(true);
    });

    expect(useProjectStore.getState().isDirty).toBe(false);
    expect(useProjectStore.getState().autosaveFailure).toBeNull();
    expect(useProjectStore.getState().autosaveFailureKind).toBeNull();
    // Must not flash 'saved' over discarded edits.
    expect(hook.result.current.status).toBe('idle');
  });
});

/**
 * Autosave and a DMP import. The wizard puts a file into the project piece by
 * piece, and every piece marks the whole selection as imported, so a save in
 * between leaves a file that refuses the missing lines as duplicates.
 *
 * `.tsx` is load-bearing - `vite.config.ts` routes only `*.test.tsx` to jsdom.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

import { useAutoSave } from '../useAutoSave';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { CommandResult } from '../../types/commands';

const SAVED: CommandResult = { success: true, error: null, warnings: [], line_ids: [] };
let tree = 0;

/** An edit (or one `import_lines`) as the stores see it. */
const edit = () => act(() => {
  tree += 1;
  useProjectStore.setState({ isDirty: true, projectTreeGeneration: tree } as never);
});
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const openWizard = () => act(() => useUIStore.getState().openDialog('dmp-import-new', {}));
const closeWizard = () => act(() => useUIStore.getState().closeDialog());
const handOverToMap = () => act(() => {
  useUIStore.getState().startPlacementMode({} as never, 0, undefined, undefined, undefined, 'dmp-import');
  useUIStore.getState().closeDialog();
});

function saveMock() {
  const save = vi.fn(async (): Promise<CommandResult> => {
    useProjectStore.setState({ isDirty: false });
    return SAVED;
  });
  useProjectStore.setState({ saveProject: save } as never);
  return save;
}

beforeEach(() => {
  vi.useFakeTimers();
  useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null });
  useProjectStore.setState({
    project: { file_path: '/cave.stalx' },
    config: { general: { auto_save: true, auto_save_interval_seconds: 2 } },
    isDirty: false,
    autosaveFailure: null,
    autosaveFailureKind: null,
  } as never);
});

afterEach(() => {
  vi.useRealTimers();
  useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null });
  useProjectStore.setState({ project: null, config: null, isDirty: false } as never);
});

describe('useAutoSave during a DMP import', () => {
  it('saves nothing from the wizard opening to its end, then saves once', async () => {
    const save = saveMock();
    const { result } = renderHook(() => useAutoSave());
    openWizard();
    edit();
    await wait(10_000);
    handOverToMap();
    edit();
    await wait(10_000);
    expect(save).not.toHaveBeenCalled();
    // No countdown to a save that is not coming.
    expect(result.current.status).toBe('idle');

    openWizard();
    act(() => useUIStore.setState({ placementMode: null }));
    closeWizard();
    expect(result.current.status).toBe('pending');
    await wait(2_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('saves edits that were already counting down before the import touches the project', async () => {
    const save = saveMock();
    renderHook(() => useAutoSave());
    edit();
    await wait(500);
    openWizard();
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(undefined, true);
    edit();
    await wait(10_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('does not save as an import starts when there was nothing to save', async () => {
    const save = saveMock();
    renderHook(() => useAutoSave());
    openWizard();
    await wait(10_000);
    closeWizard();
    await wait(10_000);
    expect(save).not.toHaveBeenCalled();
  });

  it('still saves an import that finished while that first save was running', async () => {
    let land!: () => void;
    const save = vi.fn((): Promise<CommandResult> => new Promise((resolve) => {
      // What `saveProject` does: dirty stays when the tree moved meanwhile.
      const issued = useProjectStore.getState().projectTreeGeneration;
      land = () => {
        useProjectStore.setState({
          isDirty: useProjectStore.getState().projectTreeGeneration !== issued,
        });
        resolve(SAVED);
      };
    }));
    useProjectStore.setState({ saveProject: save } as never);
    renderHook(() => useAutoSave());
    edit();
    openWizard();
    edit();
    closeWizard();
    await act(async () => { land(); await Promise.resolve(); });
    await wait(2_000);
    expect(save).toHaveBeenCalledTimes(2);
  });
});

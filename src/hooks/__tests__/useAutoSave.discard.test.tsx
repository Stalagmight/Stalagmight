/**
 * Autosave waits while an open from SpeleoDB may discard the open project's unsaved
 * changes: writing them would protect the very changes the user is giving up.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

vi.mock('../../utils/ipc', () => ({ invokeIpc: vi.fn(async () => null) }));

import { useAutoSave } from '../useAutoSave';
import { useProjectStore } from '../../store/projectStore';
import { holdingAutosave } from '../../utils/unsavedDiscard';

let saveProject: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  saveProject = vi.fn(async () => {
    useProjectStore.setState({ isDirty: false });
    return { success: true, warnings: [], error: null, line_ids: [] };
  });
  useProjectStore.setState({
    project: { file_path: '/cache/p1.stalx' }, isDirty: false, saveProject,
    config: { general: { auto_save: true, auto_save_interval_seconds: 5 } },
    autosaveFailure: null, autosaveFailureKind: null,
  } as never);
});
afterEach(() => vi.useRealTimers());

it('writes nothing until the open settles, then saves what is still unsaved', async () => {
  const { unmount } = renderHook(() => useAutoSave());
  let settle!: () => void;
  const open = holdingAutosave(true, () => new Promise<void>((resolve) => { settle = resolve; }));
  act(() => useProjectStore.setState({ isDirty: true }));

  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(saveProject).not.toHaveBeenCalled();

  settle();
  await open;
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(saveProject).toHaveBeenCalledOnce();
  unmount();
});

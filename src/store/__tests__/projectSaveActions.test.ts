import { beforeEach, expect, it, vi } from 'vitest';
import en from '../../i18n/locales/en.json';
import { createSaveProjectAction } from '../projectSaveActions';
import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';
import { OLDER_BUILDS_DROP_GPS_FIXES, resetOlderVersionsNoticeForTests } from '../../utils/gpsFixSaveNotice';
const ipc = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: ipc }));
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((yes) => { resolve = yes; }), resolve: (value: T) => resolve(value) };
}
const save = createSaveProjectAction(useProjectStore.setState, useProjectStore.getState);
beforeEach(() => {
  ipc.mockReset();
  useProjectStore.setState({ project: { file_path: '/a.stalx', created_at: 'A' } as never,
    projectTreeGeneration: 10, isDirty: true, integrityIssues: [],
    refreshUndoState: vi.fn(async () => {}), checkProjectIntegrity: vi.fn(async () => []),
  });
});
it('never clears edits made after a local save started', async () => {
  const pending = deferred<{ success: boolean }>();
  ipc.mockReturnValue(pending.promise);
  const operation = save();
  useProjectStore.setState({ projectTreeGeneration: 11 });
  pending.resolve({ success: true });
  await operation;
  expect(useProjectStore.getState().isDirty).toBe(true);
});
it('never changes the path or dirty state of a replacement project', async () => {
  const pending = deferred<{ success: boolean; saved_path: string }>();
  ipc.mockReturnValue(pending.promise);
  const operation = save();
  const replacement = { file_path: '/b.stalx', created_at: 'B' };
  useProjectStore.setState({ project: replacement as never });
  pending.resolve({ success: true, saved_path: '/a.stalx' });
  await operation;
  expect(useProjectStore.getState().project).toBe(replacement);
  expect(useProjectStore.getState().isDirty).toBe(true);
  expect(useProjectStore.getState().refreshUndoState).not.toHaveBeenCalled();
});
it('keeps an ordinary save-as owned after its returned path changes', async () => {
  ipc.mockResolvedValue({ success: true, saved_path: '/new.stalx' });
  await save('/new.stalx');
  expect(useProjectStore.getState().project?.file_path).toBe('/new.stalx');
  expect(useProjectStore.getState().isDirty).toBe(false);
});
it('drops completion after a switch away and back to the same project', async () => {
  const pending = deferred<{ success: boolean }>();
  ipc.mockReturnValue(pending.promise);
  const operation = save();
  useProjectStore.setState((state) => ({ loading: { ...state.loading, clientOpId: state.loading.clientOpId + 1 } }));
  pending.resolve({ success: true });
  await operation;
  expect(useProjectStore.getState().isDirty).toBe(true);
});
it('rechecks ownership after an asynchronous undo-state refresh', async () => {
  const pending = deferred<void>();
  ipc.mockResolvedValue({ success: true });
  const refresh = vi.fn(() => pending.promise);
  useProjectStore.setState({ refreshUndoState: refresh });
  const operation = save();
  await vi.waitFor(() => expect(refresh).toHaveBeenCalled());
  useProjectStore.setState({ project: { file_path: '/b.stalx' } as never });
  pending.resolve();
  await operation;
  expect(useProjectStore.getState().isDirty).toBe(true);
});
it('tells once per project that older versions drop its GPS fixes (#741)', async () => {
  resetOlderVersionsNoticeForTests();
  const showToast = vi.fn();
  useUIStore.setState({ showToast } as never);
  ipc.mockResolvedValue({
    success: true,
    saved_path: '/a.stalx',
    warnings: [{ code: OLDER_BUILDS_DROP_GPS_FIXES, message: 'x', severity: 'warning' }],
  });
  await save();
  await save(undefined, true);
  expect(showToast).toHaveBeenCalledTimes(1);
  expect(showToast.mock.calls[0]?.[2]).toBe('warning');
});

it('reports a truncated undo history even when the save succeeds', async () => {
  const showToast = vi.fn();
  useUIStore.setState({ showToast });
  ipc.mockResolvedValue({
    success: true,
    warnings: [{ code: 'UNDO_HISTORY_DROPPED', message: 'History was shortened', severity: 'warning' }],
  });
  await save();
  expect(showToast).toHaveBeenCalledWith(en.saveNotices.undoHistoryDropped, 'undo-history-dropped', 'warning');
  expect(useProjectStore.getState().isDirty).toBe(false);
});

it('explains a rescue copy without assuming the unreadable file was managed', async () => {
  const showToast = vi.fn();
  useUIStore.setState({ showToast });
  ipc.mockResolvedValue({
    success: true,
    unlinked_copy_path: '/copy.stalx',
    warnings: [{ code: 'DETACHED_COPY', message: 'Saved /copy.stalx without a link', severity: 'warning' }],
  });
  await save('/copy.stalx');
  expect(showToast).toHaveBeenCalledWith('Saved /copy.stalx without a link', 'speleodb-unlinked-copy', 'warning');
  expect(useProjectStore.getState().isDirty).toBe(true);
  expect(useProjectStore.getState().project?.file_path).toBe('/a.stalx');
});

it('adopts the saved path after reopen fails and warns about excluded tables', async () => {
  const showToast = vi.fn();
  useUIStore.setState({ showToast });
  ipc.mockResolvedValue({
    success: true,
    saved_path: '/new.stalx',
    warnings: [
      { code: 'DATABASE_NOT_REOPENED', message: 'Reopen failed', severity: 'warning' },
      { code: 'UNKNOWN_TABLES_DROPPED', message: 'Keep the original file', severity: 'warning' },
    ],
  });
  await save('/new.stalx');
  expect(showToast).toHaveBeenCalledWith(en.saveNotices.unknownTablesDropped, 'unknown-tables-dropped', 'warning');
  expect(useProjectStore.getState().project?.file_path).toBe('/new.stalx');
  expect(useProjectStore.getState().databaseOpen).toBe(false);
  expect(useProjectStore.getState().isDirty).toBe(false);
});

it('warns once per project on autosave and again on a manual save', async () => {
  const showToast = vi.fn();
  useUIStore.setState({ showToast });
  const saveProject = createSaveProjectAction(useProjectStore.setState, useProjectStore.getState);
  ipc.mockResolvedValue({
    success: true,
    warnings: [{ code: 'UNDO_HISTORY_DROPPED', message: 'Backend detail', severity: 'warning' }],
  });
  await saveProject(undefined, true);
  await saveProject(undefined, true);
  expect(showToast).toHaveBeenCalledExactlyOnceWith(en.saveNotices.undoHistoryDropped, 'undo-history-dropped', 'warning');
  await saveProject();
  await saveProject(undefined, true);
  expect(showToast).toHaveBeenCalledTimes(2);
  useProjectStore.setState({ project: { file_path: '/b.stalx', created_at: 'B' } as never });
  await saveProject(undefined, true);
  expect(showToast).toHaveBeenCalledTimes(3);
});

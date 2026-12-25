import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpcMock = vi.hoisted(() => vi.fn());
const saveDialogMock = vi.hoisted(() => vi.fn());
const surfaceSaveFailureMock = vi.hoisted(() => vi.fn());

vi.mock('../ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (_e: unknown, f?: string) => f ?? 'error',
}));
vi.mock('../fileDialogs', () => ({
  saveDialog: saveDialogMock,
  ensureExtension: (p: string) => (p.endsWith('.stalx') ? p : `${p}.stalx`),
  projectSaveFilters: () => [],
  PROJECT_EXTENSION: 'stalx',
}));
vi.mock('../saveFeedback', () => ({
  surfaceSaveFailure: surfaceSaveFailureMock,
}));

import { convertToUnmanagedStalx } from '../projectActions';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { useUIStore } from '../../store/uiStore';
import { TOAST_KEYS } from '../toastKeys';

/**
 * The detach flow's data-safety ORDER, under Save-a-Copy semantics (an explicit
 * destination on a linked project writes a detached unlinked copy and the
 * session stays put):
 *
 *   1. the copy is written first (durable before anything is given up),
 *   2. `speleodb_unlink` runs only after the copy succeeded,
 *   3. `loadProject(finalPath)` runs after it, so the session lands on the file
 *      the user chose (the save no longer relocates it there),
 *   4. the managed copy is removed only once that file is open.
 */
describe('convertToUnmanagedStalx ordering', () => {
  let order: string[];
  let saveProjectMock: ReturnType<typeof vi.fn>;
  let loadProjectMock: ReturnType<typeof vi.fn>;
  let showToast: ReturnType<typeof vi.fn>;
  const MANAGED = '/cache/speleodb/p1/project.stalx';

  beforeEach(() => {
    vi.clearAllMocks();
    order = [];
    saveDialogMock.mockResolvedValue('/home/diver/kept.stalx');
    saveProjectMock = vi.fn(async () => {
      order.push('save');
      return { success: true, unlinked_copy_path: '/home/diver/kept.stalx' };
    });
    loadProjectMock = vi.fn(async () => {
      order.push('load');
      return { success: true };
    });
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      order.push(cmd);
      return cmd === 'speleodb_remove_detached_copy' ? true : undefined;
    });
    showToast = vi.fn();
    useProjectStore.setState({
      project: { file_path: MANAGED },
      isDirty: false,
      saveProject: saveProjectMock,
      loadProject: loadProjectMock,
      loadRecentProjects: vi.fn(async () => {
        order.push('recents');
      }),
    } as never);
    useSpeleoStore.setState({
      refreshLinkStatus: vi.fn(async () => {
        order.push('refresh');
      }),
    } as never);
    useUIStore.setState({ openDialog: vi.fn(), showToast } as never);
  });

  it('writes the copy, unlinks, loads the copy, then removes the managed one - in that order', async () => {
    const converted = await convertToUnmanagedStalx();

    expect(converted).toBe(true);
    expect(order).toEqual(['save', 'speleodb_unlink', 'refresh', 'load', 'speleodb_remove_detached_copy', 'recents']);
    expect(loadProjectMock).toHaveBeenCalledWith('/home/diver/kept.stalx');
    expect(invokeIpcMock).toHaveBeenCalledWith('speleodb_remove_detached_copy', { path: MANAGED });
  });

  it('says where the project is now, and nothing about still working on the managed one', async () => {
    await convertToUnmanagedStalx();

    // The save's own "still working on the SpeleoDB-managed project" is for Save a Copy.
    expect(saveProjectMock).toHaveBeenCalledWith('/home/diver/kept.stalx', false, { leavingForCopy: true });
    expect(showToast).toHaveBeenCalledOnce();
    expect(showToast).toHaveBeenCalledWith(
      'Saved to /home/diver/kept.stalx and opened it. It is not linked to SpeleoDB.',
      TOAST_KEYS.SPELEODB_UNLINKED_COPY, 'success');
  });

  it('puts unsaved edits into the managed copy too, after the chosen file has them', async () => {
    useProjectStore.setState({ isDirty: true });

    expect(await convertToUnmanagedStalx()).toBe(true);
    expect(saveProjectMock.mock.calls).toEqual([
      ['/home/diver/kept.stalx', false, { leavingForCopy: true }],
      [undefined, true],
    ]);
    expect(order.slice(0, 3)).toEqual(['save', 'save', 'speleodb_unlink']);
  });

  it('a managed copy that cannot take the unsaved edits does not stop the conversion', async () => {
    useProjectStore.setState({ isDirty: true });
    saveProjectMock.mockImplementation(async (path?: string) => {
      if (!path) throw new Error('disk full');
      return { success: true, unlinked_copy_path: path };
    });

    expect(await convertToUnmanagedStalx()).toBe(true);
    expect(loadProjectMock).toHaveBeenCalledWith('/home/diver/kept.stalx');
  });

  it('a chosen file that does not open leaves the managed copy alone', async () => {
    loadProjectMock.mockImplementation(async () => {
      order.push('load');
      return { success: false };
    });

    expect(await convertToUnmanagedStalx()).toBe(true);
    expect(order).toEqual(['save', 'speleodb_unlink', 'refresh', 'load']);
    expect(showToast).toHaveBeenCalledWith(
      'Saved an unlinked copy to /home/diver/kept.stalx.', TOAST_KEYS.SPELEODB_UNLINKED_COPY, 'warning');
  });

  it.each(['kept', 'failed'])('a managed copy the backend %s is no failure of the conversion', async (how) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      order.push(cmd);
      if (cmd !== 'speleodb_remove_detached_copy') return undefined;
      if (how === 'failed') throw new Error('gone');
      return false;
    });
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog } as never);

    expect(await convertToUnmanagedStalx()).toBe(true);
    expect(order[order.length - 1]).toBe('speleodb_remove_detached_copy');
    expect(openDialog).not.toHaveBeenCalled();
    expect(surfaceSaveFailureMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a failed save detaches nothing and loads nothing', async () => {
    saveProjectMock.mockImplementation(async () => {
      order.push('save');
      return { success: false, error: 'disk full' };
    });

    const converted = await convertToUnmanagedStalx();

    expect(converted).toBe(false);
    expect(order).toEqual(['save']);
    expect(surfaceSaveFailureMock).toHaveBeenCalled();
  });

  it('a cancelled save dialog does nothing at all', async () => {
    saveDialogMock.mockResolvedValue(null);

    expect(await convertToUnmanagedStalx()).toBe(false);
    expect(order).toEqual([]);
  });

  it('a project that turned out unlinked keeps the old relocate contract', async () => {
    // No unlinked_copy_path: the save was an ordinary Save As that already
    // relocated the session. Nothing to detach, nothing to re-open.
    saveProjectMock.mockImplementation(async () => {
      order.push('save');
      return { success: true, saved_path: '/home/diver/kept.stalx' };
    });

    const converted = await convertToUnmanagedStalx();

    expect(converted).toBe(true);
    expect(order).toEqual(['save', 'refresh']);
    expect(loadProjectMock).not.toHaveBeenCalled();
  });

  it('a failed unlink reports and does not load the copy', async () => {
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      order.push(cmd);
      throw new Error('lock poisoned');
    });
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog } as never);

    const converted = await convertToUnmanagedStalx();

    expect(converted).toBe(false);
    expect(order).toEqual(['save', 'speleodb_unlink']);
    expect(loadProjectMock).not.toHaveBeenCalled();
    // Routed through the save-failure router, with its own Detach Failed title.
    expect(surfaceSaveFailureMock).toHaveBeenCalledWith(
      expect.stringContaining('detaching from SpeleoDB failed'),
      openDialog,
      expect.objectContaining({ title: expect.any(String) }),
    );
  });
});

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

describe('convertToUnmanagedStalx ordering', () => {
  let order: string[];
  let saveProjectMock: ReturnType<typeof vi.fn>;
  let loadProjectMock: ReturnType<typeof vi.fn>;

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
      return undefined;
    });
    useProjectStore.setState({
      project: { file_path: '/home/diver/source.stalx', created_at: 'first' },
      saveProject: saveProjectMock,
      loadProject: loadProjectMock,
    } as never);
    useSpeleoStore.setState({
      refreshLinkStatus: vi.fn(async () => {
        order.push('refresh');
      }),
    } as never);
    useUIStore.setState({ openDialog: vi.fn() } as never);
  });

  it('writes the copy, then unlinks, then loads the copy - in that order', async () => {
    const converted = await convertToUnmanagedStalx();

    expect(converted).toBe(true);
    expect(order).toEqual(['save', 'speleodb_unlink', 'refresh', 'load']);
    expect(loadProjectMock).toHaveBeenCalledWith('/home/diver/kept.stalx', { request: expect.any(Number) });
  });

  it('hands the original request and rescue source to the guarded switch without unlinking', async () => {
    saveProjectMock.mockImplementation(async () => {
      order.push('save');
      return {
        success: true,
        unlinked_copy_path: '/home/diver/rescue.stalx',
        warnings: [{ code: 'DETACHED_COPY' }],
      };
    });

    expect(await convertToUnmanagedStalx()).toBe(true);
    expect(order).toEqual(['save', 'load']);
    expect(loadProjectMock).toHaveBeenCalledWith('/home/diver/rescue.stalx', {
      request: expect.any(Number), rescueSource: '/home/diver/source.stalx',
    });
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
      useProjectStore.setState({ project: { ...useProjectStore.getState().project!, file_path: '/home/diver/kept.stalx' } });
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
    // Routed through the save-failure router (with its own Detach Failed title
    // and skipIntegrityRouting - the unlink reject ran no integrity re-check).
    expect(surfaceSaveFailureMock).toHaveBeenCalledWith(
      expect.stringContaining('detaching from SpeleoDB failed'),
      openDialog,
      expect.objectContaining({ skipIntegrityRouting: true }),
    );
  });
});

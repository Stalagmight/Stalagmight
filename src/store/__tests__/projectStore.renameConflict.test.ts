import { beforeEach, describe, expect, it, vi } from 'vitest';

import '../../i18n';
import i18n from '../../i18n';
import { useProjectStore } from '../projectStore';
import { useUIStore } from '../uiStore';
import { EXTERNALLY_MODIFIED, FILE_EXISTS, FILE_MISSING } from '../../utils/saveErrors';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
}));

/**
 * `setProjectNameForPath` routes `EXTERNALLY_MODIFIED` guard refusals through
 * `executeCommand` -> `surfaceCommandFailure`:
 * - renaming the currently open project opens `save-conflict` with
 *   `refreshRecents: true` (preserving modified / missing / exists variants);
 * - renaming a closed project (no project open, a different project open, or
 *   when the project switched while the rename was in flight) never opens
 *   `save-conflict` against the wrong session and instead shows a friendly,
 *   code-stripped toast.
 */
describe('projectStore setProjectNameForPath conflict routing', () => {
  let showToast: ReturnType<typeof vi.fn>;
  let openDialog: ReturnType<typeof vi.fn>;
  let refreshProjectState: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    refreshProjectState = vi.fn().mockResolvedValue(undefined);
    showToast = vi.fn();
    openDialog = vi.fn();
    useProjectStore.setState({
      project: null,
      refreshProjectState,
    } as Partial<ReturnType<typeof useProjectStore.getState>> as never);
    useUIStore.setState({
      showToast,
      openDialog,
      activeDialog: null,
      dialogData: {},
    } as Partial<ReturnType<typeof useUIStore.getState>> as never);
  });

  it.each([
    ['modified', `${EXTERNALLY_MODIFIED}: /caves/Demo.stalx was changed by another program`],
    ['missing', `${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: /caves/Demo.stalx was moved or deleted`],
    ['exists', `${EXTERNALLY_MODIFIED}: ${FILE_EXISTS}: /caves/Demo.stalx already exists`],
  ])('opens save-conflict dialog when renaming the open project hits %s', async (_kind, error) => {
    useProjectStore.setState({
      project: { file_path: '/caves/Demo.stalx', created_at: '2026-01-01T00:00:00Z', lines: [] },
    } as never);
    invokeIpcMock.mockResolvedValue({ success: false, error });

    const result = await useProjectStore.getState().setProjectNameForPath('/caves/Demo.stalx', 'Renamed');

    expect(result.success).toBe(false);
    expect(openDialog).toHaveBeenCalledWith('save-conflict', { error, refreshRecents: true });
    expect(showToast).not.toHaveBeenCalled();
  });

  it('shows a code-stripped toast without opening save-conflict when renaming a closed project', async () => {
    useProjectStore.setState({
      project: { file_path: '/caves/Other.stalx', created_at: '2026-01-01T00:00:00Z', lines: [] },
    } as never);
    invokeIpcMock.mockResolvedValue({
      success: false,
      error: `${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: /caves/Closed.stalx was moved or deleted`,
    });

    const result = await useProjectStore.getState().setProjectNameForPath('/caves/Closed.stalx', 'Renamed');

    expect(result.success).toBe(false);
    expect(openDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      i18n.t('globalView.metadata.renameConflict.missing'),
      'rename',
      'error',
    );
  });

  it('never opens save-conflict on a newly opened project when a closed rename fails mid-flight', async () => {
    // Closed rename starts with no project open; while in flight, user opens B.
    invokeIpcMock.mockImplementation(async () => {
      useProjectStore.setState({
        project: { file_path: '/caves/B.stalx', created_at: '2026-02-02T00:00:00Z', lines: [] },
      } as never);
      return {
        success: false,
        error: `${EXTERNALLY_MODIFIED}: /caves/B.stalx was changed by another program`,
      };
    });

    const result = await useProjectStore.getState().setProjectNameForPath('/caves/B.stalx', 'Renamed');

    expect(result.success).toBe(false);
    expect(openDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      i18n.t('globalView.metadata.renameConflict.changed'),
      'rename',
      'error',
    );
  });

  it('never opens save-conflict when the open project is closed mid-rename', async () => {
    useProjectStore.setState({
      project: { file_path: '/caves/A.stalx', created_at: '2026-01-01T00:00:00Z', lines: [] },
    } as never);
    invokeIpcMock.mockImplementation(async () => {
      useProjectStore.setState({ project: null } as never);
      return {
        success: false,
        error: `${EXTERNALLY_MODIFIED}: /caves/A.stalx was changed by another program`,
      };
    });

    const result = await useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed');

    expect(result.success).toBe(false);
    expect(openDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      i18n.t('globalView.metadata.renameConflict.changed'),
      'rename',
      'error',
    );
  });

  it('never opens save-conflict when the open project relocates to another path with the same created_at mid-rename', async () => {
    useProjectStore.setState({
      project: { file_path: '/caves/A.stalx', created_at: '2026-01-01T00:00:00Z', lines: [] },
    } as never);
    invokeIpcMock.mockImplementation(async () => {
      useProjectStore.setState({
        project: { file_path: '/caves/A-copy.stalx', created_at: '2026-01-01T00:00:00Z', lines: [] },
      } as never);
      return {
        success: false,
        error: `${EXTERNALLY_MODIFIED}: /caves/A.stalx was changed by another program`,
      };
    });

    const result = await useProjectStore.getState().setProjectNameForPath('/caves/A.stalx', 'Renamed');

    expect(result.success).toBe(false);
    expect(openDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      i18n.t('globalView.metadata.renameConflict.changed'),
      'rename',
      'error',
    );
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useProjectStore } from '../projectStore';
import { useSpeleoStore } from '../speleoStore';
import { useUIStore } from '../uiStore';
import { EDIT_REVERIFY_DIVERGED } from '../../utils/editErrors';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

/**
 * #840 S9: the backend reports a lost write lock once, to whichever editing
 * action comes next, so each of them must raise the prompt - and only that.
 */
describe('a lost write lock raises the prompt from every editing action', () => {
  const store = () => useProjectStore.getState();
  const actions: Array<[string, () => Promise<unknown>]> = [
    ['an ordinary command', () => store().moveLine(1, { x: 1, y: 2, z: 0 })],
    ['undo', () => store().undo()],
    ['redo', () => store().redo()],
    ['undo to a step', () => store().undoTo(1)],
    ['redo to a step', () => store().redoTo(1)],
    ['a rename from the project list', () => store().setProjectNameForPath('/p.stalx', 'New')],
    ['the entrance elevation', () => store().setSurfaceElevation(3)],
    ['an import', () => store().importLines([], null, null, 'Auto')],
    ['ignoring a warning', () => store().resolveWarning(1, 1, 'SHORT_SHOT')],
    ['un-ignoring a warning', () => store().unresolveWarning(1, 1, 'SHORT_SHOT')],
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    useProjectStore.setState({
      project: { file_path: '/p.stalx', created_at: 'p1', lines: [] } as never,
      refreshProjectState: vi.fn().mockResolvedValue(undefined),
      isDirty: false,
    });
    useSpeleoStore.setState({
      divergence: null,
      projectLinkKind: 'remote',
      link: { editState: 'editing', remoteState: 'synced', hasUnpushedEdits: false } as never,
    });
    useUIStore.setState({ activeDialog: null, toasts: [], view: 'single', appMode: 'survey', geometryMode: 'measured' } as never);
    invokeIpcMock.mockImplementation(async (command: string) => {
      const error = `${EDIT_REVERIFY_DIVERGED}: the SpeleoDB write lock is no longer held`;
      if (command.endsWith('resolve_warning')) throw error;
      return { success: false, error, warnings: [], line_ids: [] };
    });
  });

  it.each(actions)('%s', async (_name, act) => {
    await act();
    const speleo = useSpeleoStore.getState();
    expect(speleo.divergence).toBe('reverify');
    expect(speleo.link).toMatchObject({ editState: 'read-only', remoteState: 'conflict', hasUnpushedEdits: false });
    expect(useUIStore.getState().toasts).toEqual([]);
    expect(store().isDirty).toBe(false);
  });
});

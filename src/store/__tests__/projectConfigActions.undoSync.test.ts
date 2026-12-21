import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, type Config } from '../../types/config';
import { useProjectStore } from '../projectStore';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

const initialProjectState = useProjectStore.getState();

function configWithUndo(
  undo_history_limit: number,
  undo_mode: Config['speleodb']['undo_mode'] = defaultConfig.speleodb.undo_mode,
): Config {
  return {
    ...defaultConfig,
    general: { ...defaultConfig.general, undo_history_limit },
    speleodb: { ...defaultConfig.speleodb, undo_mode },
  };
}

beforeEach(() => {
  invokeIpcMock.mockReset();
  useProjectStore.setState({
    ...initialProjectState,
    config: configWithUndo(100),
    project: { id: 'p1', name: 'Test' } as never,
    canUndo: true,
    canRedo: true,
  });
});

afterEach(() => {
  useProjectStore.setState(initialProjectState, true);
});

describe('projectConfigActions undo state refresh (#841 C4)', () => {
  it('refreshes canUndo/canRedo when undo_history_limit changes with an open project', async () => {
    const next = configWithUndo(0);
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'get_config') return next;
      if (command === 'can_undo') return false;
      if (command === 'can_redo') return false;
      return undefined;
    });

    const result = await useProjectStore.getState().updateConfig(next);
    expect(result.success).toBe(true);
    expect(invokeIpcMock).toHaveBeenCalledWith('can_undo', undefined, expect.any(Object));
    expect(invokeIpcMock).toHaveBeenCalledWith('can_redo', undefined, expect.any(Object));
    expect(useProjectStore.getState().canUndo).toBe(false);
    expect(useProjectStore.getState().canRedo).toBe(false);
  });

  it('refreshes canUndo/canRedo when speleodb.undo_mode changes with an open project', async () => {
    const next = configWithUndo(100, 'disabled');
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'get_config') return next;
      if (command === 'can_undo') return true;
      if (command === 'can_redo') return false;
      return undefined;
    });

    const result = await useProjectStore.getState().updateConfig(next);
    expect(result.success).toBe(true);
    expect(useProjectStore.getState().canUndo).toBe(true);
    expect(useProjectStore.getState().canRedo).toBe(false);
  });

  it('skips undo availability refresh when no project is open or unrelated settings change', async () => {
    const unrelated: Config = {
      ...configWithUndo(100),
      general: { ...defaultConfig.general, auto_save: !defaultConfig.general.auto_save },
    };
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'get_config') return unrelated;
      return undefined;
    });

    await useProjectStore.getState().updateConfig(unrelated);
    expect(invokeIpcMock).not.toHaveBeenCalledWith('can_undo', undefined, expect.any(Object));

    useProjectStore.setState({ project: null });
    const nextLimit = configWithUndo(10);
    invokeIpcMock.mockImplementation(async (command: string) => {
      if (command === 'get_config') return nextLimit;
      return undefined;
    });

    await useProjectStore.getState().updateConfig(nextLimit);
    expect(invokeIpcMock).not.toHaveBeenCalledWith('can_undo', undefined, expect.any(Object));
  });
});

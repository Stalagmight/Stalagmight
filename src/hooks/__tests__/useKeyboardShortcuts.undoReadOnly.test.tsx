/**
 * Regression tests: keyboard Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z respect
 * project-level read-only restrictions (newer-version file and linked SpeleoDB
 * project without write lock), showing one deduplicated notice without firing
 * doomed undo/redo IPC calls or shortcut feedback toasts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/ipc')>()),
  invokeIpc: vi.fn(async () => ({ success: true, error: null })),
}));

import '../../i18n';
import i18n from '../../i18n';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { defaultConfig } from '../../types/config';
import { TOAST_KEYS } from '../../utils/toastKeys';

let undoSpy: ReturnType<typeof vi.fn>;
let redoSpy: ReturnType<typeof vi.fn>;

function fireShortcut(key: string, opts: { shiftKey?: boolean } = {}) {
  window.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      ctrlKey: true,
      shiftKey: opts.shiftKey ?? false,
      bubbles: true,
      cancelable: true,
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  undoSpy = vi.fn(async () => ({ success: true, error: null }));
  redoSpy = vi.fn(async () => ({ success: true, error: null }));
  useUIStore.setState({ toasts: [] });
  useUIStore.setState({
    appMode: 'survey',
    geometryMode: 'measured',
    activeDialog: null,
    screenOccupants: 0,
    placementMode: null,
    dataTableFullScreen: false,
  } as never);
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' } as never);
  useProjectStore.setState({
    project: { name: 'Synthetic', lines: [] } as never,
    config: { ...defaultConfig, general: { ...defaultConfig.general, shortcut_feedback: 'all' } },
    fileReadOnlyReason: null,
    canUndo: true,
    canRedo: true,
    undo: undoSpy,
    redo: redoSpy,
  } as never);
});

describe('useKeyboardShortcuts undo/redo project read-only guard (#841 C5)', () => {
  it('blocks Ctrl+Z and Ctrl+Y on a read-only newer-version file with one notice and no shortcut toast', () => {
    useProjectStore.setState({ fileReadOnlyReason: 'requires zz-future' } as never);
    renderHook(() => useKeyboardShortcuts());

    fireShortcut('z');
    fireShortcut('z');
    fireShortcut('y');
    fireShortcut('z', { shiftKey: true });

    expect(undoSpy).not.toHaveBeenCalled();
    expect(redoSpy).not.toHaveBeenCalled();
    const toasts = useUIStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
    expect(toasts[0]?.message).toBe(i18n.t('editGate.readOnlyFileNotice'));
  });

  it('blocks Ctrl+Z and Ctrl+Y on a read-only linked SpeleoDB project with one notice', () => {
    useSpeleoStore.setState({
      link: { editState: 'read-only' } as never,
      projectLinkKind: 'remote',
    } as never);
    renderHook(() => useKeyboardShortcuts());

    fireShortcut('z');
    fireShortcut('y');

    expect(undoSpy).not.toHaveBeenCalled();
    expect(redoSpy).not.toHaveBeenCalled();
    const toasts = useUIStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.key).toBe(TOAST_KEYS.EDIT_DISABLED);
    expect(toasts[0]?.message).toBe(i18n.t('editGate.readOnlyNotice'));
  });

  it('allows Ctrl+Z and Ctrl+Y on an editable local project (even in closureAdjusted view)', () => {
    useUIStore.setState({ geometryMode: 'closureAdjusted' } as never);
    renderHook(() => useKeyboardShortcuts());

    fireShortcut('z');
    fireShortcut('y');

    expect(undoSpy).toHaveBeenCalledTimes(1);
    expect(redoSpy).toHaveBeenCalledTimes(1);
  });

  it('allows Ctrl+Z and Ctrl+Y on a linked SpeleoDB project with the write lock held', () => {
    useSpeleoStore.setState({
      link: { editState: 'editing' } as never,
      projectLinkKind: 'remote',
    } as never);
    renderHook(() => useKeyboardShortcuts());

    fireShortcut('z');
    fireShortcut('y');

    expect(undoSpy).toHaveBeenCalledTimes(1);
    expect(redoSpy).toHaveBeenCalledTimes(1);
  });
});

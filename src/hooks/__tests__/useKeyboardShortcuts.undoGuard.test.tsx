/**
 * Global Undo/Redo empty-stack guard:
 * Pressing Ctrl+Z when `canUndo` is false or Ctrl+Y / Ctrl+Shift+Z when
 * `canRedo` is false must be a silent no-op on editable projects (preventing
 * native browser undo, dispatching no command, and showing no error or feedback
 * toast), while preserving the read-only file notice when the open file is
 * read-only.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useKeyboardShortcuts } from '../useKeyboardShortcuts';
import { useUIStore } from '../../store/uiStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { useProjectStore } from '../../store/projectStore';
import { defaultConfig } from '../../types/config';
import { READ_ONLY_FILE_NOTICE } from '../../utils/editErrors';
import { TOAST_KEYS } from '../../utils/toastKeys';
import type { CommandResult } from '../../types/ipc.generated';

const okResult = (): CommandResult => ({ success: true, warnings: [], error: null, line_ids: [] });
const failResult = (error: string): CommandResult => ({ success: false, warnings: [], error, line_ids: [] });

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({}),
}));

const initialProjectState = useProjectStore.getState();
const initialSpeleoState = useSpeleoStore.getState();
const initialUIState = useUIStore.getState();

function dispatchKey(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  useSpeleoStore.setState({ projectLinkKind: 'local', link: null });
  useUIStore.setState({
    activeDialog: null,
    dialogData: {},
    screenOccupants: 0,
    placementMode: null,
    dataTableFullScreen: false,
    activeTool: 'select',
    appMode: 'survey',
    geometryMode: 'measured',
  });
  useProjectStore.setState({
    config: {
      ...defaultConfig,
      general: {
        ...defaultConfig.general,
        shortcut_feedback: 'all',
      },
    },
    canUndo: false,
    canRedo: false,
    fileReadOnlyReason: null,
  });
});

afterEach(() => {
  useSpeleoStore.setState(initialSpeleoState);
  useProjectStore.setState(initialProjectState);
  useUIStore.setState(initialUIState);
});

describe('useKeyboardShortcuts undo/redo empty-stack guard', () => {
  it('is a silent no-op on Ctrl+Z when canUndo is false', () => {
    const undo = vi.fn(async () => failResult('Nothing to undo'));
    const redo = vi.fn(async () => failResult('Nothing to redo'));
    const showToast = vi.fn();

    useProjectStore.setState({ canUndo: false, canRedo: true, undo, redo });
    useUIStore.setState({ showToast });

    renderHook(() => useKeyboardShortcuts());
    const event = dispatchKey({ key: 'z', ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('is a silent no-op on Ctrl+Y and Ctrl+Shift+Z when canRedo is false', () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => failResult('Nothing to redo'));
    const showToast = vi.fn();

    useProjectStore.setState({ canUndo: true, canRedo: false, undo, redo });
    useUIStore.setState({ showToast });

    renderHook(() => useKeyboardShortcuts());
    const ctrlY = dispatchKey({ key: 'y', ctrlKey: true });
    const ctrlShiftZ = dispatchKey({ key: 'z', ctrlKey: true, shiftKey: true });

    expect(ctrlY.defaultPrevented).toBe(true);
    expect(ctrlShiftZ.defaultPrevented).toBe(true);
    expect(redo).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  it('dispatches undo and redo in Survey mode when stacks are non-empty', () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => okResult());
    const showToast = vi.fn();

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo });
    useUIStore.setState({ showToast });

    renderHook(() => useKeyboardShortcuts());
    dispatchKey({ key: 'z', ctrlKey: true });
    dispatchKey({ key: 'y', ctrlKey: true });
    dispatchKey({ key: 'z', ctrlKey: true, shiftKey: true });

    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenCalledTimes(3);
  });

  it('still blocks undo and redo outside Survey mode even when stacks are non-empty', () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => okResult());

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo });
    useUIStore.setState({ appMode: 'plan' });

    renderHook(() => useKeyboardShortcuts());
    dispatchKey({ key: 'z', ctrlKey: true });
    dispatchKey({ key: 'y', ctrlKey: true });

    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
  });

  it('still shows the read-only file notice on Ctrl+Z and Ctrl+Y when stacks are empty', () => {
    const undo = vi.fn(async () => failResult('READ_ONLY_FILE'));
    const redo = vi.fn(async () => failResult('READ_ONLY_FILE'));
    const showToast = vi.fn();

    useProjectStore.setState({
      canUndo: false,
      canRedo: false,
      fileReadOnlyReason: 'Created by a newer Stalagmight',
      undo,
      redo,
    });
    useUIStore.setState({ showToast });

    renderHook(() => useKeyboardShortcuts());
    dispatchKey({ key: 'z', ctrlKey: true });
    expect(undo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(READ_ONLY_FILE_NOTICE(), TOAST_KEYS.EDIT_DISABLED, 'warning');

    showToast.mockClear();
    dispatchKey({ key: 'y', ctrlKey: true });
    expect(redo).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(READ_ONLY_FILE_NOTICE(), TOAST_KEYS.EDIT_DISABLED, 'warning');
  });
});

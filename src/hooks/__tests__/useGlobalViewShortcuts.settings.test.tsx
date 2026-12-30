import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, fireEvent } from '@testing-library/react';
import { useGlobalViewShortcuts } from '../useGlobalViewShortcuts';
import { useUIStore } from '../../store/uiStore';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({}),
}));

describe('useGlobalViewShortcuts Cmd/Ctrl+, (#671)', () => {
  const setContextMenu = vi.fn();

  function mount(contextMenuVisible = false, isLoading = false) {
    return renderHook(() =>
      useGlobalViewShortcuts({
        selectedProjectId: null,
        multiSelectedIds: new Set<string>(),
        activeTab: 'list',
        recentProjects: [],
        loading: { isLoading },
        contextMenu: { visible: contextMenuVisible, x: 0, y: 0, projectPath: null },
        mapRef: { current: null },
        setSelectedProjectId: vi.fn(),
        setMultiSelectedIds: vi.fn(),
        setContextMenu,
        handleProjectOpen: vi.fn(),
        handleRemoveFromRecent: vi.fn().mockResolvedValue(undefined),
      }),
    );
  }

  beforeEach(() => {
    useUIStore.setState({ activeDialog: null, screenOccupants: 0 });
  });

  it('opens Settings on Ctrl+, even when focus is in an input (Home search)', () => {
    mount();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBe('settings');
    input.remove();
  });

  it('does not clobber an active dialog such as New Project', () => {
    useUIStore.setState({ activeDialog: 'new-project' });
    mount();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBe('new-project');
  });

  it('does not open Settings when an independent overlay occupies the screen', () => {
    useUIStore.setState({ screenOccupants: 1 });
    mount();
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('does not open Settings when a context menu is open or loading is active', () => {
    const first = mount(true, false);
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    first.unmount();

    const second = mount(false, true);
    fireEvent.keyDown(window, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    second.unmount();
  });
});

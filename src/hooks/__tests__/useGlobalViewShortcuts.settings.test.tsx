import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, fireEvent } from '@testing-library/react';
import { useGlobalViewShortcuts } from '../useGlobalViewShortcuts';
import { useUIStore } from '../../store/uiStore';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({}),
}));

describe('useGlobalViewShortcuts Cmd/Ctrl+, (#671)', () => {
  const setContextMenu = vi.fn();

  function mount(opts: { contextMenuVisible?: boolean; isLoading?: boolean; overlayOpen?: boolean } = {}) {
    return renderHook(() =>
      useGlobalViewShortcuts({
        selectedProjectId: null,
        multiSelectedIds: new Set<string>(),
        activeTab: 'list',
        recentProjects: [],
        loading: { isLoading: opts.isLoading ?? false },
        contextMenu: { visible: opts.contextMenuVisible ?? false, x: 0, y: 0, projectPath: null },
        overlayOpen: opts.overlayOpen ?? false,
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

  it('opens Settings on Ctrl+, and Meta+, even when focus is in an input (Home search)', () => {
    const view = mount();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    fireEvent.keyDown(input, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBe('settings');

    useUIStore.setState({ activeDialog: null });
    fireEvent.keyDown(document, { key: ',', metaKey: true });
    expect(useUIStore.getState().activeDialog).toBe('settings');
    input.remove();
    view.unmount();
  });

  it('does not clobber an active dialog such as New Project', () => {
    useUIStore.setState({ activeDialog: 'new-project' });
    const view = mount();
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBe('new-project');
    view.unmount();
  });

  it('does not open Settings when an independent overlay occupies the screen', () => {
    useUIStore.setState({ screenOccupants: 1 });
    const view = mount();
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    view.unmount();
  });

  it('does not open Settings when a Home-owned overlay (SpeleoDB menu / Remove Copy) or AppMenu dropdown is open', () => {
    const view = mount({ overlayOpen: true });
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    view.unmount();

    const dropdown = document.createElement('div');
    dropdown.setAttribute('data-dropdown-open', 'true');
    document.body.appendChild(dropdown);
    const view2 = mount();
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    view2.unmount();
    dropdown.remove();
  });

  it('does not open Settings when a context menu is open or loading is active', () => {
    const first = mount({ contextMenuVisible: true });
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    first.unmount();

    const second = mount({ isLoading: true });
    fireEvent.keyDown(document, { key: ',', ctrlKey: true });
    expect(useUIStore.getState().activeDialog).toBeNull();
    second.unmount();
  });
});

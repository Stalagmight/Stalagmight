/**
 * Demo finding V-5: in a file made with a newer Stalagmight the toolbar's
 * Import, Undo and Redo were plain `disabled` buttons with no title and no
 * tooltip, while the menu rows and the shortcuts said why. They now say why
 * the way the menu rows do (`DisabledReason`, the same component): the
 * button is `aria-disabled`, the reason shows on hover, and a click shows it
 * as the read-only notice, never the action. In an editable file nothing
 * changes. Injection: drop `reason` from the Undo dropdown, or the
 * `ImportReason` wrapper, and the first case fails.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: vi.fn(async () => []),
}));

import '../../../i18n';
import i18n from '../../../i18n';
import Toolbar from '../Toolbar';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { DISABLED_REASON_DELAY_MS } from '../../common/DisabledReason';

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const onImport = vi.fn();
const onUndo = vi.fn();
const onRedo = vi.fn();

function renderToolbar(overrides: { canUndo?: boolean; canRedo?: boolean; placementModeActive?: boolean } = {}) {
  render(
    <Toolbar
      menuItems={[]}
      onImport={onImport}
      onUndo={onUndo}
      onRedo={onRedo}
      canUndo={overrides.canUndo ?? true}
      canRedo={overrides.canRedo ?? false}
      placementModeActive={overrides.placementModeActive ?? false}
      dataTableFullScreen={false}
    />,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  useUIStore.setState({ toasts: [] });
  useUIStore.setState({ appMode: 'survey', geometryMode: 'measured' } as never);
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local', session: null } as never);
  useProjectStore.setState({ fileReadOnlyReason: null } as never);
});

describe('toolbar Import, Undo and Redo in a read-only file (V-5)', () => {
  it('say why on hover, and a click shows the notice instead of the action', () => {
    vi.useFakeTimers();
    try {
      useProjectStore.setState({ fileReadOnlyReason: 'requires zz-future' } as never);
      renderToolbar();
      const reason = i18n.t('editGate.readOnlyFileNotice');
      for (const id of ['toolbar-import-button', 'toolbar-undo-button', 'toolbar-redo-button']) {
        const button = screen.getByTestId(id);
        expect(button.getAttribute('aria-disabled'), id).toBe('true');
        expect(button.hasAttribute('disabled'), id).toBe(false);
        fireEvent.mouseEnter(button.parentElement!);
        act(() => {
          vi.advanceTimersByTime(DISABLED_REASON_DELAY_MS + 50);
        });
        expect(screen.getByTestId(`${id}-reason`), id).toHaveTextContent(reason);
        fireEvent.mouseLeave(button.parentElement!);
        act(() => {
          vi.advanceTimersByTime(50);
        });
        fireEvent.click(button);
      }
      expect(onImport).not.toHaveBeenCalled();
      expect(onUndo).not.toHaveBeenCalled();
      expect(onRedo).not.toHaveBeenCalled();
      const notices = useUIStore.getState().toasts.filter((toast) => toast.key === 'edit-disabled');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.message).toBe(reason);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides both history chevrons in a read-only file even when saved undo/redo history exists', () => {
    useProjectStore.setState({ fileReadOnlyReason: 'requires zz-future' } as never);
    renderToolbar({ canUndo: true, canRedo: true });
    for (const id of ['undo-chevron', 'redo-chevron']) {
      const chevron = screen.getByTestId(id);
      expect(chevron.className, id).toContain('invisible');
      expect(chevron.hasAttribute('data-history-toggle'), id).toBe(false);
      expect(chevron.hasAttribute('title'), id).toBe(false);
    }
  });

  it('stay as they were in an editable file', () => {
    renderToolbar();
    const importButton = screen.getByTestId('toolbar-import-button');
    expect(importButton.hasAttribute('aria-disabled')).toBe(false);
    fireEvent.click(importButton);
    expect(onImport).toHaveBeenCalledOnce();
    // Editable undo with history shows its chevron; empty redo hides its chevron.
    expect(screen.getByTestId('undo-chevron').className).not.toContain('invisible');
    expect(screen.getByTestId('undo-chevron').hasAttribute('data-history-toggle')).toBe(true);
    expect(screen.getByTestId('redo-chevron').className).toContain('invisible');
    expect(screen.getByTestId('redo-chevron').hasAttribute('data-history-toggle')).toBe(false);
    // Redo has nothing to redo: plainly disabled, no reason.
    expect(screen.getByTestId('toolbar-redo-button').hasAttribute('disabled')).toBe(true);
    expect(screen.queryByTestId('toolbar-redo-button-reason')).toBeNull();
  });

  it('gate Import, Undo and Redo with the SpeleoDB reason on a read-only linked project (#841 C5)', () => {
    vi.useFakeTimers();
    try {
      useSpeleoStore.setState({
        link: { editState: 'read-only' } as never,
        projectLinkKind: 'remote',
        session: null,
      } as never);
      renderToolbar();
      const reason = i18n.t('editGate.readOnlyNotice');
      for (const id of ['toolbar-import-button', 'toolbar-undo-button', 'toolbar-redo-button']) {
        const button = screen.getByTestId(id);
        expect(button.getAttribute('aria-disabled'), id).toBe('true');
        expect(button.hasAttribute('disabled'), id).toBe(false);
        fireEvent.mouseEnter(button.parentElement!);
        act(() => {
          vi.advanceTimersByTime(DISABLED_REASON_DELAY_MS + 50);
        });
        expect(screen.getByTestId(`${id}-reason`), id).toHaveTextContent(reason);
        fireEvent.mouseLeave(button.parentElement!);
        act(() => {
          vi.advanceTimersByTime(50);
        });
        fireEvent.click(button);
      }
      expect(onImport).not.toHaveBeenCalled();
      expect(onUndo).not.toHaveBeenCalled();
      expect(onRedo).not.toHaveBeenCalled();
      const notices = useUIStore.getState().toasts.filter((toast) => toast.key === 'edit-disabled');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.message).toBe(reason);
    } finally {
      vi.useRealTimers();
    }
  });

  it('enable Import and Undo when a linked SpeleoDB project holds the write lock', () => {
    useSpeleoStore.setState({
      link: { editState: 'editing' } as never,
      projectLinkKind: 'remote',
      session: null,
    } as never);
    renderToolbar();
    const undoButton = screen.getByTestId('toolbar-undo-button');
    expect(undoButton.hasAttribute('aria-disabled')).toBe(false);
    expect(undoButton.hasAttribute('disabled')).toBe(false);
    fireEvent.click(undoButton);
    expect(onUndo).toHaveBeenCalledOnce();
  });
});

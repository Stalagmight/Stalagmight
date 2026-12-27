/**
 * Regression coverage for Undo/Redo history dropdown shortcut direction handling:
 * - Pressing the opposite direction's shortcut while an Undo/Redo history menu
 *   is open (e.g. Ctrl+Y in an open Undo menu with an empty redo stack, or
 *   Ctrl+Z in an open Redo menu with an empty undo stack) must be a silent
 *   no-op: no command dispatched, no error dialog, and the open menu stays open.
 * - When both stacks have entries, opposite-direction shortcuts execute in the
 *   requested direction, refresh the open menu, and - if they fail - report the
 *   requested direction's title, verb, and top item details (never blaming the
 *   open panel's direction or top item).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(), getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)) }));

import '../../../i18n';
import UndoHistoryDropdown, { HISTORY_TOGGLE_ATTR } from '../UndoHistoryDropdown';
import { useProjectStore } from '../../../store/projectStore';
import { setHeldPaste, usePastePreviewStore } from '../../../store/pastePreviewStore';
import { changePastePreview, openPastePreview } from '../../common/SpreadsheetGrid/pastePreview';
import { useUIStore } from '../../../store/uiStore';
import { consumeSource } from '../../../utils/telemetry';
import { defaultConfig } from '../../../types/config';
import type { CommandResult, UndoHistoryItem } from '../../../types/ipc.generated';

const okResult = (): CommandResult => ({ success: true, warnings: [], error: null, line_ids: [] });
const failResult = (error: string): CommandResult => ({ success: false, warnings: [], error, line_ids: [] });

const UNDO_ITEM: UndoHistoryItem = {
  index: 0,
  description: 'Edit station comment on Main / A1',
  timestamp: '2026-06-01T10:00:00Z',
  commandType: 'edit_comment',
  previewData: { changes: [], additionalChanges: 0 },
};

const SECOND_UNDO_ITEM: UndoHistoryItem = {
  index: 1,
  description: 'Update shot length to 12.0m',
  timestamp: '2026-06-01T09:55:00Z',
  commandType: 'update_shot',
  previewData: { changes: [], additionalChanges: 0 },
};

const REDO_ITEM: UndoHistoryItem = {
  index: 0,
  description: 'Delete shot Far Room: 1 -> 2',
  timestamp: '2026-06-01T10:05:00Z',
  commandType: 'delete_shot',
  previewData: { changes: [], additionalChanges: 0 },
};

const initialProjectState = useProjectStore.getState();

beforeEach(() => {
  consumeSource();
  useUIStore.setState({
    activeDialog: null,
    dialogData: {},
    screenOccupants: 0,
    appMode: 'survey',
    placementMode: null,
  });
  useProjectStore.setState({
    config: defaultConfig,
    canUndo: false,
    canRedo: false,
  });
});

afterEach(() => {
  cleanup();
  useProjectStore.setState(initialProjectState);
});

function renderDropdown(mode: 'undo' | 'redo') {
  return render(
    <UndoHistoryDropdown
      mode={mode}
      disabled={false}
      onSingleAction={vi.fn()}
      testId={`toolbar-${mode}-button`}
      ariaLabel={mode === 'undo' ? 'Undo' : 'Redo'}
    >
      <span>
        <span data-testid={`${mode}-label`}>{mode === 'undo' ? 'Undo' : 'Redo'}</span>
        <span data-testid={`${mode}-chevron`} {...{ [HISTORY_TOGGLE_ATTR]: '' }}>v</span>
      </span>
    </UndoHistoryDropdown>,
  );
}

async function openMenu(mode: 'undo' | 'redo') {
  await act(async () => {
    fireEvent.click(screen.getByTestId(`${mode}-chevron`));
  });
  expect(await screen.findByTestId(`toolbar-${mode}-button-dropdown`)).toBeInTheDocument();
}

describe('UndoHistoryDropdown shortcut direction handling', () => {
  it('does nothing and reports no error on Ctrl+Y or Ctrl+Shift+Z in an open Undo menu when redo stack is empty', async () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => failResult('Nothing to redo'));
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => []);

    useProjectStore.setState({ canUndo: true, canRedo: false, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    const ctrlY = new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true });
    const ctrlShiftZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });

    await act(async () => {
      document.dispatchEvent(ctrlY);
      document.dispatchEvent(ctrlShiftZ);
    });

    expect(ctrlY.defaultPrevented).toBe(true);
    expect(ctrlShiftZ.defaultPrevented).toBe(true);
    expect(redo).not.toHaveBeenCalled();
    expect(undo).not.toHaveBeenCalled();
    expect(getRedoStack).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(screen.getByTestId('toolbar-undo-button-dropdown')).toBeInTheDocument();
  });

  it('steps a paste held on screen first, by key and by click, with the menu open', async () => {
    const at = { row: 0, colKey: 'length' };
    const held = openPastePreview([{ row: 0, colKey: 'length', input: { text: '0' }, verdict: { state: 'same' } }], String, {
      selection: { anchor: at, focus: at, active: at }, top: 0, left: 0,
    });
    const undo = vi.fn(async () => okResult());
    useProjectStore.setState({ project: {} as never, projectOpenGeneration: 3, canUndo: true, canRedo: false, undo, getUndoStack: vi.fn(async () => [UNDO_ITEM]) });
    renderDropdown('undo');
    await openMenu('undo');
    act(() => usePastePreviewStore.setState({ shown: 'data' }));
    act(() => setHeldPaste('data', changePastePreview(held, new Map([[held.cells[0]!, { ...held.cells[0]!, input: { text: '4' } }]]), null)));
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })));
    expect(usePastePreviewStore.getState().held.data!.value.cells[0]!.input.text).toBe('0');
    act(() => void document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true })));
    expect(usePastePreviewStore.getState().held.data!.value.cells[0]!.input.text).toBe('4');
    fireEvent.click(screen.getByTestId('undo-label'));
    fireEvent.click(screen.getByTestId('undo-label'));
    expect(usePastePreviewStore.getState().held).toEqual({});
    expect(undo).not.toHaveBeenCalled();
    usePastePreviewStore.setState({ shown: null });
  });

  it('does nothing and reports no error on Ctrl+Z in an open Redo menu when undo stack is empty', async () => {
    const undo = vi.fn(async () => failResult('Nothing to undo'));
    const redo = vi.fn(async () => okResult());
    const getUndoStack = vi.fn(async () => []);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);

    useProjectStore.setState({ canUndo: false, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('redo');
    await openMenu('redo');

    const ctrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(ctrlZ);
    });

    expect(ctrlZ.defaultPrevented).toBe(true);
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
    expect(getUndoStack).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(screen.getByTestId('toolbar-redo-button-dropdown')).toBeInTheDocument();
  });

  it('redoes and refreshes an open Undo menu when both stacks have entries', async () => {
    let undoStack: UndoHistoryItem[] = [UNDO_ITEM];
    let redoStack: UndoHistoryItem[] = [REDO_ITEM];

    const getUndoStack = vi.fn(async () => undoStack);
    const getRedoStack = vi.fn(async () => redoStack);
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => {
      const moved = redoStack[0]!;
      redoStack = [];
      undoStack = [
        { ...moved, index: 0 },
        { ...UNDO_ITEM, index: 1 },
      ];
      useProjectStore.setState({ canUndo: true, canRedo: false });
      return okResult();
    });

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });
    expect(undo).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(screen.getByTestId('toolbar-undo-button-dropdown')).toBeInTheDocument();
    expect(screen.getByTestId('toolbar-undo-button-item-0')).toHaveTextContent(REDO_ITEM.description);
    expect(screen.getByTestId('toolbar-undo-button-item-1')).toHaveTextContent(UNDO_ITEM.description);
  });

  it('undoes and refreshes an open Redo menu when both stacks have entries', async () => {
    let undoStack: UndoHistoryItem[] = [UNDO_ITEM];
    let redoStack: UndoHistoryItem[] = [REDO_ITEM];

    const getUndoStack = vi.fn(async () => undoStack);
    const getRedoStack = vi.fn(async () => redoStack);
    const redo = vi.fn(async () => okResult());
    const undo = vi.fn(async () => {
      const moved = undoStack[0]!;
      undoStack = [];
      redoStack = [
        { ...moved, index: 0 },
        { ...REDO_ITEM, index: 1 },
      ];
      useProjectStore.setState({ canUndo: false, canRedo: true });
      return okResult();
    });

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('redo');
    await openMenu('redo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(undo).toHaveBeenCalledTimes(1);
    });
    expect(redo).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
    expect(screen.getByTestId('toolbar-redo-button-dropdown')).toBeInTheDocument();
    expect(screen.getByTestId('toolbar-redo-button-item-0')).toHaveTextContent(UNDO_ITEM.description);
    expect(screen.getByTestId('toolbar-redo-button-item-1')).toHaveTextContent(REDO_ITEM.description);
  });

  it('reports Redo failure with redo item details when Ctrl+Y fails from an open Undo menu', async () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => failResult('Shot conflict'));
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(useUIStore.getState().activeDialog).toBe('error');
    });

    const dialogData = useUIStore.getState().dialogData as { title?: string; message?: string };
    expect(dialogData.title).toBe('Redo failed');
    expect(dialogData.message).toContain(`Failed to redo action: "${REDO_ITEM.description}"`);
    expect(dialogData.message).toContain('Reason: Shot conflict');
    expect(dialogData.message).toContain(`Command type: ${REDO_ITEM.commandType}`);
    expect(dialogData.message).not.toContain(UNDO_ITEM.description);
    expect(dialogData.message).not.toContain(UNDO_ITEM.commandType);
    expect(dialogData.message).not.toContain('Failed to undo');
  });

  it('reports Undo failure with undo item details when Ctrl+Z throws from an open Redo menu', async () => {
    const undo = vi.fn(async (): Promise<CommandResult> => {
      throw new Error('Backend rejected undo');
    });
    const redo = vi.fn(async () => okResult());
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('redo');
    await openMenu('redo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(useUIStore.getState().activeDialog).toBe('error');
    });

    const dialogData = useUIStore.getState().dialogData as { title?: string; message?: string };
    expect(dialogData.title).toBe('Undo failed');
    expect(dialogData.message).toContain(`Failed to undo action: "${UNDO_ITEM.description}"`);
    expect(dialogData.message).toContain('Reason: Backend rejected undo');
    expect(dialogData.message).toContain(`Command type: ${UNDO_ITEM.commandType}`);
    expect(dialogData.message).not.toContain(REDO_ITEM.description);
    expect(dialogData.message).not.toContain(REDO_ITEM.commandType);
    expect(dialogData.message).not.toContain('Failed to redo');
  });

  it('skips a second rapid Ctrl+Y once the single redo entry has been consumed', async () => {
    let undoStack: UndoHistoryItem[] = [UNDO_ITEM, SECOND_UNDO_ITEM];
    let redoStack: UndoHistoryItem[] = [REDO_ITEM];
    let resolveFirstRedo!: () => void;

    const getUndoStack = vi.fn(async () => undoStack);
    const getRedoStack = vi.fn(async () => redoStack);
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(
      () =>
        new Promise<CommandResult>((resolve) => {
          resolveFirstRedo = () => {
            redoStack = [];
            undoStack = [REDO_ITEM, UNDO_ITEM, SECOND_UNDO_ITEM].map((item, i) => ({ ...item, index: i }));
            useProjectStore.setState({ canUndo: true, canRedo: false });
            resolve(okResult());
          };
        }),
    );

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    // Press Ctrl+Y twice before the first redo completes.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      resolveFirstRedo();
    });

    // Wait for refresh to finish and confirm the second queued Ctrl+Y was skipped silently.
    await waitFor(() => {
      expect(screen.getByTestId('toolbar-undo-button-item-0')).toHaveTextContent(REDO_ITEM.description);
    });
    expect(redo).toHaveBeenCalledTimes(1);
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('skips cleanly if backend reports an empty opposite stack despite stale canRedo', async () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => failResult('Nothing to redo'));
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => []);

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(getRedoStack).toHaveBeenCalledTimes(1);
    });
    expect(redo).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('does not intercept or dispatch shortcuts while a modal dialog is open', async () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => okResult());
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);

    useProjectStore.setState({ canUndo: true, canRedo: true, undo, redo, getUndoStack, getRedoStack });
    renderDropdown('undo');
    await openMenu('undo');

    useUIStore.setState({ activeDialog: 'error' });
    const ctrlZ = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.dispatchEvent(ctrlZ);
    });

    expect(ctrlZ.defaultPrevented).toBe(false);
    expect(undo).not.toHaveBeenCalled();
    expect(redo).not.toHaveBeenCalled();
  });

  it('honors custom redo shortcut bindings configured in settings', async () => {
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => okResult());
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);

    useProjectStore.setState({
      config: {
        ...defaultConfig,
        shortcuts: {
          ...defaultConfig.shortcuts,
          redo: ['Alt+R'],
        },
      },
      canUndo: true,
      canRedo: true,
      undo,
      redo,
      getUndoStack,
      getRedoStack,
    });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', altKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });
    expect(undo).not.toHaveBeenCalled();
  });

  it('closes an open Undo menu when external state drains the undo stack', async () => {
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    useProjectStore.setState({ canUndo: true, canRedo: false, getUndoStack });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      useProjectStore.setState({ canUndo: false });
    });

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
  });

  it('drops data-dropdown-open while a modal dialog is open so Escape is not deadlocked', async () => {
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    useProjectStore.setState({ canUndo: true, canRedo: false, getUndoStack });
    renderDropdown('undo');
    await openMenu('undo');

    const dropdown = screen.getByTestId('toolbar-undo-button-dropdown');
    expect(dropdown).toHaveAttribute('data-dropdown-open');

    // Open a modal dialog above the open dropdown (e.g. ErrorDialog on failure).
    await act(async () => {
      useUIStore.setState({ activeDialog: 'error' });
    });
    expect(dropdown).not.toHaveAttribute('data-dropdown-open');

    // Escape while modal is open must leave the dropdown alone so DialogWrapper handles it.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(screen.getByTestId('toolbar-undo-button-dropdown')).toBeInTheDocument();

    // Once the modal closes, data-dropdown-open returns and Escape closes the dropdown.
    await act(async () => {
      useUIStore.setState({ activeDialog: null });
    });
    expect(dropdown).toHaveAttribute('data-dropdown-open');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
  });

  it('stamps keyboard telemetry source on redo rather than letting getRedoStack consume it', async () => {
    let sourceAtGetRedoStack = 'unset';
    let sourceAtRedo = 'unset';
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => {
      sourceAtGetRedoStack = consumeSource();
      return [REDO_ITEM];
    });
    const redo = vi.fn(async () => {
      sourceAtRedo = consumeSource();
      return okResult();
    });

    useProjectStore.setState({ canUndo: true, canRedo: true, getUndoStack, getRedoStack, redo });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });
    expect(sourceAtGetRedoStack).toBe('unknown');
    expect(sourceAtRedo).toBe('keyboard');
  });

  it('aborts opposite-direction dispatch if the open project switches while fetching the opposite stack', async () => {
    let resolveRedoStack!: (items: UndoHistoryItem[]) => void;
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(
      () => new Promise<UndoHistoryItem[]>((resolve) => {
        resolveRedoStack = resolve;
      }),
    );
    const redo = vi.fn(async () => okResult());

    useProjectStore.setState({
      project: { ...(initialProjectState.project ?? {}), created_at: '2026-06-01T00:00:00Z' } as typeof initialProjectState.project,
      canUndo: true,
      canRedo: true,
      getUndoStack,
      getRedoStack,
      redo,
    });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(getRedoStack).toHaveBeenCalledTimes(1);
    });

    // Switch project before getRedoStack resolves.
    await act(async () => {
      useProjectStore.setState({
        project: { ...(initialProjectState.project ?? {}), created_at: '2026-06-02T00:00:00Z' } as typeof initialProjectState.project,
      });
      resolveRedoStack([REDO_ITEM]);
    });

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
    expect(redo).not.toHaveBeenCalled();
  });

  it('closes the Undo menu if canUndo flips false during an in-flight empty opposite-stack read', async () => {
    let resolveRedoStack!: (items: UndoHistoryItem[]) => void;
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(
      () => new Promise<UndoHistoryItem[]>((resolve) => {
        resolveRedoStack = resolve;
      }),
    );
    const redo = vi.fn(async () => okResult());

    useProjectStore.setState({ canUndo: true, canRedo: true, getUndoStack, getRedoStack, redo });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(getRedoStack).toHaveBeenCalledTimes(1);
    });

    // Drain undo availability while processQueue holds isActionInProgressRef.
    await act(async () => {
      useProjectStore.setState({ canUndo: false });
      resolveRedoStack([]);
    });

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
    expect(redo).not.toHaveBeenCalled();
  });

  it('aborts cleanly if getRedoStack rejects after projectOpenGeneration advances', async () => {
    let rejectRedoStack!: (err: Error) => void;
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(
      () => new Promise<UndoHistoryItem[]>((_resolve, reject) => {
        rejectRedoStack = reject;
      }),
    );
    const redo = vi.fn(async () => okResult());

    useProjectStore.setState({
      projectOpenGeneration: 1,
      canUndo: true,
      canRedo: true,
      getUndoStack,
      getRedoStack,
      redo,
    });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(getRedoStack).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      useProjectStore.setState({ projectOpenGeneration: 2 });
      rejectRedoStack(new Error('Project closed'));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
    expect(redo).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('does not show an error dialog when projectOpenGeneration advances while redo is in flight', async () => {
    let resolveRedo!: (res: CommandResult) => void;
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);
    const redo = vi.fn(
      () => new Promise<CommandResult>((resolve) => {
        resolveRedo = resolve;
      }),
    );

    useProjectStore.setState({
      projectOpenGeneration: 1,
      canUndo: true,
      canRedo: true,
      getUndoStack,
      getRedoStack,
      redo,
    });
    renderDropdown('undo');
    await openMenu('undo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });

    await act(async () => {
      useProjectStore.setState({ projectOpenGeneration: 2 });
      resolveRedo(failResult('Project changed'));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
    expect(useUIStore.getState().activeDialog).toBeNull();
  });

  it('dispatches only once when both Undo and Redo dropdowns are open simultaneously', async () => {
    const getUndoStack = vi.fn(async () => [UNDO_ITEM]);
    const getRedoStack = vi.fn(async () => [REDO_ITEM]);
    const undo = vi.fn(async () => okResult());
    const redo = vi.fn(async () => okResult());

    useProjectStore.setState({ canUndo: true, canRedo: true, getUndoStack, getRedoStack, undo, redo });
    render(
      <>
        <UndoHistoryDropdown mode="undo" disabled={false} onSingleAction={vi.fn()} testId="toolbar-undo-button" ariaLabel="Undo">
          <span>
            <span data-testid="undo-label">Undo</span>
            <span data-testid="undo-chevron" {...{ [HISTORY_TOGGLE_ATTR]: '' }}>v</span>
          </span>
        </UndoHistoryDropdown>
        <UndoHistoryDropdown mode="redo" disabled={false} onSingleAction={vi.fn()} testId="toolbar-redo-button" ariaLabel="Redo">
          <span>
            <span data-testid="redo-label">Redo</span>
            <span data-testid="redo-chevron" {...{ [HISTORY_TOGGLE_ATTR]: '' }}>v</span>
          </span>
        </UndoHistoryDropdown>
      </>,
    );

    await openMenu('undo');
    await openMenu('redo');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    await waitFor(() => {
      expect(redo).toHaveBeenCalledTimes(1);
    });
    expect(undo).not.toHaveBeenCalled();
  });
});

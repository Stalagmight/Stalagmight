/**
 * Component tests for #841 C5: UndoHistoryDropdown under read-only restrictions
 * and late loss of editing rights.
 *
 * Verifies:
 * - Store-handled refusals (EDIT_DISABLED, READ_ONLY_FILE, EDIT_REVERIFY_DIVERGED)
 *   close the dropdown instead of opening the generic Error dialog on top of the
 *   store's already-surfaced notice or divergence prompt.
 * - Non-refusal failures still open the Error dialog as before.
 * - Flipping `disabled` true while the dropdown is open closes it automatically.
 * - Disabled trigger with `reason` shows the single blocked notice on click and
 *   suppresses hover/ArrowDown opening.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: vi.fn(async () => ({ success: false, error: 'unexpected' })),
}));

import '../../../i18n';
import UndoHistoryDropdown from '../UndoHistoryDropdown';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { EDIT_DISABLED, EDIT_REVERIFY_DIVERGED, READ_ONLY_FILE } from '../../../utils/editErrors';
import type { CommandResult, UndoHistoryItem } from '../../../types/commands';

const SAMPLE_ITEMS: UndoHistoryItem[] = [
  {
    index: 0,
    description: 'Edit station comment',
    commandType: 'update_station_comment',
    timestamp: null,
    previewData: null,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  useUIStore.getState().clearToast();
  useUIStore.setState({ activeDialog: null, dialogData: null } as never);
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local', divergence: null } as never);
  useProjectStore.setState({
    canUndo: true,
    canRedo: true,
    getUndoStack: vi.fn(async () => SAMPLE_ITEMS),
    getRedoStack: vi.fn(async () => SAMPLE_ITEMS),
    undo: vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult),
    redo: vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult),
    undoTo: vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult),
    redoTo: vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult),
  });
});

async function openDropdownByKeyboard(testId: string) {
  const trigger = screen.getByTestId(testId);
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  await screen.findByTestId(`${testId}-dropdown`);
}

describe('UndoHistoryDropdown read-only refusal handling (#841 C5)', () => {
  it.each([
    ['EDIT_DISABLED', `${EDIT_DISABLED}: Undo is disabled: this SpeleoDB project is open read-only.`],
    ['READ_ONLY_FILE', `${READ_ONLY_FILE}: This file was created by a newer Stalagmight.`],
    ['EDIT_REVERIFY_DIVERGED', `${EDIT_REVERIFY_DIVERGED}: Your write lock is no longer held.`],
  ])('closes dropdown without opening the generic error dialog on %s', async (_label, error) => {
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog } as never);
    useProjectStore.setState({
      undoTo: vi.fn(async (): Promise<CommandResult> => ({ success: false, error }) as CommandResult),
    });

    render(
      <UndoHistoryDropdown
        mode="undo"
        disabled={false}
        onSingleAction={vi.fn()}
        testId="toolbar-undo-button"
        ariaLabel="Undo"
      >
        Undo
      </UndoHistoryDropdown>,
    );

    await openDropdownByKeyboard('toolbar-undo-button');
    fireEvent.click(screen.getByTestId('toolbar-undo-button-item-0'));

    await waitFor(() => {
      expect(useProjectStore.getState().undoTo).toHaveBeenCalledWith(0);
    });
    expect(openDialog).not.toHaveBeenCalled();
    expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
  });

  it('still opens the generic error dialog on a non-refusal undo failure', async () => {
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog } as never);
    useProjectStore.setState({
      undoTo: vi.fn(
        async (): Promise<CommandResult> => ({ success: false, error: 'Snapshot checksum mismatch' }) as CommandResult,
      ),
    });

    render(
      <UndoHistoryDropdown
        mode="undo"
        disabled={false}
        onSingleAction={vi.fn()}
        testId="toolbar-undo-button"
        ariaLabel="Undo"
      >
        Undo
      </UndoHistoryDropdown>,
    );

    await openDropdownByKeyboard('toolbar-undo-button');
    fireEvent.click(screen.getByTestId('toolbar-undo-button-item-0'));

    await waitFor(() => {
      expect(openDialog).toHaveBeenCalledWith(
        'error',
        expect.objectContaining({
          message: expect.stringContaining('Snapshot checksum mismatch'),
        }),
      );
    });
  });

  it('closes an already-open dropdown when disabled flips true (late lock loss)', async () => {
    const { rerender } = render(
      <UndoHistoryDropdown
        mode="undo"
        disabled={false}
        onSingleAction={vi.fn()}
        testId="toolbar-undo-button"
        ariaLabel="Undo"
      >
        Undo
      </UndoHistoryDropdown>,
    );

    await openDropdownByKeyboard('toolbar-undo-button');
    expect(screen.getByTestId('toolbar-undo-button-dropdown')).toBeInTheDocument();

    rerender(
      <UndoHistoryDropdown
        mode="undo"
        disabled
        reason="This project is open read-only - click Start editing to take the write lock."
        onSingleAction={vi.fn()}
        testId="toolbar-undo-button"
        ariaLabel="Undo"
      >
        Undo
      </UndoHistoryDropdown>,
    );

    await waitFor(() => {
      expect(screen.queryByTestId('toolbar-undo-button-dropdown')).toBeNull();
    });
  });

  it('keeps ArrowDown and hover inert when disabled with a reason, and click shows one blocked notice', async () => {
    const onSingleAction = vi.fn();
    const reason = 'This project is open read-only - click Start editing to take the write lock.';
    render(
      <UndoHistoryDropdown
        mode="redo"
        disabled
        reason={reason}
        onSingleAction={onSingleAction}
        testId="toolbar-redo-button"
        ariaLabel="Redo"
      >
        Redo
      </UndoHistoryDropdown>,
    );

    const trigger = screen.getByTestId('toolbar-redo-button');
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('toolbar-redo-button-dropdown')).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(trigger);
    expect(onSingleAction).not.toHaveBeenCalled();
    const notices = useUIStore.getState().toasts.filter((t) => t.key === 'edit-disabled');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toBe(reason);
  });
});

/**
 * P8 (#844): re-entering an already-open UndoHistoryDropdown during the 100ms
 * close grace window cancels the close timer without scheduling a duplicate
 * getUndoStack / getRedoStack fetch.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(), getErrorMessage: String }));

import '../../../i18n';
import UndoHistoryDropdown from '../UndoHistoryDropdown';
import { useProjectStore } from '../../../store/projectStore';
import type { UndoHistoryItem } from '../../../types/ipc.generated';

const ITEMS: UndoHistoryItem[] = [
  {
    index: 0,
    description: 'Update shot Main: 0 -> 1',
    timestamp: '2026-06-15T10:00:00Z',
    commandType: 'update_shot',
    previewData: {
      changes: [{ field: 'Length', oldValue: '10.00', newValue: '12.50' }],
      additionalChanges: 0,
    },
  },
];

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

it('cancels close without re-fetching when re-entering an already-open dropdown', async () => {
  vi.useFakeTimers();
  const getUndoStack = vi.fn(async () => ITEMS);
  useProjectStore.setState({ getUndoStack, canUndo: true });

  render(
    <UndoHistoryDropdown mode="undo" disabled={false} onSingleAction={vi.fn()} testId="undo" ariaLabel="Undo">
      Undo
    </UndoHistoryDropdown>,
  );

  const button = screen.getByTestId('undo');
  const container = button.parentElement!;

  // Hover opens the dropdown after 300ms with a single fetch.
  fireEvent.mouseEnter(container);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350);
  });
  expect(screen.getByTestId('undo-dropdown')).toBeInTheDocument();
  expect(getUndoStack).toHaveBeenCalledTimes(1);

  // Brief leave (< 100ms) followed by re-entry cancels the close timer and must
  // not trigger another backend fetch after 300ms.
  fireEvent.mouseLeave(container);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(40);
  });
  fireEvent.mouseEnter(container);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });

  expect(screen.getByTestId('undo-dropdown')).toBeInTheDocument();
  expect(getUndoStack).toHaveBeenCalledTimes(1);
});

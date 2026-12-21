/**
 * Demo finding I-11: the chevron inside the Undo / Redo button reads as "show
 * the list", so a click on it opens the history; only a click on the rest of
 * the button performs the single undo. Injection: dropping the
 * `HISTORY_TOGGLE_ATTR` branch from `handleButtonClick` makes the chevron
 * click undo (the first test fails on `onSingleAction`).
 */
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(), getErrorMessage: String }));

import '../../../i18n';
import UndoHistoryDropdown, { HISTORY_TOGGLE_ATTR } from '../UndoHistoryDropdown';
import { useProjectStore } from '../../../store/projectStore';
import type { UndoHistoryItem } from '../../../types/ipc.generated';

const ITEMS: UndoHistoryItem[] = [
  {
    index: 0,
    description: 'Delete shot Far Room: 1 → 2',
    timestamp: null,
    commandType: 'delete_shot',
    previewData: { changes: [], additionalChanges: 0 },
  },
];

afterEach(() => {
  cleanup();
});

function renderUndo(onSingleAction: () => void) {
  useProjectStore.setState({ getUndoStack: vi.fn(async () => ITEMS), canUndo: true });
  render(
    <UndoHistoryDropdown mode="undo" disabled={false} onSingleAction={onSingleAction} testId="undo" ariaLabel="Undo">
      <span>
        <span data-testid="label">Undo</span>
        <span data-testid="chevron" {...{ [HISTORY_TOGGLE_ATTR]: '' }}>v</span>
      </span>
    </UndoHistoryDropdown>,
  );
}

it('opens the history on a chevron click and does not undo', async () => {
  const onSingleAction = vi.fn();
  renderUndo(onSingleAction);
  await act(async () => {
    fireEvent.click(screen.getByTestId('chevron'));
  });
  expect(await screen.findByTestId('undo-dropdown')).toBeInTheDocument();
  expect(screen.getByTestId('undo-item-0')).toHaveTextContent('Delete shot Far Room');
  expect(onSingleAction).not.toHaveBeenCalled();

  // A second click on the chevron keeps the list open (it never toggles it
  // shut under a pointer that hovered it open).
  await act(async () => {
    fireEvent.click(screen.getByTestId('chevron'));
  });
  expect(screen.getByTestId('undo-dropdown')).toBeInTheDocument();
  expect(onSingleAction).not.toHaveBeenCalled();
});

it('still undoes once on a click on the rest of the button', async () => {
  const onSingleAction = vi.fn();
  renderUndo(onSingleAction);
  await act(async () => {
    fireEvent.click(screen.getByTestId('label'));
  });
  expect(onSingleAction).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('undo-dropdown')).toBeNull();
});

it('built-in chevron opens history on click, stays full-height/flush-right, and hides when disabled or read-only (#841 U8)', async () => {
  const onSingleAction = vi.fn();
  useProjectStore.setState({ getUndoStack: vi.fn(async () => ITEMS), canUndo: true });

  const { rerender } = render(
    <UndoHistoryDropdown
      mode="undo"
      disabled={false}
      onSingleAction={onSingleAction}
      testId="undo"
      chevronTestId="undo-chevron"
      ariaLabel="Undo"
    >
      Undo
    </UndoHistoryDropdown>,
  );

  const button = screen.getByTestId('undo');
  const chevron = screen.getByTestId('undo-chevron');
  expect(button.className).toContain('items-stretch');
  expect(button.className).not.toContain('px-3');
  expect(chevron.className).toContain('self-stretch');
  expect(chevron.className).not.toContain('invisible');
  expect(chevron.hasAttribute(HISTORY_TOGGLE_ATTR)).toBe(true);
  expect(chevron.getAttribute('title')).toBeTruthy();

  await act(async () => {
    fireEvent.click(chevron);
  });
  expect(await screen.findByTestId('undo-dropdown')).toBeInTheDocument();
  expect(onSingleAction).not.toHaveBeenCalled();

  // Read-only file disables Undo with a reason: chevron must hide while staying in layout.
  rerender(
    <UndoHistoryDropdown
      mode="undo"
      disabled={true}
      reason="Read-only file"
      onSingleAction={onSingleAction}
      testId="undo"
      chevronTestId="undo-chevron"
      ariaLabel="Undo"
    >
      Undo
    </UndoHistoryDropdown>,
  );
  // Switching `explained` wraps the button in DisabledReason, mounting a fresh node.
  const readOnlyChevron = screen.getByTestId('undo-chevron');
  expect(readOnlyChevron.className).toContain('invisible');
  expect(readOnlyChevron.hasAttribute(HISTORY_TOGGLE_ATTR)).toBe(false);
  expect(readOnlyChevron.hasAttribute('title')).toBe(false);

  // Linked-history affordance (`hoverableWhenEmpty`) keeps the chevron visible
  // when empty and not blocked by file access, and hides it when file access blocks it.
  rerender(
    <UndoHistoryDropdown
      mode="undo"
      disabled={true}
      hoverableWhenEmpty={true}
      onSingleAction={onSingleAction}
      testId="undo"
      chevronTestId="undo-chevron"
      ariaLabel="Undo"
    >
      Undo
    </UndoHistoryDropdown>,
  );
  expect(screen.getByTestId('undo-chevron').className).not.toContain('invisible');

  rerender(
    <UndoHistoryDropdown
      mode="undo"
      disabled={true}
      hoverableWhenEmpty={true}
      reason="Read-only file"
      onSingleAction={onSingleAction}
      testId="undo"
      chevronTestId="undo-chevron"
      ariaLabel="Undo"
    >
      Undo
    </UndoHistoryDropdown>,
  );
  expect(screen.getByTestId('undo-chevron').className).toContain('invisible');
});

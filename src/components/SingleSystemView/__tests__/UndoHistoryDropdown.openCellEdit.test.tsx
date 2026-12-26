/**
 * #918: the toolbar's Undo with a table cell still being edited. The press used
 * to blur the editor shut and the click then undid the edit BEFORE it. The
 * click now takes back the open editor; the history waits for the next one.
 * Injection: drop `cancelOpenCellEdit` from `handleButtonClick` (the first test
 * undoes) or `keepCellEditOpen` (the press is not prevented, so the blur wins).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(), getErrorMessage: String }));

import '../../../i18n';
import UndoHistoryDropdown from '../UndoHistoryDropdown';
import { holdUndoRepeats, trackOpenCellEdit } from '../../common/SpreadsheetGrid/openCellEdit';
import { useProjectStore } from '../../../store/projectStore';
import type { UndoHistoryItem } from '../../../types/ipc.generated';

const ITEMS: UndoHistoryItem[] = [0, 1].map((index) => ({
  index,
  description: `Edit shot ${index}`,
  timestamp: null,
  commandType: 'update_shot',
  previewData: { changes: [], additionalChanges: 0 },
}));

const undoTo = vi.fn(async () => ({ success: true }));
const undo = vi.fn(async () => ({ success: true }));
const single = vi.fn();
const cancelEdit = vi.fn();
let release: () => void = () => {};

beforeEach(() => {
  for (const fn of [undoTo, undo, single, cancelEdit]) fn.mockClear();
  useProjectStore.setState({ getUndoStack: vi.fn(async () => ITEMS), canUndo: true, undoTo, undo } as never);
  render(
    <UndoHistoryDropdown mode="undo" disabled={false} onSingleAction={single} testId="undo" chevronTestId="chevron" ariaLabel="Undo">
      Undo
    </UndoHistoryDropdown>,
  );
});
afterEach(() => {
  release();
  release = () => {};
  cleanup();
});

/** Press and click; returns whether the press may move the focus. */
async function click(testId: string): Promise<boolean> {
  let mayFocus = true;
  await act(async () => {
    mayFocus = fireEvent.mouseDown(screen.getByTestId(testId));
    fireEvent.click(screen.getByTestId(testId));
  });
  return mayFocus;
}

it('closes the open editor first, and undoes on the next click', async () => {
  release = trackOpenCellEdit(cancelEdit);
  expect(await click('undo')).toBe(false); // the editor keeps the focus until the click
  expect(cancelEdit).toHaveBeenCalledTimes(1);
  expect(single).not.toHaveBeenCalled();

  expect(await click('undo')).toBe(true);
  expect(single).toHaveBeenCalledTimes(1);
});

it('the chevron only opens the list and leaves the editor open', async () => {
  release = trackOpenCellEdit(cancelEdit);
  await click('chevron');
  expect(await screen.findByTestId('undo-dropdown')).toBeInTheDocument();
  expect(cancelEdit).not.toHaveBeenCalled();
  expect(single).not.toHaveBeenCalled();
});

it('a step picked from the list is undone as listed, without the draft', async () => {
  release = trackOpenCellEdit(cancelEdit);
  await click('chevron');
  await screen.findByTestId('undo-dropdown');
  expect(await click('undo-item-1')).toBe(false);
  expect(cancelEdit).toHaveBeenCalledTimes(1);
  expect(undoTo).toHaveBeenCalledWith(1);
});

it('with the list open, a held Ctrl+Z that closed an editor steps nothing; a new press does', async () => {
  await click('chevron');
  await screen.findByTestId('undo-dropdown');
  holdUndoRepeats();
  const ctrlZ = async (repeat: boolean) => {
    await act(async () => {
      fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, repeat });
    });
  };
  await ctrlZ(true);
  await ctrlZ(true);
  expect(undo).not.toHaveBeenCalled();
  await ctrlZ(false);
  expect(undo).toHaveBeenCalledTimes(1);
});

it('Redo leaves the editor to its blur, so what was typed is saved', async () => {
  useProjectStore.setState({ canRedo: true } as never);
  render(
    <UndoHistoryDropdown mode="redo" disabled={false} onSingleAction={single} testId="redo" ariaLabel="Redo">
      Redo
    </UndoHistoryDropdown>,
  );
  release = trackOpenCellEdit(cancelEdit);
  expect(await click('redo')).toBe(true);
  expect(cancelEdit).not.toHaveBeenCalled();
  expect(single).toHaveBeenCalledTimes(1);
});

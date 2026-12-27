import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: 33 + index * 33,
        size: 33,
      })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

import { SpreadsheetGrid } from '../SpreadsheetGrid';
import type { GridColumn } from '../types';

/**
 * Deleting rows must leave the cursor as a single cell, not a surviving range.
 *
 * The rows below a delete shift up, so a row-range selection stops meaning what
 * it did: after a run at the END it lands on whatever is now last, after one at
 * the START it lands on the next N rows - highlighting rows nobody picked, with
 * Delete still armed on them. The grid's reconciliation effect only clamps the
 * range into bounds, which is what made the wrong selection look plausible
 * instead of dropping it.
 */

interface Row {
  id: number;
  value: number;
}

const columns: GridColumn<Row>[] = [
  { key: 'value', header: 'Value', getValue: (r) => r.value, editable: true, kind: 'number' },
];

const rowsOf = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: i, value: i * 10 }));

function renderGrid(rowCount: number, onDeleteRows: (from: number, to: number) => void) {
  return render(
    <SpreadsheetGrid
      columns={columns}
      rows={rowsOf(rowCount)}
      rowKey={(row) => row.id}
      cellTestId={(_row, index, colKey) => `cell-${index}-${colKey}`}
      onEdit={vi.fn()}
      onDeleteRows={onDeleteRows}
      height={200}
    />
  );
}

/** Select whole rows by dragging the gutter, the way a user picks a run. */
function selectRowRun(from: number, to: number) {
  const gutters = document.querySelectorAll('.sg-gutter');
  fireEvent.mouseDown(gutters[from]!);
  fireEvent.mouseDown(gutters[to]!, { shiftKey: true });
  fireEvent.mouseUp(gutters[to]!, { shiftKey: true });
}

const selectedRowCount = () => document.querySelectorAll('.sg-gutter-selected').length;

/** Which row the single active cell sits on, or -1. Stronger than counting the
 *  selection: it also catches a collapse that lands on the wrong row. */
const activeRow = () =>
  [...document.querySelectorAll('.sg-gutter')].findIndex((g) =>
    g.className.includes('sg-gutter-active')
  );

/** Open the row context menu over a cell in the selection and hit Delete rows. */
function deleteViaContextMenu(row: number) {
  fireEvent.contextMenu(screen.getByTestId(`cell-${row}-value`));
  fireEvent.click(screen.getByTestId('grid-context-delete-rows'));
}

/** The keyboard path: Delete on the grid's focusable scroller, which owns the
 *  key handling, with whole rows selected. */
function deleteViaKeyboard() {
  fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key: 'Delete' });
}

describe('SpreadsheetGrid row deletion', () => {
  it('collapses a trailing run selection instead of leaving it on what is now last', () => {
    const onDeleteRows = vi.fn();
    renderGrid(6, onDeleteRows);
    selectRowRun(3, 5);
    expect(selectedRowCount()).toBe(3);

    deleteViaContextMenu(4);
    expect(onDeleteRows).toHaveBeenCalledWith(3, 5);
    // One cell stays active - the grid always has a cursor - and it sits just
    // ABOVE the run, not on whatever slid up into it.
    expect(selectedRowCount()).toBeLessThanOrEqual(1);
    expect(activeRow()).toBe(2);
  });

  it('collapses a leading run selection instead of sliding it onto the next rows', () => {
    const onDeleteRows = vi.fn();
    renderGrid(6, onDeleteRows);
    selectRowRun(0, 2);
    expect(selectedRowCount()).toBe(3);

    deleteViaContextMenu(1);
    expect(onDeleteRows).toHaveBeenCalledWith(0, 2);
    expect(selectedRowCount()).toBeLessThanOrEqual(1);
    // Nowhere above row 0 to go.
    expect(activeRow()).toBe(0);
  });

  it('collapses after the keyboard Delete path too', () => {
    const onDeleteRows = vi.fn();
    renderGrid(6, onDeleteRows);
    selectRowRun(2, 4);
    deleteViaKeyboard();
    expect(onDeleteRows).toHaveBeenCalledWith(2, 4);
    expect(selectedRowCount()).toBeLessThanOrEqual(1);
  });

  it('still reports the range the user picked, unchanged', () => {
    const onDeleteRows = vi.fn();
    renderGrid(8, onDeleteRows);
    selectRowRun(5, 7);
    deleteViaContextMenu(6);
    expect(onDeleteRows).toHaveBeenCalledTimes(1);
    expect(onDeleteRows).toHaveBeenCalledWith(5, 7);
  });
});

describe('SpreadsheetGrid row deletion the host refuses', () => {
  it('keeps the selection when onDeleteRows returns false', () => {
    // A host refuses (mid-line run) or defers behind a confirm. The rows are
    // still there, so clearing the selection would strand the user - and for the
    // confirm it would clear it before they answered.
    const onDeleteRows = vi.fn(() => false);
    renderGrid(6, onDeleteRows);
    selectRowRun(3, 5);
    deleteViaContextMenu(4);
    expect(onDeleteRows).toHaveBeenCalledWith(3, 5);
    expect(selectedRowCount()).toBe(3);
  });

  it('still collapses when the host returns nothing', () => {
    // `void` is the common case - a host that cannot refuse.
    const onDeleteRows = vi.fn();
    renderGrid(6, onDeleteRows);
    selectRowRun(3, 5);
    deleteViaContextMenu(4);
    expect(selectedRowCount()).toBeLessThanOrEqual(1);
  });
});

/** One rule for the key, the menu and the shortcut the menu prints. */
describe('SpreadsheetGrid Delete on whole rows', () => {
  interface Mixed { id: number; band?: boolean; a: number | null; b: string }
  const mixedColumns: GridColumn<Mixed>[] = [
    { key: 'a', header: 'A', getValue: (r) => r.a, editable: true, kind: 'number-nullable' },
    { key: 'b', header: 'B', getValue: (r) => r.b, editable: true },
  ];
  const mixedRows: Mixed[] = [
    { id: 0, band: true, a: null, b: '' },
    { id: 1, a: 1, b: 'one' },
    { id: 2, a: 2, b: 'two' },
    { id: 3, a: 3, b: 'three' },
  ];

  function renderMixed(props: Partial<React.ComponentProps<typeof SpreadsheetGrid<Mixed>>> = {}) {
    const spies = { onDeleteRows: vi.fn(() => false), onBatchEdit: vi.fn(), onEdit: vi.fn(), onRowDeleteRefused: vi.fn() };
    render(
      <SpreadsheetGrid<Mixed>
        columns={mixedColumns}
        rows={mixedRows}
        rowKey={(row) => row.id}
        cellTestId={(_row, index, colKey) => `cell-${index}-${colKey}`}
        groupRowContent={(row) => (row.band ? <span>Band</span> : undefined)}
        height={300}
        {...spies}
        {...props}
      />
    );
    return spies;
  }
  const press = (key: string, init: Record<string, unknown> = {}) =>
    fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key, ...init });
  const click = (testId: string) => {
    const cell = screen.getByTestId(testId).parentElement!;
    fireEvent.mouseDown(cell, { button: 0 });
    fireEvent.mouseUp(cell);
  };
  const edited = (spies: ReturnType<typeof renderMixed>) => spies.onEdit.mock.calls.length + spies.onBatchEdit.mock.calls.length;
  /** The menu's removal entries in order, `*` on the one with the shortcut. */
  const removals = () =>
    [...document.querySelectorAll<HTMLElement>('[data-testid="grid-context-clear"],[data-testid="grid-context-delete-rows"]')].map(
      (el) => `${el.querySelector('.sg-context-label > span')!.textContent}${el.querySelector('.sg-shortcut') ? '*' : ''}`,
    );

  it('Shift+Space then Delete deletes the row, and never empties it', () => {
    const spies = renderMixed();
    click('cell-2-a');
    press(' ', { shiftKey: true });
    press('Delete');
    expect(spies.onDeleteRows).toHaveBeenCalledWith(2, 2);
    expect(edited(spies)).toBe(0);
  });

  it('Shift+Arrow extends the rows, and Delete still deletes them', () => {
    const spies = renderMixed();
    fireEvent.mouseDown(document.querySelectorAll('.sg-gutter')[1]!, { button: 0 });
    fireEvent.mouseUp(document.querySelectorAll('.sg-gutter')[1]!);
    press('ArrowDown', { shiftKey: true });
    press('Backspace');
    expect(spies.onDeleteRows).toHaveBeenCalledWith(1, 2);
    expect(edited(spies)).toBe(0);
  });

  it('Delete on one cell clears it', () => {
    const spies = renderMixed();
    click('cell-2-a');
    press('Delete');
    expect(spies.onDeleteRows).not.toHaveBeenCalled();
    expect(edited(spies)).toBe(1);
  });

  it('a drag across every column deletes the rows only where the host asks first', () => {
    const drag = () => {
      click('cell-2-a');
      press('ArrowRight', { shiftKey: true });
      press('Delete');
    };
    const atOnce = renderMixed();
    drag();
    expect(atOnce.onDeleteRows).not.toHaveBeenCalled();
    expect(edited(atOnce)).toBe(1);
    cleanup();
    const asks = renderMixed({ describeRowDelete: () => ({ asks: true }) });
    drag();
    expect(asks.onDeleteRows).toHaveBeenCalledWith(2, 2);
    expect(edited(asks)).toBe(0);
  });

  it('never asks the host about rows an edit has taken from under the open menu', () => {
    const describeRowDelete = vi.fn((from: number) => ({ label: `Delete ${mixedRows[from]!.b}` }));
    const grid = (rows: Mixed[]) => (
      <SpreadsheetGrid<Mixed>
        columns={mixedColumns}
        rows={rows}
        rowKey={(row) => row.id}
        cellTestId={(_row, index, colKey) => `cell-${index}-${colKey}`}
        onEdit={vi.fn()}
        onDeleteRows={() => false}
        describeRowDelete={describeRowDelete}
        height={300}
      />
    );
    const { rerender } = render(grid(mixedRows));
    click('cell-3-a');
    fireEvent.contextMenu(screen.getByTestId('cell-3-a'));
    expect(screen.getByTestId('grid-context-delete-rows')).toHaveTextContent('Delete three');
    describeRowDelete.mockClear();
    rerender(grid(mixedRows.slice(0, 2)));
    expect(describeRowDelete.mock.calls.every(([from]) => from < 2)).toBe(true);
  });

  it('Delete on a header band is a row delete, from any of its columns', () => {
    const spies = renderMixed();
    click('cell-1-b');
    press('ArrowUp');
    press('Delete');
    expect(spies.onDeleteRows).toHaveBeenCalledWith(0, 0);
  });

  it('a refused row delete reports the reason and changes nothing', () => {
    const spies = renderMixed({ describeRowDelete: () => ({ label: 'Delete station', refusal: 'It goes with a shot' }) });
    click('cell-2-a');
    press(' ', { shiftKey: true });
    press('Delete');
    expect(spies.onRowDeleteRefused).toHaveBeenCalledWith('It goes with a shot');
    expect(spies.onDeleteRows).not.toHaveBeenCalled();
    expect(edited(spies)).toBe(0);

    // The menu says so before it is picked, and a click on it does nothing.
    fireEvent.contextMenu(screen.getByTestId('cell-2-a'));
    const entry = screen.getByTestId('grid-context-delete-rows');
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByTestId('grid-context-delete-rows-reason')).toHaveTextContent('It goes with a shot');
    expect(entry.querySelector('.sg-shortcut')).toBeNull();
    fireEvent.click(entry);
    expect(spies.onDeleteRows).not.toHaveBeenCalled();
    expect(screen.getByTestId('grid-context-menu')).toBeInTheDocument();
  });

  it('the menu puts what the key does first, with the shortcut beside it', () => {
    renderMixed({ describeRowDelete: (from, to) => ({ label: `Delete ${from}-${to}...` }) });
    click('cell-2-a');
    fireEvent.contextMenu(screen.getByTestId('cell-2-a'));
    expect(removals()).toEqual(['Clear cell*', 'Delete 2-2...']);
    fireEvent.keyDown(window, { key: 'Escape' });
    press(' ', { shiftKey: true });
    press('ArrowDown', { shiftKey: true });
    fireEvent.contextMenu(screen.getByTestId('cell-3-b'));
    expect(removals()).toEqual(['Delete 2-3...*', 'Clear cells in rows']);
  });

  it('a press in the menu leaves the focus in the grid, for the key after it', () => {
    renderMixed();
    click('cell-2-a');
    fireEvent.contextMenu(screen.getByTestId('cell-2-a'));
    // fireEvent returns false when the default (moving the focus) is prevented.
    expect(fireEvent.mouseDown(screen.getByTestId('grid-context-delete-rows'))).toBe(false);
  });

  it('says why there is nothing to clear', () => {
    const required: GridColumn<Mixed>[] = [
      { key: 'a', header: 'A', getValue: (r) => r.a, editable: true, kind: 'number' },
      { key: 'b', header: 'B', getValue: () => '', editable: true },
    ];
    const recordPolicy = { group: () => 1, overflow: vi.fn(), tooWide: vi.fn(), invalid: vi.fn(), required: vi.fn() };
    const spies = renderMixed({ columns: required, recordPolicy });
    click('cell-2-a');
    fireEvent.contextMenu(screen.getByTestId('cell-2-a'));
    expect(screen.getByTestId('grid-context-clear')).toHaveTextContent('Replace A');
    fireEvent.click(screen.getByTestId('grid-context-clear'));
    expect(edited(spies)).toBe(0);
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Escape' });
    fireEvent.contextMenu(screen.getByTestId('cell-2-b'));
    expect(screen.getByTestId('grid-context-clear-reason')).toHaveTextContent('Nothing to clear');
  });
});

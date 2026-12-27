/**
 * Typing through the grid's rows: where Enter goes, the Tab run it returns from,
 * rows the host has not stored yet, the insert keys, an editor that stays open
 * while rows arrive around it, and the menu from the keyboard.
 */
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const { scrollToIndex } = vi.hoisted(() => ({ scrollToIndex: vi.fn() }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex,
  }),
}));

import { SpreadsheetGrid, type SpreadsheetGridProps } from '../SpreadsheetGrid';
import type { GridColumn, GridEntryFlow } from '../types';

/** A line's rows as the Data workspace mixes them: gaps have no `len` or `az`. */
interface Row {
  id: string;
  line: number;
  gap?: boolean;
  unsaved?: boolean;
  len?: number;
}

const COLUMNS: GridColumn<Row>[] = [
  { key: 'len', header: 'Len', kind: 'number', editable: true, isApplicable: (r) => !r.gap, getValue: (r) => r.len, placeholder: (r) => (r.unsaved && r.len === undefined ? 'req' : undefined) },
  { key: 'az', header: 'Az', kind: 'number', editable: true, isApplicable: (r) => !r.gap, getValue: () => 90 },
  { key: 'note', header: 'Note', kind: 'text', editable: true, getValue: () => '' },
];
const ROWS: Row[] = [
  { id: 'a0', line: 1, gap: true },
  { id: 'a1', line: 1, len: 1 },
  { id: 'a2', line: 1, gap: true },
  { id: 'a3', line: 1, len: 3 },
  { id: 'a4', line: 1, gap: true },
  { id: 'b0', line: 2, gap: true },
  { id: 'b1', line: 2, len: 5 },
];
const sameLine: GridEntryFlow<Row> = { continues: (from, to) => from.line === to.line, isUnsaved: (r) => !!r.unsaved };

type Over = Partial<SpreadsheetGridProps<Row>>;
/** `flow` null: a host that leaves typing to the grid. */
const setup = (over: Over = {}, flow: GridEntryFlow<Row> | null = sameLine) => {
  const props: SpreadsheetGridProps<Row> = {
    columns: COLUMNS, rows: ROWS, rowKey: (r) => r.id, onEdit: vi.fn(), height: 400, ...(flow ? { entry: flow } : {}), ...over,
  };
  const view = render(<SpreadsheetGrid<Row> {...props} />);
  return { props, rerender: (next: Over) => view.rerender(<SpreadsheetGrid<Row> {...props} {...next} />) };
};
const scroller = () => document.querySelector<HTMLElement>('[role="grid"]')!;
const at = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid')?.replace('grid-cell-', '');
const click = (row: number, col: string) => {
  fireEvent.mouseDown(screen.getByTestId(`grid-cell-${row}-${col}`));
  fireEvent.mouseUp(window);
};
const press = (key: string, init: KeyboardEventInit = {}) => {
  const editor = screen.queryByTestId('grid-cell-editor');
  fireEvent.keyDown(editor ?? scroller(), { key, ...init });
};
const type = (text: string) => {
  press(text[0]!);
  fireEvent.change(screen.getByTestId('grid-cell-editor'), { target: { value: text } });
};

describe('Enter', () => {
  it('passes over rows the column does not apply to; the arrows do not', () => {
    setup();
    click(1, 'len');
    press('Enter');
    expect(at()).toBe('3-len');
    press('Enter', { shiftKey: true });
    expect(at()).toBe('1-len');
    press('ArrowDown');
    expect(at()).toBe('2-len');
  });

  it('never enters the next group, with or without an edit', () => {
    const { props } = setup();
    click(3, 'len');
    press('Enter');
    expect(at()).toBe('3-len');
    type('7');
    press('Enter');
    expect(props.onEdit).toHaveBeenCalledWith(3, 'len', 7);
    expect(at()).toBe('3-len');
    click(6, 'len');
    press('Enter', { shiftKey: true });
    expect(at()).toBe('6-len');
  });

  it('returns to the column a Tab run began in', () => {
    setup();
    click(1, 'len');
    type('2');
    press('Tab');
    type('45');
    press('Enter');
    expect(at()).toBe('3-len');
    // Reached with the arrows, the same cell is no run.
    click(1, 'len');
    press('ArrowRight');
    press('Enter');
    expect(at()).toBe('3-az');
  });

  it('asks the host first, saying what it is about to do', () => {
    const onEnter = vi.fn(() => true);
    setup({ entry: { ...sameLine, onEnter } });
    click(3, 'len');
    type('7');
    press('Enter');
    expect(onEnter).toHaveBeenLastCalledWith({ rowIndex: 3, colKey: 'len', edited: true, back: false, end: true });
    click(1, 'len');
    press('Enter');
    expect(onEnter).toHaveBeenLastCalledWith({ rowIndex: 1, colKey: 'len', edited: false, back: false, end: false });
    expect(at()).toBe('1-len');
    // The value it already had is typed all the same; looking at it is not.
    click(3, 'len');
    type('3');
    press('Enter');
    expect(onEnter).toHaveBeenLastCalledWith(expect.objectContaining({ rowIndex: 3, edited: true }));
    press('F2');
    press('Enter');
    expect(onEnter).toHaveBeenLastCalledWith(expect.objectContaining({ rowIndex: 3, edited: false }));
  });

  it('at the last row, waits for a host that appends the next one when this one is stored', () => {
    const rows: Row[] = [{ id: 'a', line: 1, len: 1 }];
    const { rerender } = setup({ rows }, null);
    click(0, 'len');
    type('2');
    press('Tab');
    type('45');
    press('Enter');
    expect(at()).toBe('0-az');
    rerender({ rows: [...rows, { id: 'b', line: 1 }] });
    expect(at()).toBe('1-len');
    // Only that once: a row that comes later moves nothing.
    rerender({ rows: [...rows, { id: 'b', line: 1 }, { id: 'c', line: 1 }] });
    expect(at()).toBe('1-len');
  });
});

describe('a row the host has not stored', () => {
  const unsaved: Row[] = [...ROWS.slice(0, 2), { id: 'new', line: 1, unsaved: true }, ...ROWS.slice(2)];

  it('keeps Tab inside it and shows what it still needs', () => {
    setup({ rows: unsaved });
    click(2, 'len');
    expect(screen.getByTestId('grid-cell-2-len')).toHaveTextContent('req');
    press('Tab');
    press('Tab');
    expect(at()).toBe('2-note');
    press('Tab');
    expect(at()).toBe('2-len');
    press('Tab', { shiftKey: true });
    expect(at()).toBe('2-note');
  });

  it('lets a required cell be emptied, while a stored row opens for replacement', () => {
    const required = vi.fn();
    const onClearMissing = vi.fn();
    setup({
      rows: unsaved.map((r) => (r.unsaved ? { ...r, len: 4 } : r)),
      onClearMissing,
      recordPolicy: { group: (r) => r.line, overflow: vi.fn(), tooWide: vi.fn(), required },
    });
    click(2, 'len');
    press('Delete');
    expect(onClearMissing).toHaveBeenLastCalledWith(2, 'len');
    expect(required).not.toHaveBeenCalled();
    click(1, 'len');
    press('Delete');
    expect(screen.getByTestId('grid-cell-editor')).toHaveValue('');
    expect(onClearMissing).toHaveBeenCalledTimes(1);
  });

  it('is passed over by a paste that began on stored rows', () => {
    const onBatchEdit = vi.fn();
    setup({ rows: unsaved, onBatchEdit });
    click(1, 'len');
    fireEvent.paste(scroller(), { clipboardData: { getData: () => '8\n9' } });
    expect(onBatchEdit).toHaveBeenCalledWith([
      { row: 1, colKey: 'len', value: 8 },
      { row: 4, colKey: 'len', value: 9 },
    ]);
  });
});

describe('the insert keys', () => {
  it('name the row and the side, after committing an open editor', () => {
    const onInsert = vi.fn();
    const { props } = setup({ entry: { ...sameLine, onInsert } });
    click(1, 'len');
    press('Insert');
    expect(onInsert).toHaveBeenLastCalledWith(1, 'after');
    press('ArrowUp', { altKey: true });
    expect(onInsert).toHaveBeenLastCalledWith(1, 'before');
    type('6');
    press('ArrowDown', { altKey: true });
    expect(props.onEdit).toHaveBeenCalledWith(1, 'len', 6);
    expect(onInsert).toHaveBeenLastCalledWith(1, 'after');
    // A value that cannot be read stays open to be fixed.
    onInsert.mockClear();
    type('x');
    press('Insert');
    expect(onInsert).not.toHaveBeenCalled();
    expect(screen.getByTestId('grid-cell-editor')).toHaveValue('x');
  });

  it('do nothing for a host that has no use for them', () => {
    setup({}, null);
    click(1, 'len');
    press('Insert');
    expect(at()).toBe('1-len');
  });
});

describe('rows that change under an open editor', () => {
  it('the editor and the active cell follow their row, with what was typed', () => {
    const onEdit = vi.fn();
    const { rerender } = setup({ rowsVersion: 1, onEdit });
    click(3, 'len');
    type('12');
    rerender({ rowsVersion: 2, onEdit, rows: [{ id: 'z', line: 0, gap: true }, ...ROWS] });
    expect(screen.getByTestId('grid-cell-editor')).toHaveValue('12');
    expect(screen.getByTestId('grid-cell-editor')).toHaveFocus();
    expect(at()).toBe('4-len');
    press('Enter');
    expect(onEdit).toHaveBeenCalledWith(4, 'len', 12);
  });

  it('a Tab run goes on in its row', () => {
    const { rerender } = setup({ rowsVersion: 1 });
    click(1, 'len');
    press('Tab');
    rerender({ rowsVersion: 2, rows: [{ id: 'z', line: 0, gap: true }, ...ROWS] });
    expect(at()).toBe('2-az');
    press('Enter');
    expect(at()).toBe('4-len');
  });

  it('a request to scroll to the edited cell does not commit it', () => {
    const onEdit = vi.fn();
    const { rerender } = setup({ onEdit });
    click(3, 'len');
    type('12');
    rerender({ onEdit, scrollTo: { row: 3, colKey: 'len', nonce: 1 } });
    expect(screen.getByTestId('grid-cell-editor')).toHaveValue('12');
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('is cancelled, not committed, when its row is gone', () => {
    const onEdit = vi.fn();
    const { rerender } = setup({ rowsVersion: 1, onEdit });
    click(3, 'len');
    type('12');
    rerender({ rowsVersion: 2, onEdit, rows: ROWS.filter((r) => r.id !== 'a3') });
    expect(screen.queryByTestId('grid-cell-editor')).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });
});

describe('a grid that gets shorter', () => {
  it('keeps the active row in sight without touching the active cell', () => {
    const { rerender } = setup({ height: 240 });
    click(5, 'note');
    scrollToIndex.mockClear();
    rerender({ height: 236 }); // its bottom is at 231
    expect(scrollToIndex).toHaveBeenLastCalledWith(5, { align: 'auto' });
    expect(at()).toBe('5-note');
    // Taller, or with the row out of sight already, it stays where it is.
    scrollToIndex.mockClear();
    rerender({ height: 400 });
    click(6, 'note');
    scrollToIndex.mockClear();
    rerender({ height: 200 });
    rerender({ height: 150 });
    expect(scrollToIndex).toHaveBeenCalledTimes(1);
  });
});

describe('the menu from the keyboard', () => {
  it('opens at the active cell, moves with the arrows and gives the focus back', () => {
    setup();
    click(1, 'len');
    press('F10', { shiftKey: true });
    const menu = screen.getByTestId('grid-context-menu');
    expect(screen.getByTestId('grid-context-copy')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId('grid-context-cut')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'End' });
    expect(screen.getByTestId('grid-context-fill-down')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(screen.getByTestId('grid-context-copy')).toHaveFocus();
    fireEvent.keyDown(menu, { key: 'Escape' });
    expect(screen.queryByTestId('grid-context-menu')).toBeNull();
    expect(scroller()).toHaveFocus();
    press('ContextMenu');
    expect(screen.getByTestId('grid-context-menu')).toBeInTheDocument();
  });

  it('has the focus back in the grid before an entry acts', () => {
    let focused: Element | null = null;
    setup({ extraContextMenuItems: () => [{ label: 'Open', first: true, shortcut: 'Ins', onClick: () => (focused = document.activeElement) }] });
    fireEvent.contextMenu(screen.getByTestId('grid-cell-1-len'));
    const entry = screen.getByTestId('grid-context-extra-0');
    expect(entry).toHaveTextContent('OpenIns');
    // Before the built-in entries.
    expect(screen.getAllByRole('menuitem')[0]).toBe(entry);
    fireEvent.click(entry);
    expect(focused).toBe(scroller());
  });

  it('offers no cell entries on a group header', () => {
    setup({ groupRowContent: (r) => (r.id === 'a0' ? 'Line A' : undefined), extraContextMenuItems: () => [{ label: 'Edit line', onClick: vi.fn() }] });
    fireEvent.contextMenu(screen.getByTestId('grid-group-0'));
    expect(screen.getAllByRole('menuitem').map((e) => e.textContent)).toEqual(['Edit line']);
  });

  it('puts the active cell in the row it inserted, also when a selected row moves down for it', () => {
    function Host() {
      const [rows, setRows] = useState<Row[]>(ROWS.slice(0, 4));
      return (
        <SpreadsheetGrid<Row>
          columns={COLUMNS} rows={rows} rowKey={(r) => r.id} onEdit={vi.fn()} height={400}
          selectedRow={rows.findIndex((r) => r.id === 'a1')}
          onInsertRows={(before) => setRows((prev) => [...prev.slice(0, before), { id: 'new', line: 1 }, ...prev.slice(before)])}
        />
      );
    }
    render(<Host />);
    fireEvent.contextMenu(screen.getByTestId('grid-cell-1-az'));
    fireEvent.click(screen.getByTestId('grid-context-insert-above'));
    expect(at()).toBe('1-len');
    expect(scroller()).toHaveFocus();
  });
});

/**
 * Required cells of stored rows (#918): the reading is never hidden.
 *
 * Delete used to blank the cell in grid-local state while the record kept its
 * value: totals still counted it, and Ctrl+Z, which knew nothing of the blank,
 * reverted an older edit. Now Delete opens the editor to replace the reading,
 * and the blank exists only while that editor is open.
 *
 * Injections that must turn this red: blank the cell from `displayAt`; let a
 * 'keep' verdict call onEdit / onClearMissing; let the closing Ctrl+Z bubble;
 * drop the `refused` flag (the red goes with the 0.9 s flash).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

import { SpreadsheetGrid } from '../SpreadsheetGrid';
import { cancelOpenCellEdit, hasOpenCellEdit } from '../openCellEdit';
import type { CellEdit, GridColumn, KeptCells } from '../types';

interface Row {
  id: number;
  length: number;
  depth: number;
  left: number | null;
  kind: string;
  comment: string | null;
}

const columns: GridColumn<Row>[] = [
  {
    key: 'length',
    header: 'Len (m)',
    fieldName: 'Length',
    unitSuffix: ' m',
    kind: 'number',
    getValue: (r) => r.length,
    format: (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(1) : ''),
    editable: true,
    validate: (v) => (typeof v === 'number' && v <= 0 ? 'Length must be greater than 0' : null),
  },
  { key: 'depth', header: 'Depth', kind: 'number', getValue: (r) => r.depth, editable: true },
  { key: 'left', header: 'L', kind: 'number-nullable', getValue: (r) => r.left, editable: true },
  {
    key: 'kind',
    header: 'J/R',
    kind: 'text',
    getValue: (r) => r.kind,
    editable: true,
    noInlineEdit: true,
    keepInRangeClear: true,
    parse: (raw) => (raw.trim() === '' ? 'Normal' : raw),
  },
  {
    key: 'comment',
    header: 'Comment',
    kind: 'text',
    getValue: (r) => r.comment ?? '',
    editable: true,
    parse: (raw) => (raw.trim() === '' ? null : raw),
  },
];

const rows: Row[] = [
  { id: 1, length: 6.5, depth: 1, left: 0.5, kind: 'Normal', comment: null },
  { id: 2, length: 7.04, depth: 2, left: 0.4, kind: 'Jump', comment: 'Silty floor' },
  { id: 3, length: 9, depth: 3, left: null, kind: 'Normal', comment: null },
];

type Props = Partial<Parameters<typeof SpreadsheetGrid<Row>>[0]>;

function renderGrid(props: Props = {}) {
  const onEdit = vi.fn();
  const onBatchEdit = vi.fn<(edits: CellEdit[]) => void>();
  const onCellsKept = vi.fn<(info: KeptCells) => void>();
  const outer = vi.fn(); // what the app's window-level shortcuts would receive
  const view = render(
    <div onKeyDown={outer}>
      <SpreadsheetGrid<Row>
        columns={columns}
        rows={rows}
        rowKey={(r) => r.id}
        onEdit={onEdit}
        onBatchEdit={onBatchEdit}
        onCellsKept={onCellsKept}
        height={200}
        {...props}
      />
    </div>,
  );
  return { onEdit, onBatchEdit, onCellsKept, outer, ...view };
}

const cell = (row: number, col: string) => screen.getByTestId(`grid-cell-${row}-${col}`);
const editor = () => screen.queryByTestId('grid-cell-editor') as HTMLTextAreaElement | null;
const note = () => screen.queryByTestId('grid-cell-editor-note');
const scroller = () => document.querySelector('.sg-grid [tabindex="0"]')!;
const activeCell = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');
const key = (init: Parameters<typeof fireEvent.keyDown>[1]) => fireEvent.keyDown(editor() ?? scroller(), init);
const select = (row: number, col: string) => fireEvent.mouseDown(cell(row, col));
const type = (draft: string) => fireEvent.change(editor()!, { target: { value: draft } });

function openReplacement(k = 'Delete') {
  select(1, 'length');
  key({ key: k });
}

describe('Delete on one required cell of a stored row', () => {
  it.each(['Delete', 'Backspace'])('%s opens an empty, red editor that still shows the reading', (k) => {
    const { onEdit, onBatchEdit, onCellsKept } = renderGrid();
    openReplacement(k);

    expect(editor()).toHaveValue('');
    expect(editor()).toHaveFocus();
    expect(editor()).toHaveAttribute('placeholder', '7.0');
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
    expect(editor()).toHaveAttribute('aria-describedby', note()!.id);
    expect(note()).toHaveTextContent('Length is required. Type a new value, or Enter / Esc keeps 7.0 m.');
    expect(within(note()!).getAllByText(/Enter|Esc/).map((el) => el.tagName)).toEqual(['KBD', 'KBD']);
    expect(onEdit).not.toHaveBeenCalled();
    expect(onBatchEdit).not.toHaveBeenCalled();
    expect(onCellsKept).not.toHaveBeenCalled();
  });

  it('saves the typed value as one edit and moves down', () => {
    const { onEdit } = renderGrid();
    openReplacement();
    type('7.4');
    expect(editor()).not.toHaveClass('sg-editor-issue');
    expect(note()).toHaveTextContent('was 7.0 m · Enter replaces it · Esc keeps 7.0 m');
    key({ key: 'Enter' });

    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(1, 'length', 7.4);
    expect(editor()).toBeNull();
    expect(activeCell()).toBe('grid-cell-2-length');
  });

  it.each([
    ['Enter', {}, 'grid-cell-2-length'],
    ['Enter', { shiftKey: true }, 'grid-cell-0-length'],
    ['Tab', {}, 'grid-cell-1-depth'],
    ['Escape', {}, 'grid-cell-1-length'],
    ['ArrowDown', {}, 'grid-cell-2-length'],
    ['ArrowUp', {}, 'grid-cell-0-length'],
    ['ArrowRight', {}, 'grid-cell-1-depth'],
    ['ArrowLeft', {}, 'grid-cell-1-length'],
  ])('%s %o on the empty editor keeps the reading and leaves the cell', (k, mods, landsOn) => {
    const { onEdit, onBatchEdit } = renderGrid();
    openReplacement();
    key({ key: k, ...mods });

    expect(editor()).toBeNull();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
    expect(cell(1, 'length')).not.toHaveClass('sg-cell-missing');
    expect(activeCell()).toBe(landsOn);
    expect(scroller()).toHaveFocus();
    expect(onEdit).not.toHaveBeenCalled();
    expect(onBatchEdit).not.toHaveBeenCalled();
  });

  it('clicking away from the empty editor keeps the reading', () => {
    const { onEdit } = renderGrid();
    openReplacement();
    fireEvent.blur(editor()!);
    expect(editor()).toBeNull();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('typing the stored value back is no edit', () => {
    const { onEdit } = renderGrid();
    openReplacement();
    type('7.04');
    key({ key: 'Enter' });
    expect(onEdit).not.toHaveBeenCalled();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
  });

  it('a second Delete changes nothing: the editor just stays empty', () => {
    renderGrid();
    openReplacement();
    key({ key: 'Delete', repeat: true });
    expect(editor()).toHaveValue('');
    expect(note()).toHaveTextContent('Length is required');
  });

  it('works from the row menu too, which says what it does', () => {
    renderGrid();
    fireEvent.contextMenu(cell(1, 'length'));
    const entry = screen.getByTestId('grid-context-clear');
    expect(entry).toHaveTextContent('Replace Length');
    fireEvent.click(entry);
    expect(editor()).toHaveValue('');
    expect(note()).toHaveTextContent('Length is required');
  });

  it('leaves a locked reading alone and names the cell to the host', () => {
    const onLockedEdit = vi.fn();
    const locked = columns.map((c) => (c.key === 'length' ? { ...c, isEditable: () => false } : c));
    const { onCellsKept } = renderGrid({ columns: locked, onLockedEdit });
    openReplacement();
    expect(editor()).toBeNull();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
    expect(onLockedEdit).toHaveBeenCalledWith({ row: 1, colKey: 'length' });
    expect(onCellsKept).not.toHaveBeenCalled();
  });
});

describe('Undo with an open editor', () => {
  it.each([{ ctrlKey: true }, { metaKey: true }])('%o+Z on the empty editor closes it and goes no further', (mod) => {
    const { outer } = renderGrid();
    openReplacement();
    outer.mockClear();
    const notPrevented = key({ key: 'z', ...mod });

    expect(notPrevented).toBe(false);
    expect(outer).not.toHaveBeenCalled();
    expect(editor()).toBeNull();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
  });

  it('does not run on into the history while the keys are held; the next press does', () => {
    const { outer } = renderGrid();
    openReplacement();
    key({ key: 'z', ctrlKey: true });
    outer.mockClear();
    key({ key: 'z', ctrlKey: true, repeat: true });
    expect(outer).not.toHaveBeenCalled();
    key({ key: 'z', ctrlKey: true });
    expect(outer).toHaveBeenCalledTimes(1);
  });

  it('takes back a typed draft first, a refused one too, and only then closes', () => {
    const { outer, onEdit } = renderGrid();
    openReplacement();
    type('0');
    key({ key: 'Enter' });
    outer.mockClear();
    key({ key: 'z', ctrlKey: true });
    expect(editor()).toHaveValue('');
    expect(note()).toHaveTextContent('Length is required');
    key({ key: 'z', ctrlKey: true });
    expect(editor()).toBeNull();
    expect(outer).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('leaves Ctrl+Z to the text field in an ordinary edit', () => {
    renderGrid();
    fireEvent.doubleClick(cell(1, 'length'));
    type('7.4');
    expect(key({ key: 'z', ctrlKey: true })).toBe(true); // not prevented
    expect(editor()).toHaveValue('7.4');
  });

  it('lets a history button close the editor instead of undoing under it', () => {
    const { onEdit } = renderGrid();
    expect(hasOpenCellEdit()).toBe(false);
    expect(cancelOpenCellEdit()).toBe(false);
    openReplacement();
    type('7.4');
    expect(hasOpenCellEdit()).toBe(true);
    act(() => {
      expect(cancelOpenCellEdit()).toBe(true);
      expect(cancelOpenCellEdit()).toBe(false);
    });
    expect(editor()).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
    expect(hasOpenCellEdit()).toBe(false);
  });

  it('forgets the editor when the table goes away', () => {
    const { unmount } = renderGrid();
    openReplacement();
    unmount();
    expect(hasOpenCellEdit()).toBe(false);
  });
});

describe('a draft the cell cannot hold', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('stays red with the reason until it is fixed, past the flash', () => {
    const { onEdit } = renderGrid();
    openReplacement();
    type('0');
    expect(editor()).not.toHaveClass('sg-editor-issue'); // still typing: 0 may become 0.5
    expect(note()).toHaveTextContent(/^was 7.0 m · Esc keeps 7.0 m$/); // but Enter is not offered
    key({ key: 'Enter' });
    act(() => void vi.advanceTimersByTime(2000));
    expect(screen.queryByTestId('grid-invalid-flash')).toBeNull();
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(note()).toHaveTextContent('Length must be greater than 0. Esc keeps 7.0 m.');

    type('0.5');
    expect(editor()).not.toHaveClass('sg-editor-issue');
    key({ key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(1, 'length', 0.5);
  });

  it('does not end the sentence twice when the reason is a full message', () => {
    const wordy = columns.map((c) => (c.key === 'length' ? { ...c, validate: () => 'Too long.' } : c));
    renderGrid({ columns: wordy });
    openReplacement();
    type('9');
    key({ key: 'Enter' });
    expect(note()).toHaveTextContent('Too long. Esc keeps 7.0 m.');
  });

  it('says so for text that is no number, in an ordinary edit too', () => {
    renderGrid();
    fireEvent.doubleClick(cell(1, 'left'));
    type('abc');
    key({ key: 'Tab' });
    expect(editor()).toHaveValue('abc');
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent(/This is not a number.*Esc keeps 0.4./);
  });
});

describe('emptying the editor of a required cell', () => {
  it('shows the missing state and keeps the reading on Enter', () => {
    const { onEdit } = renderGrid();
    fireEvent.doubleClick(cell(1, 'length'));
    expect(editor()).toHaveValue('7.04');
    expect(note()).toBeNull();
    type('');
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(note()).toHaveTextContent('Length is required');
    key({ key: 'Enter' });
    expect(cell(1, 'length')).toHaveTextContent('7.0');
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('is an ordinary clear in an optional cell', () => {
    const { onEdit } = renderGrid();
    fireEvent.doubleClick(cell(1, 'left'));
    type('');
    expect(editor()).not.toHaveClass('sg-editor-issue');
    expect(note()).toBeNull();
    key({ key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(1, 'left', null);
  });

  it('is quiet while typing over a cell', () => {
    renderGrid();
    select(1, 'length');
    key({ key: '4' });
    expect(editor()).toHaveValue('4');
    expect(note()).toBeNull();
  });
});

describe('a clear over several cells', () => {
  const selectRow = (row: number) => {
    select(row, 'length');
    fireEvent.mouseDown(cell(row, 'comment'), { shiftKey: true });
  };

  it('clears the optional ones in one batch, keeps the rest, and reports it', () => {
    const { onBatchEdit, onCellsKept } = renderGrid();
    selectRow(1);
    key({ key: 'Delete' });

    expect(onBatchEdit).toHaveBeenCalledTimes(1);
    expect(onBatchEdit).toHaveBeenCalledWith([
      { row: 1, colKey: 'left', value: null },
      { row: 1, colKey: 'comment', value: null },
    ]);
    expect(onCellsKept).toHaveBeenCalledWith({ how: 'clear', cleared: 2, required: ['Length', 'Depth'], passedOver: ['J/R'] });
    expect(editor()).toBeNull();
    expect(cell(1, 'length')).toHaveTextContent('7.0');
    expect(cell(1, 'kind')).toHaveTextContent('Jump');
    // The two kept readings are neighbours: one flash over both, one for J/R.
    expect(screen.getAllByTestId('grid-invalid-flash')).toHaveLength(2);
  });

  it('says so when a shot kind is all it passed over', () => {
    const { onBatchEdit, onCellsKept } = renderGrid({ rows: [rows[0]!, { ...rows[1]!, comment: null }] });
    select(1, 'kind');
    fireEvent.mouseDown(cell(1, 'comment'), { shiftKey: true });
    key({ key: 'Delete' });
    expect(onBatchEdit).not.toHaveBeenCalled();
    expect(onCellsKept).toHaveBeenCalledWith({ how: 'clear', cleared: 0, required: [], passedOver: ['J/R'] });
  });

  it('starts from a locked cell without calling the whole clear refused', () => {
    const onLockedEdit = vi.fn();
    const locked = columns.map((c) => (c.key === 'length' ? { ...c, isEditable: () => false } : c));
    const { onBatchEdit } = renderGrid({ columns: locked, onLockedEdit });
    selectRow(1);
    key({ key: 'Delete' });
    expect(onBatchEdit).toHaveBeenCalledTimes(1);
    expect(onLockedEdit).not.toHaveBeenCalled();
  });

  it('says beforehand in the menu what goes and what stays', () => {
    renderGrid();
    selectRow(1);
    fireEvent.contextMenu(cell(1, 'left'));
    expect(screen.getByTestId('grid-context-clear')).toHaveTextContent('Clear L, CommentKeeps Length, Depth, J/R');
  });

  it('turns the menu entry off when there is nothing to clear', () => {
    renderGrid();
    select(0, 'length');
    fireEvent.mouseDown(cell(2, 'depth'), { shiftKey: true });
    fireEvent.contextMenu(cell(1, 'length'));
    const entry = screen.getByTestId('grid-context-clear');
    expect(entry).toHaveAttribute('aria-disabled', 'true');
    expect(entry).toHaveTextContent('Keeps Length, Depth');
  });
});

describe('moving a required reading', () => {
  it('copies it: the source keeps its value and the host is told', () => {
    const { onBatchEdit, onCellsKept } = renderGrid();
    select(1, 'length');
    key({ key: 'x', ctrlKey: true });
    select(2, 'length');
    fireEvent.paste(scroller(), { clipboardData: { getData: () => '7.0' } });

    expect(onBatchEdit).toHaveBeenCalledWith([{ row: 2, colKey: 'length', value: 7.04 }]);
    expect(onCellsKept).toHaveBeenCalledWith({ how: 'move', cleared: 0, required: ['Length'], passedOver: [] });
    expect(cell(1, 'length')).toHaveTextContent('7.0');
  });
});

describe('draft rows', () => {
  const draftProps = { onClearMissing: vi.fn(), isDraftRow: (r: Row) => r.id === 3 };
  beforeEach(() => draftProps.onClearMissing.mockClear());

  it('drops the field of a draft row and opens no editor', () => {
    renderGrid(draftProps);
    select(2, 'length');
    key({ key: 'Delete' });
    expect(editor()).toBeNull();
    expect(draftProps.onClearMissing).toHaveBeenCalledWith(2, 'length');
  });

  it('still protects the stored rows of the same table', () => {
    renderGrid(draftProps);
    openReplacement();
    expect(editor()).toHaveValue('');
    key({ key: 'Enter' });
    expect(draftProps.onClearMissing).not.toHaveBeenCalled();
  });

  it('a table with onClearMissing alone is all drafts', () => {
    renderGrid({ onClearMissing: draftProps.onClearMissing });
    openReplacement();
    expect(editor()).toBeNull();
    expect(draftProps.onClearMissing).toHaveBeenCalledWith(1, 'length');
  });
});

describe('a stored row that has no value for a required cell', () => {
  const gap = [{ ...rows[0]!, length: NaN }, rows[1]!];

  it('is red, and only there', () => {
    renderGrid({ rows: gap });
    expect(cell(0, 'length')).toHaveClass('sg-cell-missing');
    expect(cell(1, 'length')).not.toHaveClass('sg-cell-missing');
    expect(cell(0, 'comment')).not.toHaveClass('sg-cell-missing');
  });

  it('asks for a value without offering one to keep', () => {
    renderGrid({ rows: gap });
    select(0, 'length');
    key({ key: 'Delete' });
    expect(editor()).not.toHaveAttribute('placeholder', expect.stringMatching(/./));
    expect(note()).toHaveTextContent('Length is required. Type a value.');
  });
});

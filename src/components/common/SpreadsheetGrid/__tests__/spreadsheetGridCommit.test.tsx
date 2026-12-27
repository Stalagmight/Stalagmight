/**
 * What a committed draft is allowed to do to the model.
 *
 * Three rules meet in `commitEdit`, and they used to be one:
 *  - an EMPTIED required cell of a draft row tells the host to drop the field
 *    (on a stored row it keeps its value: spreadsheetGridRequired.test.tsx);
 *  - a NON-EMPTY draft the column cannot parse ("15.2m", "1o5") is a typo, and
 *    gets the same treatment as a value `validate` rejects - flash, keep the
 *    editor open, touch nothing. Lumping it in with the clear meant a host that
 *    acts on `onClearMissing` wrote its unset sentinel over a saved measurement
 *    the user was only mistyping a correction to;
 *  - a rejected draft keeps the editor OPEN, so Tab must not walk the selection
 *    off the cell being fixed.
 *
 * Plus the two paths that reach the same code from elsewhere: Space on a cell
 * with no button to press must still type a space, and a lone bulk edit must
 * reach the host as the batch it is.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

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
import { EDIT_HELD, type CellEdit, type GridColumn } from '../types';

interface Row {
  id: number;
  length: number;
  left: number | null;
  kind: string;
}

const cycled: { row: number; dir: number }[] = [];

const columns: GridColumn<Row>[] = [
  {
    key: 'length',
    header: 'Len',
    kind: 'number',
    getValue: (r) => r.length,
    editable: true,
    validate: (v) => (typeof v === 'number' && v > 100 ? 'too long' : null),
  },
  { key: 'left', header: 'L', kind: 'number-nullable', getValue: (r) => r.left, editable: true },
  {
    key: 'kind',
    header: 'J/R',
    kind: 'text',
    getValue: (r) => r.kind,
    editable: true,
    noInlineEdit: true,
    activate: (_row, index, dir) => cycled.push({ row: index, dir }),
  },
];

const rows: Row[] = [
  { id: 1, length: 10, left: 2, kind: 'Normal' },
  { id: 2, length: 20, left: null, kind: 'Normal' },
];

function renderGrid(props: Partial<Parameters<typeof SpreadsheetGrid<Row>>[0]> = {}) {
  const onEdit = vi.fn();
  const onClearMissing = vi.fn();
  render(
    <SpreadsheetGrid<Row>
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id}
      onEdit={onEdit}
      onClearMissing={onClearMissing}
      height={200}
      {...props}
    />
  );
  return { onEdit, onClearMissing };
}

const scroller = () => document.querySelector('.sg-grid [tabindex="0"]')!;
const editor = () => screen.queryByTestId('grid-cell-editor');

/** Open the cell's editor and put `draft` in it, without committing. */
function typeInto(testId: string, draft: string) {
  fireEvent.doubleClick(screen.getByTestId(testId));
  fireEvent.change(screen.getByTestId('grid-cell-editor'), { target: { value: draft } });
}

describe('SpreadsheetGrid commit of an unparseable draft', () => {
  it('rejects it instead of clearing the cell, and keeps the editor open', () => {
    const { onEdit, onClearMissing } = renderGrid();
    typeInto('grid-cell-0-length', '15.2m');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });

    expect(onEdit).not.toHaveBeenCalled();
    expect(onClearMissing).not.toHaveBeenCalled();
    expect(screen.getByTestId('grid-invalid-flash')).toBeInTheDocument();
    expect(editor()).toHaveValue('15.2m');
  });

  it('keeps it, with the reason beside it, when the focus goes elsewhere', () => {
    const { onEdit, onClearMissing } = renderGrid();
    typeInto('grid-cell-0-length', '1o5');
    fireEvent.blur(screen.getByTestId('grid-cell-editor'));

    // Dropping it here brought the old reading back without a word (#917).
    expect(onEdit).not.toHaveBeenCalled();
    expect(onClearMissing).not.toHaveBeenCalled();
    expect(editor()).toHaveValue('1o5');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent(/This is not a number\.\s*Esc keeps 10\./);
  });

  it('a press on another cell stays with the refused draft; a good one is committed', () => {
    const { onEdit } = renderGrid();
    typeInto('grid-cell-0-length', '500');
    fireEvent.mouseDown(screen.getByTestId('grid-cell-1-length'));
    expect(editor()).toHaveValue('500');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent('too long.');
    expect(document.querySelector('[data-active-cell="true"]')).toHaveAttribute('data-testid', 'grid-cell-0-length');

    fireEvent.change(editor()!, { target: { value: '50' } });
    expect(screen.queryByTestId('grid-cell-problem')).toBeNull();
    fireEvent.mouseDown(screen.getByTestId('grid-cell-1-length'));
    expect(onEdit).toHaveBeenCalledWith(0, 'length', 50);
  });

  it('a right-click elsewhere stays with the refused draft too', () => {
    renderGrid();
    typeInto('grid-cell-0-length', '500');
    fireEvent.contextMenu(screen.getByTestId('grid-cell-1-length'));
    expect(editor()).toHaveValue('500');
    expect(screen.queryByTestId('grid-context-menu')).toBeNull();
  });

  it('the reason goes when the draft changes, and Esc brings the old value back', () => {
    const { onEdit } = renderGrid();
    typeInto('grid-cell-0-length', '500');
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
    expect(editor()).toHaveAccessibleDescription(/too long/);
    fireEvent.change(editor()!, { target: { value: '5000' } });
    expect(screen.queryByTestId('grid-cell-problem')).toBeNull();
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    expect(editor()).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.getByTestId('grid-cell-0-length')).toHaveTextContent('10');
  });

  it('typing the bad value a cell already holds is no edit and no error', () => {
    const { onEdit } = renderGrid({ rows: [{ id: 1, length: 300, left: 2, kind: 'Normal' }] });
    typeInto('grid-cell-0-length', '300.0');
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(editor()).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('still clears a cell the user actually emptied', () => {
    const { onEdit, onClearMissing } = renderGrid();
    typeInto('grid-cell-0-length', '   ');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });

    expect(onEdit).not.toHaveBeenCalled();
    expect(onClearMissing).toHaveBeenCalledWith(0, 'length');
    expect(editor()).toBeNull();
  });

  it('still commits a value that parses', () => {
    const { onEdit } = renderGrid();
    typeInto('grid-cell-0-length', '42');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(0, 'length', 42);
  });

  it('still rejects a value validate refuses', () => {
    const { onEdit, onClearMissing } = renderGrid();
    typeInto('grid-cell-0-length', '500');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });
    expect(onEdit).not.toHaveBeenCalled();
    expect(onClearMissing).not.toHaveBeenCalled();
    expect(editor()).toHaveValue('500');
  });
});

describe('SpreadsheetGrid Tab out of a rejected draft', () => {
  const activeCellId = () =>
    document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');

  it('leaves the focus on the cell whose editor is still open', () => {
    renderGrid();
    typeInto('grid-cell-0-length', 'abc');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Tab' });

    expect(editor()).toHaveValue('abc');
    expect(activeCellId()).toBe('grid-cell-0-length');
  });

  it('still advances after a draft that commits', () => {
    const { onEdit } = renderGrid();
    typeInto('grid-cell-0-length', '7');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Tab' });

    expect(onEdit).toHaveBeenCalledWith(0, 'length', 7);
    expect(editor()).toBeNull();
    expect(activeCellId()).toBe('grid-cell-0-left');
  });
});

describe('SpreadsheetGrid Space', () => {
  it('presses a click-only cell that has an activate handler', () => {
    cycled.length = 0;
    renderGrid();
    fireEvent.mouseDown(screen.getByTestId('grid-cell-1-kind'));
    fireEvent.keyDown(scroller(), { key: ' ' });

    expect(cycled).toEqual([{ row: 1, dir: 1 }]);
    expect(editor()).toBeNull();
  });

  it('types a space into an ordinary cell instead of scrolling the grid', () => {
    // The cell has no button, so Space is just a printable character - the
    // type-to-edit path, exactly as it was before click-only columns existed.
    renderGrid();
    fireEvent.mouseDown(screen.getByTestId('grid-cell-0-left'));
    const event = fireEvent.keyDown(scroller(), { key: ' ' });

    expect(editor()).toHaveValue(' ');
    expect(event).toBe(false); // preventDefault() ran, so the page does not scroll
  });
});

describe('SpreadsheetGrid bulk edits with one cell in them', () => {
  it('sends a lone clear through onBatchEdit, not the single-edit path', () => {
    // A batch of one is still a batch. `onEdit` is the interactive path, and
    // hosts implement it against the row the user is sitting on - which is not
    // where a paste that grew the table put its one value.
    const onBatchEdit = vi.fn<(edits: CellEdit[]) => void>();
    const { onEdit } = renderGrid({ onBatchEdit });
    fireEvent.mouseDown(screen.getByTestId('grid-cell-0-left'));
    fireEvent.keyDown(scroller(), { key: 'Delete' });

    expect(onBatchEdit).toHaveBeenCalledWith([{ row: 0, colKey: 'left', value: null }]);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('falls back to onEdit per cell when the host has no batch callback', () => {
    const { onEdit } = renderGrid();
    fireEvent.mouseDown(screen.getByTestId('grid-cell-0-left'));
    fireEvent.keyDown(scroller(), { key: 'Delete' });
    expect(onEdit).toHaveBeenCalledWith(0, 'left', null);
  });

  it('emits nothing for a clear that would rewrite an already-empty cell', () => {
    const onBatchEdit = vi.fn<(edits: CellEdit[]) => void>();
    const { onEdit } = renderGrid({ onBatchEdit });
    fireEvent.mouseDown(screen.getByTestId('grid-cell-1-left'));
    fireEvent.keyDown(scroller(), { key: 'Delete' });

    expect(onBatchEdit).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
  });
});

/**
 * RS-FX8, N6 (shots 33, 34 of the RS capture): an edit the host holds for an
 * answer (the stations grid asks whose station a dotted cell shows) moved
 * the cursor to the next row with Enter while the prompt about the edited
 * cell was open. A host that returns EDIT_HELD keeps it on the cell; any other
 * commit moves on as before. Injection: ignore onEdit's return value.
 */
describe('SpreadsheetGrid keeps the cursor on a held edit', () => {
  const activeCellId = () =>
    document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');

  it('stays on the edited cell when the host holds the edit', () => {
    const onEdit = vi.fn(() => EDIT_HELD);
    renderGrid({ onEdit });
    typeInto('grid-cell-0-length', '42');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(0, 'length', 42);
    expect(editor()).toBeNull();
    expect(activeCellId()).toBe('grid-cell-0-length');
  });

  it('moves down with Enter when the host takes the edit', () => {
    const { onEdit } = renderGrid();
    typeInto('grid-cell-0-length', '42');
    fireEvent.keyDown(screen.getByTestId('grid-cell-editor'), { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledWith(0, 'length', 42);
    expect(activeCellId()).toBe('grid-cell-1-length');
  });
});

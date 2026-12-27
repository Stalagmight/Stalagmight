/**
 * A paste with a value its cell cannot take is held in the table (#917):
 * nothing reaches the host until every problem is fixed, and then all of it
 * does, as one batch. The host below keeps the rows and the preview, as Data
 * and Survey do.
 *
 * Rows: shot 0..4, a station (no readings) between 1 and 2, shot 3 frozen.
 */
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

import { SpreadsheetGrid, type SpreadsheetGridProps } from '../SpreadsheetGrid';
import type { CellEdit, GridColumn } from '../types';
import type { PastePreview } from '../pastePreview';

interface Row {
  id: string;
  len: number;
  az: number;
  left: number | null;
  frozen?: boolean;
  station?: boolean;
}

const shot = (id: string, len: number, az: number, extra: Partial<Row> = {}): Row => ({ id, len, az, left: 0.5, ...extra });
const SHOTS: Row[] = [
  shot('s0', 5.2, 10),
  shot('s1', 7.9, 20),
  { id: 'station', len: NaN, az: NaN, left: null, station: true },
  shot('s2', 6, 30),
  shot('s3', 9, 40, { frozen: true }),
  shot('s4', 4, 50),
];

const badge = vi.fn();
const reading = (key: 'len' | 'az', header: string, validate: (v: number) => string | null): GridColumn<Row> => ({
  key,
  header,
  kind: 'number',
  editable: true,
  isApplicable: (r) => !r.station,
  isEditable: (r) => !r.station && !r.frozen,
  getValue: (r) => r[key],
  format: (v) => (Number.isFinite(v) ? (v as number).toFixed(1) : ''),
  validate: (v) => (typeof v === 'number' ? validate(v) : null),
  lockedReason: () => 'Frozen shot',
});
const COLUMNS: GridColumn<Row>[] = [
  { ...reading('len', 'Len (m)', (v) => (v <= 0 ? 'Length must be greater than 0' : null)), fixHint: (v) => (v === 0 ? 'For a tie, type 0.001.' : null) },
  reading('az', 'Az', (v) => (v < 0 || v >= 360 ? 'Azimuth must be between 0 and 360' : null)),
  { key: 'left', header: 'L', kind: 'number-nullable', editable: true, isApplicable: (r) => !r.station, getValue: (r) => r.left },
  {
    key: 'badge',
    header: 'B',
    editable: true,
    isApplicable: (r) => !r.station,
    getValue: () => 'x',
    render: () => <button type="button" data-testid="badge" onClick={badge}>B</button>,
  },
];

interface HostProps extends Partial<SpreadsheetGridProps<Row>> {
  onBatch?: (edits: CellEdit[]) => unknown;
  initial?: Row[];
  blocked?: string | null;
}
let setHostRows: (rows: Row[]) => void;
let preview: PastePreview | null;

function Host({ onBatch, initial = SHOTS, blocked = null, ...rest }: HostProps) {
  const [rows, setRows] = useState(initial);
  const [value, setValue] = useState<PastePreview | null>(null);
  setHostRows = setRows;
  preview = value;
  return (
    <SpreadsheetGrid<Row>
      columns={COLUMNS}
      rows={rows}
      rowKey={(r) => r.id}
      height={400}
      onEdit={vi.fn()}
      onBatchEdit={(edits) => {
        const result = onBatch?.(edits);
        if (result === undefined) setRows((prev) => prev.map((r, i) => Object.assign({}, r, ...edits.filter((e) => e.row === i).map((e) => ({ [e.colKey]: e.value })))));
        return result;
      }}
      pastePreview={{ value, onChange: setValue, describe: (a, b) => `rows ${a} to ${b}`, blocked }}
      {...rest}
    />
  );
}

const grid = () => document.querySelector('[role="grid"]') as HTMLElement;
const cell = (r: number, k: string) => screen.getByTestId(`grid-cell-${r}-${k}`);
const text = (r: number, k: string) => cell(r, k).textContent;
const editor = () => screen.queryByTestId('grid-cell-editor') as HTMLTextAreaElement | null;
const strip = () => screen.queryByTestId('grid-paste-strip');
const summary = () => screen.getByTestId('grid-paste-summary').textContent;
const apply = () => screen.getByTestId('grid-paste-apply');
const active = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');
const pasteAt = (r: number, k: string, value: string) => {
  fireEvent.mouseDown(cell(r, k));
  fireEvent.mouseUp(window);
  fireEvent.paste(grid(), { clipboardData: { getData: () => value } });
};
const type = (value: string, key = 'Enter') => {
  fireEvent.change(editor()!, { target: { value } });
  fireEvent.keyDown(editor()!, { key });
};
const press = (key: string, init: KeyboardEventInit = {}) => fireEvent.keyDown(document.activeElement ?? grid(), { key, ...init });

afterEach(() => {
  badge.mockClear();
  vi.useRealTimers();
});

describe('a paste with a problem is held', () => {
  it('writes nothing, shows the pasted values in place, and opens the first problem with its reason', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(0, 'len', '3.2\t80\n0\t90');
    expect(onBatch).not.toHaveBeenCalled();
    expect(summary()).toBe('Paste preview, nothing saved yet. rows 0 to 1: 4 values, 1 to fix.');
    expect([text(0, 'len'), text(0, 'az'), text(1, 'az')]).toEqual(['3.2', '80.0', '90.0']);
    expect(cell(0, 'len')).toHaveClass('sg-cell-pasted');
    expect(cell(1, 'len')).toHaveClass('sg-cell-problem');
    expect(editor()).toHaveValue('0');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent(/Length must be greater than 0\.\s*For a tie, type 0\.001\.\s*Keep 7\.9/);
    expect(apply()).toBeDisabled();
    expect(screen.getByTestId('grid-paste-frame')).toHaveAttribute('data-rect', '0,0,1,1');
  });

  it('a clean paste never opens it', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(0, 'len', '3.2\t80\n4.1\t90');
    expect(strip()).toBeNull();
    expect(onBatch).toHaveBeenCalledTimes(1);
  });

  it('the last fix puts the keyboard on Paste, which writes everything as one batch', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(0, 'len', '3.2\t80\n0\t90');
    type('0.4');
    expect(editor()).toBeNull();
    expect(apply()).toBeEnabled();
    expect(apply()).toHaveFocus();
    expect(apply()).toHaveTextContent('Paste 4 values');
    fireEvent.click(apply());
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onBatch.mock.calls[0]![0]).toEqual([
      { row: 0, colKey: 'len', value: 3.2 },
      { row: 0, colKey: 'az', value: 80 },
      { row: 1, colKey: 'len', value: 0.4 },
      { row: 1, colKey: 'az', value: 90 },
    ]);
    expect(strip()).toBeNull();
    expect(text(1, 'len')).toBe('0.4');
    expect(document.activeElement).toBe(grid());
  });

  it('text that is still wrong stays open with its new reason', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\t10');
    type('7.9?');
    expect(editor()).toHaveValue('7.9?');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent('This is not a number.');
  });

  it('a cell it does not change is drawn as the column draws it', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\t10\t0.5\tx');
    expect(cell(0, 'az')).toHaveClass('sg-cell-pasted');
    expect(text(0, 'az')).toBe('10.0');
    expect(cell(0, 'badge')).toHaveClass('sg-cell-pasted');
    expect(cell(0, 'badge').querySelector('button')).not.toBeNull(); // not the text "x"
  });

  it('an empty required reading is a problem; an optional one is cleared', () => {
    render(<Host />);
    pasteAt(0, 'len', '3\t\t');
    expect(summary()).toContain('3 values, 1 to fix.');
    expect(active()).toBe('grid-cell-0-az');
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent('A reading is required here.');
    expect(cell(0, 'left')).toHaveClass('sg-cell-pasted');
  });

  it('flows past the station row, which is in the frame but takes and reports nothing', () => {
    render(<Host />);
    pasteAt(1, 'len', '1\t1\nx\t2');
    expect(summary()).toContain('rows 1 to 3: 4 values, 1 to fix.');
    expect(screen.getByTestId('grid-paste-frame')).toHaveAttribute('data-rect', '1,0,3,1');
    expect(cell(2, 'len')).toHaveClass('sg-cell-na');
  });
});

describe('moving between problems', () => {
  const BAD = '0\t400\n1\t20';

  it('Enter on a fix goes to the next one, F8 and Shift+F8 step without fixing', () => {
    render(<Host />);
    pasteAt(0, 'len', BAD);
    expect(active()).toBe('grid-cell-0-len');
    fireEvent.keyDown(editor()!, { key: 'F8' });
    expect(active()).toBe('grid-cell-0-az');
    expect(editor()).toHaveValue('400');
    fireEvent.keyDown(editor()!, { key: 'F8' });
    expect(active()).toBe('grid-cell-0-len'); // around the end
    fireEvent.keyDown(editor()!, { key: 'F8', shiftKey: true });
    expect(active()).toBe('grid-cell-0-az');
    type('40');
    expect(active()).toBe('grid-cell-0-len');
    expect(summary()).toContain('1 to fix.');
    fireEvent.click(screen.getByTestId('grid-paste-next'));
    expect(editor()).toHaveValue('0');
  });

  it('F8 takes what was typed so far', () => {
    render(<Host />);
    pasteAt(0, 'len', BAD);
    fireEvent.change(editor()!, { target: { value: '8' } });
    fireEvent.keyDown(editor()!, { key: 'F8' });
    expect(text(0, 'len')).toBe('8.0');
    expect(active()).toBe('grid-cell-0-az');
  });

  it('any pasted cell can be edited, one outside cannot', () => {
    const onEdit = vi.fn();
    render(<Host onEdit={onEdit} />);
    pasteAt(0, 'len', BAD);
    fireEvent.doubleClick(cell(1, 'az'));
    expect(editor()).toHaveValue('20');
    type('25');
    expect(text(1, 'az')).toBe('25.0');

    fireEvent.doubleClick(cell(5, 'len'));
    expect(editor()).toBeNull();
    expect(summary()).toContain('Finish this paste first: Paste or Cancel.');
    fireEvent.mouseDown(cell(5, 'len'));
    press('7');
    expect(editor()).toBeNull();
    // A control drawn inside a cell writes too.
    fireEvent.click(screen.getAllByTestId('badge')[4]!);
    expect(badge).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
  });
});

describe('locked cells', () => {
  it('stop the paste when the value differs, and can only keep what they hold', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(4, 'len', '9.0\t41\t2');
    // 9.0 is what the frozen cell shows; 41 is not.
    expect(summary()).toContain('3 values, 1 to fix.');
    expect(active()).toBe('grid-cell-4-az');
    expect(editor()).toBeNull();
    expect(screen.getByTestId('grid-cell-problem')).toHaveTextContent(/Frozen shot\.\s*Keep 40\.0/);
    press('Delete');
    expect(text(4, 'az')).toBe('40.0');
    expect(cell(4, 'az')).not.toHaveClass('sg-cell-pasted');
    expect(apply()).toHaveTextContent('Paste 2 values');
    fireEvent.click(apply());
    expect(onBatch.mock.calls[0]![0]).toEqual([{ row: 4, colKey: 'left', value: 2 }]);
  });

  it('one kept offers the other locked cells', () => {
    render(<Host />);
    pasteAt(4, 'len', '1\t2');
    fireEvent.click(screen.getByTestId('grid-cell-problem-keep'));
    expect(screen.getByTestId('grid-paste-offer')).toHaveTextContent('1 more locked cell.');
    press('F9');
    expect(summary()).toContain('0 values.');
    expect(apply()).toHaveTextContent('Close, nothing to paste');
  });
});

describe('the same change for the others', () => {
  it('offers to take the unit off every value written with it', () => {
    render(<Host />);
    pasteAt(0, 'len', '4.4 m\n5.1 m\n5.8m\n0');
    type('4.4');
    const offer = screen.getByTestId('grid-paste-offer');
    expect(offer).toHaveTextContent('You changed "4.4 m" to 4.4.');
    expect(offer).toHaveTextContent('Remove "m" from all 2');
    fireEvent.keyDown(editor()!, { key: 'F9' });
    expect([text(1, 'len'), text(3, 'len')]).toEqual(['5.1', '5.8']);
    expect(screen.queryByTestId('grid-paste-offer')).toBeNull();
    // On to what is left: the 0 on the frozen shot.
    expect(active()).toBe('grid-cell-4-len');
  });

  it('F9 keeps the reading being typed and strips units from the others', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(0, 'len', '4.4 m\n5.1 m\n5.8m');
    type('4.4');
    fireEvent.change(editor()!, { target: { value: '5.4' } });
    fireEvent.keyDown(editor()!, { key: 'F9' });
    fireEvent.click(apply());
    expect(onBatch.mock.calls[0]![0]).toEqual([
      { row: 0, colKey: 'len', value: 4.4 },
      { row: 1, colKey: 'len', value: 5.4 },
      { row: 3, colKey: 'len', value: 5.8 },
    ]);
  });

  it('a decimal comma that reads as a grouped number is one of them', () => {
    render(<Host />);
    pasteAt(0, 'len', '7,9\n12,345');
    expect(summary()).toContain('1 to fix.'); // 12,345 is a valid 12345
    type('7.9');
    expect(screen.getByTestId('grid-paste-strip')).toHaveTextContent('1 more Len value written the same way.');
    press('F9');
    expect(text(1, 'len')).toBe('12.3');
  });

  it('never offers one reading for the others', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\n0');
    type('3.2');
    expect(screen.queryByTestId('grid-paste-offer')).toBeNull();
    expect(editor()).toHaveValue('0');
  });

  it('Delete over a run of pasted cells empties them', () => {
    render(<Host />);
    pasteAt(0, 'left', '-\n-\n-');
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    fireEvent.mouseDown(cell(0, 'left'));
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(cell(3, 'left'), { shiftKey: true });
    fireEvent.mouseUp(window);
    press('Delete');
    expect(summary()).toContain('3 values, ready to paste.');
  });
});

describe('ways out', () => {
  it('Esc closes the editor, then drops the paste and restores the selection', () => {
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} />);
    pasteAt(0, 'len', '1\t1\nx\t2');
    expect(active()).toBe('grid-cell-1-len');
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    expect(strip()).not.toBeNull();
    press('Escape');
    expect(strip()).toBeNull();
    expect(active()).toBe('grid-cell-0-len');
    expect(text(0, 'len')).toBe('5.2');
    expect(onBatch).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(grid());
  });

  it('Undo walks back through the corrections, then the paste; Redo forward again', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\t400');
    type('8');
    type('40');
    fireEvent.mouseDown(cell(0, 'len'));
    press('z', { ctrlKey: true });
    expect(text(0, 'az')).toBe('400');
    press('z', { ctrlKey: true });
    expect(text(0, 'len')).toBe('0');
    press('y', { ctrlKey: true });
    expect(text(0, 'len')).toBe('8.0');
    press('z', { ctrlKey: true });
    press('z', { ctrlKey: true });
    expect(strip()).toBeNull();
  });

  it('a write the host refuses keeps the paste open', async () => {
    let settle!: (ok: boolean) => void;
    render(<Host onBatch={() => new Promise<boolean>((r) => { settle = r; })} />);
    pasteAt(0, 'len', '0');
    type('8');
    fireEvent.click(apply());
    expect(apply()).toBeDisabled();
    await act(async () => settle(false));
    expect(strip()).not.toBeNull();
    expect(apply()).toBeEnabled();
    fireEvent.click(apply());
    await act(async () => settle(true));
    expect(strip()).toBeNull();
  });

  it('a write that settles after another project came on screen does not touch its paste', async () => {
    let answer = (_: boolean) => {};
    const host = (value: PastePreview | null, onChange: (p: PastePreview | null) => void) => (
      <SpreadsheetGrid<Row>
        columns={COLUMNS} rows={SHOTS} rowKey={(r) => r.id} height={400} onEdit={vi.fn()}
        onBatchEdit={() => new Promise<boolean>((resolve) => { answer = resolve; })}
        pastePreview={{ value, onChange }}
      />
    );
    let sent: PastePreview | null = null;
    const first = vi.fn((p: PastePreview | null) => { sent = p; });
    const second = vi.fn();
    const { rerender } = render(host(null, first));
    pasteAt(0, 'len', 'x');
    rerender(host(sent, first));
    type('3');
    rerender(host(sent, first));
    fireEvent.click(apply());
    expect(sent).toMatchObject({ writing: true });
    rerender(host(null, second));
    await act(async () => answer(true));
    expect(first).toHaveBeenLastCalledWith(null);
    expect(second).not.toHaveBeenCalled();
  });

  it('an open menu takes Esc before the paste does', () => {
    render(<Host />);
    pasteAt(0, 'len', 'x');
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    fireEvent.contextMenu(cell(0, 'len'));
    expect(screen.queryByTestId('grid-context-cut')).toBeNull(); // nothing that writes past it
    expect(screen.queryByTestId('grid-context-fill-down')).toBeNull();
    press('Escape');
    expect(screen.queryByTestId('grid-context-menu')).toBeNull();
    expect(strip()).not.toBeNull();
  });

  it('nothing changes it while it is being written', async () => {
    let settle!: (ok: boolean) => void;
    render(<Host onBatch={() => new Promise<boolean>((r) => { settle = r; })} />);
    pasteAt(0, 'len', '0');
    type('8');
    fireEvent.click(apply());
    press('z', { ctrlKey: true });
    press('Escape');
    expect(text(0, 'len')).toBe('8.0');
    await act(async () => settle(true));
    expect(strip()).toBeNull();
  });

  it('a held Enter that fixed the last cell does not paste too', () => {
    render(<Host />);
    pasteAt(0, 'len', '0');
    type('8');
    const repeated = fireEvent.keyDown(apply(), { key: 'Enter', repeat: true });
    expect(repeated).toBe(false);
  });
});

describe('the table moves under it', () => {
  it('follows its rows through a sort, and goes on with those that are left', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\n8');
    act(() => setHostRows([SHOTS[5]!, SHOTS[1]!, SHOTS[0]!]));
    expect(text(2, 'len')).toBe('0');
    expect(text(1, 'len')).toBe('8.0');
    act(() => setHostRows([SHOTS[5]!, SHOTS[1]!]));
    expect(summary()).toContain('1 value left out: the row is gone.');
    expect(summary()).toContain('1 value, ready to paste.');
  });

  it('judges the cells as they are now: a shot frozen meanwhile is a problem', () => {
    render(<Host />);
    pasteAt(0, 'len', '0\n8');
    type('3');
    expect(apply()).toBeEnabled();
    act(() => setHostRows(SHOTS.map((r) => (r.id === 's1' ? { ...r, frozen: true } : r))));
    expect(apply()).toBeDisabled();
    expect(cell(1, 'len')).toHaveClass('sg-cell-problem');
  });

  it('a column hidden meanwhile stays while it holds pasted values', () => {
    const { rerender } = render(<Host />);
    pasteAt(0, 'len', '0');
    rerender(<Host hiddenColumns={['len', 'left']} />);
    expect(cell(0, 'len')).toBeInTheDocument();
    expect(screen.queryByTestId('grid-cell-0-left')).toBeNull();
  });

  it('waits while editing is off, and refuses a new paste there', () => {
    const { rerender } = render(<Host />);
    pasteAt(0, 'len', '0');
    type('3');
    rerender(<Host blocked="This view is read-only." />);
    expect(summary()).toContain('This view is read-only.');
    expect(apply()).toBeDisabled();
    expect(cell(0, 'len')).toHaveClass('sg-cell-pasted'); // the value is fine
    rerender(<Host />);
    expect(apply()).toBeEnabled();
  });

  it('a paste into a read-only table says why and opens nothing', () => {
    const onBlocked = vi.fn();
    const onBatch = vi.fn();
    render(<Host onBatch={onBatch} pastePreview={{ value: null, onChange: vi.fn(), blocked: 'no', onBlocked }} />);
    pasteAt(0, 'len', '3\t80');
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBatch).not.toHaveBeenCalled();
  });
});

describe('the clipboard over it', () => {
  it('a corrected column pasted onto the preview replaces the text', () => {
    render(<Host />);
    pasteAt(0, 'len', '4 m\t1\n5 m\t2');
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    pasteAt(0, 'len', '4\n5');
    expect(summary()).toContain('4 values, ready to paste.');
    pasteAt(0, 'len', '1\n2\n3');
    expect(summary()).toContain('Finish this paste first');
    expect(text(0, 'len')).toBe('4.0');
  });

  it('a cut empties its cells only once the held paste is written', async () => {
    const onBatch = vi.fn();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    render(<Host onBatch={onBatch} initial={[shot('a', 5, 1, { left: 3 }), shot('b', 6, 2), shot('c', 7, 3, { frozen: true })]} />);
    fireEvent.mouseDown(cell(0, 'az'));
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(cell(0, 'left'), { shiftKey: true });
    fireEvent.mouseUp(window);
    await act(async () => press('x', { ctrlKey: true }));
    pasteAt(2, 'az', '1.0\t3');
    expect(summary()).toContain('2 values, 1 to fix.');
    expect(onBatch).not.toHaveBeenCalled();
    press('Delete'); // keep the frozen azimuth
    fireEvent.click(apply());
    // The left reading moved; the azimuth did not, so it stays where it was.
    expect(onBatch.mock.calls[0]![0]).toEqual([
      { row: 2, colKey: 'left', value: 3 },
      { row: 0, colKey: 'left', value: null },
    ]);
  });
});

describe('a cut required reading', () => {
  const pasteCutLengths = async (props: HostProps, at: number) => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockResolvedValue(undefined) }, configurable: true });
    render(<Host initial={[shot('a', 5, 1), shot('b', 6, 2), shot('c', 7, 3), shot('d', 8, 4), shot('e', 9, 5, { frozen: true })]} {...props} />);
    fireEvent.mouseDown(cell(0, 'len'));
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(cell(1, 'len'), { shiftKey: true });
    fireEvent.mouseUp(window);
    await act(async () => press('x', { ctrlKey: true }));
    pasteAt(at, 'len', '5.0\n6.0');
    await act(async () => undefined);
  };

  it('stays where it was cut from when the host refuses the move', async () => {
    const onClearMissing = vi.fn();
    const onBatch = vi.fn(() => Promise.resolve(false));
    await pasteCutLengths({ onBatch, onClearMissing }, 2);
    expect(onBatch).toHaveBeenCalledTimes(1);
    expect(onClearMissing).not.toHaveBeenCalled();
    expect(cell(0, 'len')).not.toHaveClass('sg-cell-missing');
  });

  it('is emptied once a held move is written, not when that is refused', async () => {
    const onClearMissing = vi.fn();
    const answers = [false, true];
    await pasteCutLengths({ onBatch: () => Promise.resolve(answers.shift()), onClearMissing }, 3);
    expect(summary()).toContain('2 values, 1 to fix.');
    press('Delete'); // keep the frozen shot's length
    await act(async () => { fireEvent.click(apply()); });
    expect(strip()).not.toBeNull();
    expect(onClearMissing).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(apply()); });
    expect(strip()).toBeNull();
    expect(onClearMissing.mock.calls).toEqual([[0, 'len']]);
  });
});

describe('rows whose key is their place', () => {
  it('the values follow the row the host names, not the place', () => {
    const rows = [shot('a', 5, 1), shot('b', 6, 2)];
    const Placed = () => {
      const [value, setValue] = useState<PastePreview | null>(null);
      const [list, setList] = useState(rows);
      setHostRows = setList;
      return (
        <SpreadsheetGrid<Row>
          columns={COLUMNS} rows={list} rowKey={(_r, i) => i} height={400} onEdit={vi.fn()} onBatchEdit={vi.fn()}
          pastePreview={{ value, onChange: setValue, rowId: (i) => list[i]!.id }}
        />
      );
    };
    render(<Placed />);
    pasteAt(1, 'len', '0');
    press('Escape');
    act(() => setHostRows([shot('new', 1, 1), ...rows]));
    expect(text(1, 'len')).toBe('5.0');
    expect(text(2, 'len')).toBe('0');
    act(() => setHostRows([rows[0]!]));
    expect(summary()).toBe('Paste preview, nothing saved yet. 0 values. 1 value left out: the row is gone.');
  });
});

describe('a paste that adds rows', () => {
  const template: Row = { id: 'new', len: NaN, az: NaN, left: null };

  it('shows them, and hands them over with the rest', () => {
    const onBatch = vi.fn((_edits: CellEdit[]) => true);
    render(<Host onBatch={onBatch} pasteGrowsRows={{ growRowTemplate: () => template }} />);
    pasteAt(5, 'len', '1\t1\nx\t2\n3\t3');
    expect(text(7, 'az')).toBe('3.0');
    expect(active()).toBe('grid-cell-6-len');
    type('2');
    fireEvent.click(apply());
    expect(onBatch.mock.calls[0]![0].map((e) => e.row)).toEqual([5, 5, 6, 6, 7, 7]);
    expect(screen.queryByTestId('grid-cell-6-len')).toBeNull();
    expect(preview).toBeNull();
  });
});

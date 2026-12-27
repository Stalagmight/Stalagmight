/**
 * The shot editor's rows are a form: text a column refuses stays in its cell,
 * the row counts as incomplete, and the host's Save waits (#917).
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: () => {},
  }),
}));

import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n';
import { ShotTableEditor } from '../ShotTableEditor';
import { blankEditableShot, type EditableShot } from '../editableShot';
import { isBlankNewShot, isShotComplete } from '../editableShotStatus';
import { EDITABLE_AZIMUTH_AVG_KEY as AZ } from '../editableShotColumns';
import { useUIStore } from '../../../store/uiStore';

const shot = (id: number, over: Partial<EditableShot> = {}): EditableShot => ({
  id, length: 10, azimuth_in: 90, azimuth_out: 90, depth_in: 1, depth_out: 2, pitch_in: null, pitch_out: null,
  left: 1, right: null, up: null, down: null, comment: null, kind: 'Normal', ...over,
});

let shots: EditableShot[];
function Host({ initial, frozen }: { initial: EditableShot[]; frozen?: Set<number> }) {
  const [rows, setRows] = useState(initial);
  shots = rows;
  const add = (n: number) => setRows((prev) => [...prev, ...Array.from({ length: n }, (_, i) => blankEditableShot(-1 - prev.length - i))]);
  return (
    <ShotTableEditor
      shots={rows}
      onShotChange={(index, field, value) => setRows((prev) => prev.map((s, i) => (i === index ? { ...s, [field]: value } : s)))}
      onAddShot={() => add(1)}
      onAddShots={add}
      onDeleteShot={vi.fn()}
      {...(frozen ? { frozenShotIndices: frozen } : {})}
    />
  );
}

beforeAll(() => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
});

const cell = (r: number, k: string) => screen.getByTestId(`shot-editor-cell-${r}-${k}`);
const pasteAt = (r: number, k: string, text: string) => {
  fireEvent.mouseDown(cell(r, k));
  fireEvent.mouseUp(window);
  fireEvent.paste(document.querySelector('[role="grid"]')!, { clipboardData: { getData: () => text } });
};

describe('ShotTableEditor keeps what a column refuses', () => {
  it('a pasted zero and a word stay, red and explained, and the row is incomplete', () => {
    render(<Host initial={[shot(1), shot(2)]} />);
    pasteAt(0, 'length', '3\t80\n0\tabc');
    expect(cell(0, 'length')).toHaveTextContent('3.0');
    expect(cell(1, 'length')).toHaveClass('sg-cell-problem');
    expect(cell(1, 'length')).toHaveTextContent('0');
    expect(cell(1, AZ)).toHaveTextContent('abc');
    expect(isShotComplete(shots[0]!, AZ)).toBe(true);
    expect(isShotComplete(shots[1]!, AZ)).toBe(false);
    fireEvent.mouseDown(cell(1, 'length'));
    expect(screen.getByTestId('shot-editor-cell-problem')).toHaveTextContent(/Length must be greater than 0\.\s*For a tie, type 0\.001\./);
  });

  it('text refused in an optional column blocks the row too; clearing it settles it', () => {
    render(<Host initial={[shot(1)]} />);
    pasteAt(0, 'left', '-');
    expect(isShotComplete(shots[0]!, AZ)).toBe(false);
    fireEvent.keyDown(document.querySelector('[role="grid"]')!, { key: 'Delete' });
    expect(shots[0]!.refused).toBeUndefined();
    expect(shots[0]!.left).toBeNull();
    expect(isShotComplete(shots[0]!, AZ)).toBe(true);
  });

  it('the value a cell already has, pasted over refused text, settles it', () => {
    render(<Host initial={[shot(1, { kind: 'Reference' }), shot(2)]} />);
    pasteAt(0, 'left', '-');
    pasteAt(0, 'kind', 'x');
    expect(Object.keys(shots[0]!.refused!)).toEqual(['left', 'kind']);
    pasteAt(0, 'left', '\n1'); // blank over the dash; the other row is unchanged
    pasteAt(0, 'kind', 'R');
    expect(shots[0]).toMatchObject({ left: null, kind: 'Reference' });
    expect(shots[0]!.refused).toBeUndefined();
    expect(isShotComplete(shots[0]!, AZ)).toBe(true);
  });

  it('a typed zero left behind by a click stays in the cell', () => {
    render(<Host initial={[shot(1), shot(2)]} />);
    fireEvent.doubleClick(cell(0, 'length'));
    fireEvent.change(screen.getByTestId('shot-editor-cell-editor'), { target: { value: '0' } });
    fireEvent.mouseDown(cell(1, 'length'));
    expect(screen.queryByTestId('shot-editor-cell-editor')).toBeNull();
    expect(cell(0, 'length')).toHaveTextContent('0');
    fireEvent.doubleClick(cell(0, 'length'));
    expect(screen.getByTestId('shot-editor-cell-editor')).toHaveValue('0');
    fireEvent.change(screen.getByTestId('shot-editor-cell-editor'), { target: { value: '4' } });
    fireEvent.keyDown(screen.getByTestId('shot-editor-cell-editor'), { key: 'Enter' });
    expect(shots[0]).toMatchObject({ length: 4 });
    expect(shots[0]!.refused).toBeUndefined();
  });

  it('refused text on a new row makes it a row to finish, not a blank to drop', () => {
    render(<Host initial={[shot(1)]} />);
    pasteAt(1, 'length', '5 m');
    expect(shots).toHaveLength(2);
    expect(isBlankNewShot(shots[1]!)).toBe(false);
    expect(isShotComplete(shots[1]!, AZ)).toBe(false);
  });

  it('a paste that would change a frozen shot is refused whole', () => {
    useUIStore.setState({ toasts: [] });
    render(<Host initial={[shot(1), shot(2)]} frozen={new Set([1])} />);
    pasteAt(0, 'length', '3\n4');
    expect(shots.map((s) => s.length)).toEqual([10, 10]);
    expect(useUIStore.getState().toasts.map((toast) => toast.message)).toEqual(['Nothing pasted \u00b7 1 read-only, left as it was']);
  });
});

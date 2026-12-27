// @vitest-environment jsdom
/** Undo and Redo while a table on screen holds a paste (#917). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeIpc = vi.hoisted(() => vi.fn(async () => ({ success: true, warnings: [], error: null, line_ids: [] })));
vi.mock('../../utils/ipc', () => ({ invokeIpc, getErrorMessage: String }));

import { changePastePreview, openPastePreview, type PastePreview } from '../../components/common/SpreadsheetGrid/pastePreview';
import { act, renderHook } from '@testing-library/react';
import { hasHeldPaste, heldPaste, setHeldPaste, stepHeldPaste, useHeldPasteSteps, usePastePreviewStore } from '../pastePreviewStore';
import { useProjectStore } from '../projectStore';

const at = { row: 0, colKey: 'length' };
const open = (): PastePreview =>
  openPastePreview(
    [{ row: 3, colKey: 'length', input: { text: '0' }, verdict: { state: 'same' } }],
    (r) => `=${r}`,
    { selection: { anchor: at, focus: at, active: at }, top: 0, left: 0 },
  );
const corrected = (p: PastePreview, text: string) =>
  changePastePreview(p, new Map([[p.cells[0]!, { ...p.cells[0]!, input: { text } }]]), null);
const text = () => heldPaste(usePastePreviewStore.getState(), 'data', 7)?.cells[0]!.input.text;

beforeEach(() => {
  invokeIpc.mockClear();
  useProjectStore.setState({ project: { created_at: 'x' } as never, projectOpenGeneration: 7 });
  usePastePreviewStore.setState({ held: {}, shown: 'data' });
});

describe('undo over a held paste', () => {
  it('steps back through the corrections, then drops the paste, then is the project again', async () => {
    setHeldPaste('data', corrected(corrected(open(), '4'), '5'));
    await useProjectStore.getState().undo();
    expect(text()).toBe('4');
    await useProjectStore.getState().redo();
    expect(text()).toBe('5');
    await useProjectStore.getState().undo();
    await useProjectStore.getState().undo();
    expect(text()).toBe('0');
    await useProjectStore.getState().undo();
    expect(hasHeldPaste('data')).toBe(false);
    expect(invokeIpc).not.toHaveBeenCalled();
    await useProjectStore.getState().undo();
    expect(invokeIpc).toHaveBeenCalledWith('undo', undefined, expect.anything());
  });

  it('leaves a paste alone whose table is not on screen', () => {
    setHeldPaste('data', open());
    usePastePreviewStore.setState({ shown: 'shots:1' });
    expect(stepHeldPaste('undo')).toBe(false);
    expect(hasHeldPaste('data')).toBe(true);
  });

  it('waits while the paste is being written', async () => {
    setHeldPaste('data', { ...corrected(open(), '4'), writing: true });
    await useProjectStore.getState().undo();
    expect(text()).toBe('4');
    expect(invokeIpc).not.toHaveBeenCalled();
  });

  it('the buttons follow the paste on screen, else the project', () => {
    const { result } = renderHook(() => useHeldPasteSteps());
    expect(result.current).toBeNull();
    act(() => setHeldPaste('data', corrected(open(), '4')));
    expect(result.current).toEqual({ undo: true, redo: false });
    act(() => void stepHeldPaste('undo'));
    expect(result.current).toEqual({ undo: true, redo: true });
    act(() => usePastePreviewStore.setState({ shown: 'shots:1' }));
    expect(result.current).toBeNull();
  });

  it('a write that settles after another project opened leaves that one alone', () => {
    setHeldPaste('data', open());
    useProjectStore.setState({ projectOpenGeneration: 8 });
    setHeldPaste('data', corrected(open(), '4'), 7);
    expect(hasHeldPaste('data')).toBe(false);
  });

  it('a paste of another project is nothing here', () => {
    setHeldPaste('data', open());
    useProjectStore.setState({ projectOpenGeneration: 8 });
    expect(stepHeldPaste('undo')).toBe(false);
    setHeldPaste('shots:1', open());
    expect(Object.keys(usePastePreviewStore.getState().held)).toEqual(['shots:1']);
  });
});

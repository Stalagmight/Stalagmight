import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '../../../../i18n';

vi.mock('../../model/edits', () => ({
  buildEditCommands: vi.fn((edits: { row: { key: string; kind: string; lineId: number }; value: unknown }[]) => ({
    commands: edits.map((e) => ({ type: 'set_station_comment', station_ref: { key: e.row.key }, comment: e.value })),
    skipped: [],
  })),
}));

vi.mock('../../../../hooks/useEditingBlocked', () => ({
  // The Data mode's editability is the modes work's (isMapReadOnly); the
  // toolbar reads the shell's ctx.editingBlocked, set per test.
  isEditingBlockedNow: () => false,
  useEditingBlocked: () => false,
}));

import { useDataWorkspaceStore } from '../../store';
import { DATA_COLUMNS, DATA_DEFAULT_HIDDEN } from '../../columnsMeta';
import type { DataColumnKey } from '../../types';
import { useUIStore } from '../../../../store/uiStore';
import { useProjectStore } from '../../../../store/projectStore';
import { buildEditCommands } from '../../model/edits';
import { DATA_PASTE_ID, setHeldPaste } from '../../../../store/pastePreviewStore';
import { openPastePreview } from '../../../common/SpreadsheetGrid/pastePreview';
import { Harness, makeModel, resetStore, LINES } from './harness';
import { linesOnly } from '../../model/lineScope';

const store = () => useDataWorkspaceStore.getState();
const executeBatch = vi.fn(async () => ({ success: true, warnings: [], error: null, line_ids: [] }));

beforeEach(() => {
  resetStore();
  useUIStore.setState({ appMode: 'data', activeDialog: null, toasts: [] });
  useProjectStore.setState({ executeBatch } as never);
  executeBatch.mockClear();
  vi.mocked(buildEditCommands).mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

function renderToolbar(ctxOpts: Parameters<typeof makeModel>[0] = {}) {
  const model = makeModel(ctxOpts);
  return { model, ...render(<Harness model={model} />) };
}

async function typeQuery(text: string) {
  const input = screen.getByTestId('data-find-input') as HTMLInputElement;
  act(() => input.focus());
  fireEvent.change(input, { target: { value: text } });
  await waitFor(() => expect(store().search.query).toBe(text));
  return input as HTMLInputElement;
}

describe('find box', () => {
  it('debounces the query, then counts the matches and selects the first', async () => {
    renderToolbar();
    const input = screen.getByTestId('data-find-input') as HTMLInputElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'sump' } });
    // the input is instant; the store is not yet
    expect(input.value).toBe('sump');
    expect(store().search.query).toBe('');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3'));
    expect(store().currentMatch).toBe(0);
    expect(store().focusRequest?.rowKey).toBe('sh:1:100001');
  });

  it('shows "No results" and an invalid-pattern error', async () => {
    renderToolbar();
    await typeQuery('zzz');
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('No results');
    fireEvent.click(screen.getByTestId('data-find-regex'));
    await typeQuery('su(mp');
    expect(screen.getByTestId('data-find-error')).toHaveTextContent('Invalid pattern');
  });

  it('toggles match case / whole word / regex by click and Alt+C/W/R', async () => {
    renderToolbar();
    const input = await typeQuery('Sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 3'));
    const caseBtn = screen.getByTestId('data-find-match-case');
    fireEvent.click(caseBtn);
    expect(caseBtn).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 1'));
    fireEvent.keyDown(input, { key: 'c', code: 'KeyC', altKey: true });
    expect(store().search.matchCase).toBe(false);
    fireEvent.keyDown(input, { key: 'w', code: 'KeyW', altKey: true });
    expect(store().search.wholeWord).toBe(true);
    expect(screen.getByTestId('data-find-whole-word')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(input, { key: 'r', code: 'KeyR', altKey: true });
    expect(store().search.regex).toBe(true);
  });

  it('Enter / Shift+Enter and the buttons move through the matches, wrapping', async () => {
    renderToolbar();
    const input = await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3'));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('2 of 3');
    expect(store().focusRequest).toMatchObject({ rowKey: 'st:1:1', colKey: 'comment', align: 'center' });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('3 of 3');
    fireEvent.click(screen.getByTestId('data-find-next'));
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3');
    fireEvent.click(screen.getByTestId('data-find-prev'));
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('3 of 3');
  });

  it('starts from the active row when the pattern changes', async () => {
    renderToolbar();
    act(() => store().setActiveRowKey('sh:2:200001'));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('3 of 3'));
  });

  it('scrolls to the match without taking focus from the find box', async () => {
    renderToolbar();
    const input = await typeQuery('sump');
    await waitFor(() => expect(store().focusRequest?.rowKey).toBe('sh:1:100001'));
    expect(document.activeElement).toBe(input);
    expect(store().focusRequest?.takeFocus).toBe(false);
  });

  it('Escape right after editing does not let the pending query reopen find', async () => {
    renderToolbar();
    const input = await typeQuery('s');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(store().search.open).toBe(false);
    await new Promise((r) => setTimeout(r, 250));
    expect(store().search.open).toBe(false);
  });

  it('Escape clears the query, then closes find', async () => {
    renderToolbar();
    const input = await typeQuery('sump');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(store().search.query).toBe('');
    expect(store().search.open).toBe(true);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(store().search.open).toBe(false);
  });

  it('search options: row and column scope, only matching rows', async () => {
    renderToolbar();
    act(() => store().setFilters({ scope: linesOnly([2]) }));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 1'));
    fireEvent.click(screen.getByTestId('data-find-options'));
    const menu = screen.getByTestId('data-find-options-menu');
    fireEvent.click(within(menu).getByTestId('data-find-rows-all'));
    expect(store().search.rowScope).toBe('all');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 3'));
    // revealed rows get a chip with Hide
    expect(screen.getByTestId('data-chip-revealed')).toHaveTextContent('2 rows shown by search');
    fireEvent.click(within(menu).getByTestId('data-find-cols-custom'));
    expect(store().search.columnScope).toBe('custom');
    expect(store().search.columns.length).toBeGreaterThan(0);
    fireEvent.click(within(menu).getByTestId('data-find-col-comment'));
    expect(store().search.columns).not.toContain('comment');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('No results'));
    fireEvent.click(within(menu).getByTestId('data-find-only-matching'));
    expect(store().search.onlyMatchingRows).toBe(true);
    expect(screen.getByTestId('data-find-options')).toHaveAttribute('data-active', 'true');
  });
});

describe('replace', () => {
  it('Replace all asks first with exact counts, then runs ONE batch and toasts a summary', async () => {
    renderToolbar({ frozen: ['1:0'] });
    act(() => store().setSearch({ replaceOpen: true, replacement: 'pool', columnScope: 'all' }));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 3'));
    fireEvent.click(screen.getByTestId('data-replace-all'));
    expect(screen.getByTestId('data-replace-confirm-text')).toHaveTextContent('Replace 3 matches in 3 cells?');
    fireEvent.click(screen.getByTestId('data-replace-confirm-ok'));
    await waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));
    const commands = (executeBatch.mock.calls[0] as unknown as [{ comment: unknown }[]])[0];
    expect(commands.map((c) => c.comment)).toEqual(['pool one', 'pool pool', 'pool']);
    await waitFor(() =>
      expect(useUIStore.getState().toasts.map((x) => x.message)).toContain('Replaced 3'),
    );
  });

  it('waits while Data holds a paste, and says what to finish first', async () => {
    const at = { row: 0, colKey: 'length' };
    useProjectStore.setState({ project: {} as never, projectOpenGeneration: 1 });
    act(() => setHeldPaste(DATA_PASTE_ID, openPastePreview([], String, { selection: { anchor: at, focus: at, active: at }, top: 0, left: 0 })));
    renderToolbar();
    act(() => store().setSearch({ replaceOpen: true, replacement: 'x' }));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 3'));
    fireEvent.click(screen.getByTestId('data-replace-all'));
    fireEvent.click(screen.getByTestId('data-replace-one'));
    expect(screen.queryByTestId('data-replace-confirm')).toBeNull();
    expect(useUIStore.getState().toasts.map((x) => x.message)).toContain('Finish this paste first: Paste or Cancel.');
    expect(executeBatch).not.toHaveBeenCalled();
    act(() => setHeldPaste(DATA_PASTE_ID, null));
    useProjectStore.setState({ project: null });
  });

  it('a pending Replace all confirmation is dropped when the matches change', async () => {
    renderToolbar();
    act(() => store().setSearch({ replaceOpen: true, replacement: 'x' }));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 3'));
    fireEvent.click(screen.getByTestId('data-replace-all'));
    expect(screen.getByTestId('data-replace-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('data-find-match-case'));
    await waitFor(() => expect(screen.queryByTestId('data-replace-confirm')).toBeNull());
    expect(executeBatch).not.toHaveBeenCalled();
  });

  it('states the read-only matches it will skip', async () => {
    // length of the frozen shot (index 0) is locked
    renderToolbar({ frozen: ['1:0'] });
    act(() => store().setSearch({ replaceOpen: true, replacement: '2', columnScope: 'custom', columns: ['length'] }));
    await typeQuery('1');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('of 2'));
    expect(screen.getByTestId('data-find-locked')).toHaveTextContent('1 read-only');
    fireEvent.click(screen.getByTestId('data-replace-all'));
    expect(screen.getByTestId('data-replace-confirm-text')).toHaveTextContent(
      'Replace 1 match in 1 cell? 1 match in a row name or read-only cell will be skipped.',
    );
    fireEvent.click(screen.getByTestId('data-replace-confirm-cancel'));
    expect(screen.queryByTestId('data-replace-confirm')).toBeNull();
    expect(executeBatch).not.toHaveBeenCalled();
  });

  it('Replace replaces only the current match and Skip moves on', async () => {
    renderToolbar();
    act(() => store().setSearch({ replaceOpen: true, replacement: 'X' }));
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3'));
    fireEvent.click(screen.getByTestId('data-replace-skip'));
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('2 of 3');
    fireEvent.click(screen.getByTestId('data-replace-one'));
    await waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));
    const edits = vi.mocked(buildEditCommands).mock.calls[0]![0];
    expect(edits.map((e) => [e.row.key, e.value])).toEqual([['st:1:1', 'X pool']]);
  });

  it('Replace on a number shown rounded asks first; a number shown exactly does not', async () => {
    const model = makeModel({ precision: 1 }, [{ id: 1, name: 'M', shots: [{ length: 13.46 }, { length: 12 }] }]);
    render(<Harness model={model} />);
    act(() => store().setSearch({ replaceOpen: true, replacement: '2', columnScope: 'custom', columns: ['length'] }));
    await typeQuery('13');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 1'));
    fireEvent.click(screen.getByTestId('data-replace-one'));
    expect(screen.getByTestId('data-replace-confirm')).toHaveAttribute('data-kind', 'one');
    expect(screen.getByTestId('data-replace-confirm-text')).toHaveTextContent(
      'This number is shown rounded (13.46 shown as 13.5); replacing writes the value as shown. Replace?',
    );
    expect(screen.getByTestId('data-replace-confirm-ok')).toHaveTextContent('Replace');
    expect(buildEditCommands).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('data-replace-confirm-cancel'));
    expect(screen.queryByTestId('data-replace-confirm')).toBeNull();
    expect(executeBatch).not.toHaveBeenCalled();

    // Enter in the replace box asks the same; Replace then writes as shown.
    fireEvent.keyDown(screen.getByTestId('data-replace-input'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('data-replace-confirm-ok'));
    await waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(1));
    expect(vi.mocked(buildEditCommands).mock.calls[0]![0].map((e) => [e.row.key, e.value])).toEqual([['sh:1:100001', 2.5]]);

    // 12 shows as "12.0": nothing hidden, no question.
    await typeQuery('12');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 1'));
    fireEvent.click(screen.getByTestId('data-replace-one'));
    expect(screen.queryByTestId('data-replace-confirm')).toBeNull();
    await waitFor(() => expect(executeBatch).toHaveBeenCalledTimes(2));
  });

  it('is disabled with the reason while the data is read-only', async () => {
    renderToolbar({ editingBlocked: true });
    act(() => store().setSearch({ replaceOpen: true }));
    expect(await screen.findByTestId('data-replace-blocked')).toHaveTextContent('read-only');
    expect(screen.getByTestId('data-replace-input')).toBeDisabled();
    expect(screen.queryByTestId('data-replace-all')).toBeNull();
  });
});

describe('keyboard shortcuts', () => {
  it('Ctrl+F focuses find, Ctrl+H opens replace, F3 / Shift+F3 navigate', async () => {
    renderToolbar();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(document.activeElement).toBe(screen.getByTestId('data-find-input'));
    expect(store().search.open).toBe(true);
    await typeQuery('sump');
    await waitFor(() => expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3'));
    fireEvent.keyDown(window, { key: 'F3' });
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('2 of 3');
    fireEvent.keyDown(window, { key: 'F3', shiftKey: true });
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 3');
    fireEvent.keyDown(window, { key: 'h', metaKey: true });
    expect(store().search.replaceOpen).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('data-replace-input')));
  });

  it('stays out of the way behind a dialog and outside Data mode', () => {
    renderToolbar();
    useUIStore.setState({ activeDialog: 'settings' });
    const e1 = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
    window.dispatchEvent(e1);
    expect(e1.defaultPrevented).toBe(false);
    useUIStore.setState({ activeDialog: null, appMode: 'survey' });
    const e2 = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true });
    window.dispatchEvent(e2);
    expect(e2.defaultPrevented).toBe(false);
    expect(store().search.open).toBe(false);
  });
});

describe('filters, chips and menus', () => {
  it('row type control', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-rowtype-shots'));
    expect(store().filters.rowTypes).toBe('shots');
    expect(screen.getByTestId('data-rowtype-shots')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('data-chip-rowtype')).toHaveTextContent('Shots only');
    // a radio group: one tab stop, arrow keys move the choice
    expect(screen.getByTestId('data-rowtype-all')).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(screen.getByTestId('data-rowtype-shots'), { key: 'ArrowRight' });
    expect(store().filters.rowTypes).toBe('all');
    fireEvent.keyDown(screen.getByTestId('data-rowtype-all'), { key: 'ArrowLeft' });
    expect(store().filters.rowTypes).toBe('shots');
  });

  it('one chip per active filter, each removable, and Clear all', () => {
    renderToolbar();
    act(() => {
      store().setFilters({ rowTypes: 'stations', scope: linesOnly([1, 2]) });
      store().setQuickFilter('comments', true);
      store().addCondition({ id: 'c1', colKey: 'length', op: 'gt', value: '30' });
      store().addCondition({ id: 'c2', colKey: 'comment', op: 'contains', value: 'sump' });
      store().setSort({ colKey: 'length', dir: 'desc' });
    });
    const chips = screen.getByTestId('data-chips');
    expect(within(chips).getByTestId('data-chip-lines')).toHaveTextContent('Lines: Main, Side');
    expect(within(chips).getByTestId('data-chip-quick-comments')).toHaveTextContent('With comments');
    expect(within(chips).getByTestId('data-chip-condition-c1')).toHaveTextContent('Length (m) > 30');
    expect(within(chips).getByTestId('data-chip-condition-c2')).toHaveTextContent('Comment contains “sump”');
    // the sort has its own bar, not a chip
    expect(within(chips).queryByTestId('data-chip-sort')).toBeNull();
    fireEvent.click(screen.getByTestId('data-chip-condition-c1-remove'));
    expect(store().filters.conditions.map((c) => c.id)).toEqual(['c2']);
    fireEvent.click(screen.getByTestId('data-chip-lines-remove'));
    expect(store().filters.scope).toBeNull();
    fireEvent.click(screen.getByTestId('data-chips-clear-all'));
    expect(store().filters.rowTypes).toBe('all');
    expect(store().filters.conditions).toEqual([]);
    expect(store().sort).toEqual({ colKey: 'length', dir: 'desc' });
    expect(screen.queryByTestId('data-chips')).toBeNull();
  });

  it('"Show only rows with matches" is a removable chip while it narrows, and Clear all turns it off', () => {
    renderToolbar();
    act(() => store().setSearch({ open: true, query: '', onlyMatchingRows: true }));
    // Nothing to narrow by yet: no chip.
    expect(screen.queryByTestId('data-chip-only-matching')).toBeNull();
    act(() => store().setSearch({ query: 'sump' }));
    expect(screen.getByTestId('data-chip-only-matching')).toHaveTextContent('Only rows with matches');
    fireEvent.click(screen.getByTestId('data-chip-only-matching-remove'));
    expect(store().search.onlyMatchingRows).toBe(false);
    expect(screen.queryByTestId('data-chips')).toBeNull();

    act(() => store().setSearch({ onlyMatchingRows: true }));
    fireEvent.click(screen.getByTestId('data-chips-clear-all'));
    expect(store().search.onlyMatchingRows).toBe(false);
    expect(store().search.query).toBe('sump');
  });

  it('a navigation reveal shows a chip whose Hide clears it; a filter change clears it too', () => {
    renderToolbar();
    act(() => {
      store().setFilters({ scope: linesOnly([2]) });
      store().revealAndFocus({ rowKey: 'st:1:1' });
    });
    expect(screen.getByTestId('data-chip-revealed')).toHaveTextContent('1 row shown by navigation');
    fireEvent.click(screen.getByTestId('data-chip-revealed-hide'));
    expect(store().revealRowKeys).toEqual([]);
    act(() => store().revealAndFocus({ rowKey: 'st:1:1' }));
    act(() => store().setQuickFilter('comments', true));
    expect(store().revealRowKeys).toEqual([]);
  });

  describe('a line just added (#920)', () => {
    const rowsShown = () => screen.getByTestId('harness-rows').textContent!.split(' ');
    const chip = () => screen.queryByTestId('data-chip-added-line');
    const SIDE = ['sec:2', 'st:2:0', 'sh:2:200001', 'st:2:1', 'sh:2:200002', 'st:2:2'];
    const st = useDataWorkspaceStore.getState;

    it('shows whole despite the Lines filter, and its chip names that filter', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } });
        st().showAddedLine(2, 'st:2:0');
      });
      expect(rowsShown()).toEqual(expect.arrayContaining(SIDE));
      expect(chip()).toHaveTextContent('Side just added - the Lines filter would hide it');
      // Its rows are not also counted as "shown by navigation" or "by search".
      expect(screen.queryByTestId('data-chip-revealed')).toBeNull();
      fireEvent.click(screen.getByTestId('data-chip-added-line-hide'));
      expect(chip()).toBeNull();
      expect(rowsShown().filter((k) => k.includes(':2'))).not.toContain('sec:2');
    });

    it('names every filter that would hide it, and only those', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ scope: { groupIds: [], lineIds: [1, 2], heldLineIds: [] }, rowTypes: 'shots' });
        st().addCondition({ id: 'c1', colKey: 'length', op: 'gt', value: '100' });
        st().showAddedLine(2, 'st:2:0');
      });
      expect(chip()).toHaveTextContent(/^Side just added - these filters would hide it: Shots only, Length.* > 100/);
      expect(chip()).not.toHaveTextContent('Lines,');
    });

    it('says when only some of its rows would go', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ rowTypes: 'stations' });
        st().showAddedLine(2, 'st:2:0');
      });
      expect(chip()).toHaveTextContent('Side just added - the Stations only filter would hide some of its rows');
      expect(rowsShown()).toEqual(expect.arrayContaining(SIDE));
    });

    it('has no chip when nothing would hide it', () => {
      render(<Harness model={makeModel()} />);
      act(() => st().showAddedLine(2, 'st:2:0'));
      expect(chip()).toBeNull();
      expect(screen.queryByTestId('data-chips')).toBeNull();
    });

    it('goes back under the filters when they change, and with Clear all', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } });
        st().showAddedLine(2, 'st:2:0');
      });
      act(() => st().setFilters({ rowTypes: 'shots' }));
      expect(st().addedLineId).toBeNull();
      expect(rowsShown()).not.toContain('sec:2');
      act(() => st().showAddedLine(2, 'st:2:0'));
      fireEvent.click(screen.getByTestId('data-chips-clear-all'));
      expect(st().addedLineId).toBeNull();
    });

    it('gives way to a find that starts to narrow the rows, not to one that only searches', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } });
        st().showAddedLine(2, 'st:2:0');
      });
      act(() => st().setSearch({ open: true, query: 'dry' }));
      expect(st().addedLineId).toBe(2);
      act(() => st().setSearch({ onlyMatchingRows: true }));
      expect(st().addedLineId).toBeNull();
      expect(rowsShown()).not.toContain('sec:2');
    });

    it('shows under a find that was narrowing already, and says so', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setSearch({ open: true, query: 'dry', onlyMatchingRows: true });
        st().showAddedLine(2, 'st:2:0');
      });
      expect(rowsShown()).toEqual(expect.arrayContaining(SIDE));
      expect(chip()).toHaveTextContent('Side just added - the Only rows with matches filter would hide it');
    });

    it('still collapses, and expands again, under a filter that would hide it', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } });
        st().showAddedLine(2, 'st:2:0');
        st().toggleLineCollapsed(2);
      });
      expect(rowsShown().filter((k) => /^\w+:2(:|$)/.test(k))).toEqual(['sec:2']);
      act(() => st().toggleLineCollapsed(2));
      expect(rowsShown()).toEqual(expect.arrayContaining(SIDE));
    });

    it('opens expanded even when its id was left on the collapsed list', () => {
      render(<Harness model={makeModel()} />);
      act(() => {
        st().setCollapsedLines([1, 2]);
        st().showAddedLine(2, 'st:2:0');
      });
      expect(st().collapsedLines).toEqual([1]);
      expect(st().activeRowKey).toBe('st:2:0');
    });
  });

  it('lines picker: toggle, Only, All', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-lines-button'));
    fireEvent.click(screen.getByTestId('data-lines-item-1'));
    expect(store().filters.scope?.lineIds).toEqual([2]);
    expect(screen.getByTestId('data-lines-button')).toHaveTextContent('Lines 1/2');
    fireEvent.click(screen.getByTestId('data-lines-item-1'));
    expect(store().filters.scope).toBeNull();
    fireEvent.click(screen.getByTestId('data-lines-only-2'));
    expect(store().filters.scope?.lineIds).toEqual([2]);
    fireEvent.change(screen.getByTestId('data-lines-search'), { target: { value: 'mai' } });
    expect(screen.queryByTestId('data-lines-item-2')).toBeNull();
    fireEvent.click(screen.getByTestId('data-lines-all'));
    expect(store().filters.scope).toBeNull();
  });

  it('lines picker: long names keep both ends, the full name in the tooltip, and no line number', () => {
    const long = (end: string) => ({ id: 0, name: `Downstream Sump Passage Number One ${end}`, shots: [{ length: 5 }] });
    render(<Harness model={makeModel({}, [...LINES, { ...long('Alpha'), id: 3 }, { ...long('Bravo'), id: 4 }])} />);
    fireEvent.click(screen.getByTestId('data-lines-button'));
    const a = screen.getByTestId('data-lines-name-3');
    const b = screen.getByTestId('data-lines-name-4');
    expect(a.textContent).not.toBe(b.textContent);
    expect(a.textContent).toMatch(/^Downstream.*….*Alpha$/);
    expect(a).toHaveAttribute('title', 'Downstream Sump Passage Number One Alpha');
    expect(screen.getByTestId('data-lines-name-1')).toHaveTextContent(/^Main$/);
    expect(screen.getByTestId('data-lines-menu')).not.toHaveTextContent('#');
    fireEvent.change(screen.getByTestId('data-lines-search'), { target: { value: '3' } });
    expect(screen.queryByTestId('data-lines-item-3')).toBeNull();
  });

  it('filter menu: quick filters and the condition builder (with validation)', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-filter-button'));
    fireEvent.click(screen.getByTestId('data-filter-quick-issues'));
    expect(store().filters.quick.issues).toBe(true);
    const value = screen.getByTestId('data-filter-add-value');
    fireEvent.change(value, { target: { value: 'abc' } });
    expect(screen.getByTestId('data-filter-add-submit')).toBeDisabled();
    expect(screen.getByTestId('data-filter-add-problem')).toHaveTextContent('Enter a number');
    fireEvent.change(value, { target: { value: '30' } });
    fireEvent.keyDown(value, { key: 'Enter' });
    expect(store().filters.conditions).toMatchObject([{ colKey: 'length', op: 'eq', value: '30' }]);
    expect(screen.getByTestId('data-filter-button')).toHaveTextContent('Filter (2)');
    fireEvent.click(screen.getByTestId('data-filter-clear'));
    expect(store().filters.conditions).toEqual([]);
  });

  it('columns menu: toggle, Show all, Reset to default, count', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-columns-button'));
    const total = DATA_COLUMNS.length;
    expect(screen.getByTestId('data-columns-count')).toHaveTextContent(`${total} of ${total} shown`);
    fireEvent.click(screen.getByTestId('data-columns-col-comment'));
    expect(store().hiddenColumns).toEqual(['comment']);
    expect(screen.getByTestId('data-columns-count')).toHaveTextContent(`${total - 1} of ${total} shown`);
    // The links are chips over a station's shot-only cells, not a column.
    expect(screen.queryByTestId('data-columns-col-links')).toBeNull();
    fireEvent.click(screen.getByTestId('data-columns-reset'));
    expect(store().hiddenColumns).toEqual([...DATA_DEFAULT_HIDDEN]);
    expect(screen.getByTestId('data-columns-reset')).toBeDisabled();
    fireEvent.click(screen.getByTestId('data-columns-show-all'));
    expect(store().hiddenColumns).toEqual([]);
  });

  it('columns menu reset also brings a split order back in shape (one shot-only block)', () => {
    // Depth inside the shot-only block, as an order from before the rule had it.
    const keys: DataColumnKey[] = DATA_COLUMNS.map((c) => c.key).filter((k) => k !== 'depth');
    keys.splice(keys.indexOf('left'), 0, 'depth');
    act(() => store().setColumnOrder(keys));
    act(() => store().setHiddenColumns(['x']));
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-columns-button'));
    fireEvent.click(screen.getByTestId('data-columns-reset'));
    expect(store().hiddenColumns).toEqual([...DATA_DEFAULT_HIDDEN]);
    // Back to the default order, which the store keeps as [].
    expect(store().columnOrder).toEqual([]);
  });

  it('tint menu picks a mode and shows its key', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-tint-button'));
    fireEvent.click(screen.getByTestId('data-tint-type'));
    expect(store().tintMode).toBe('type');
    expect(screen.getByTestId('data-tint-legend')).toHaveTextContent('Station');
    expect(screen.getByTestId('data-tint-button')).toHaveTextContent('Tint: Row type');
    act(() => store().setTintMode('line'));
    expect(screen.getByTestId('data-tint-button')).toHaveTextContent('Tint: Line');
    fireEvent.click(screen.getByTestId('data-tint-none'));
    expect(screen.queryByTestId('data-tint-legend')).toBeNull();
  });

  it('view menu: line headers and collapse / expand all', () => {
    renderToolbar();
    fireEvent.click(screen.getByTestId('data-view-button'));
    fireEvent.click(screen.getByTestId('data-view-collapse-all'));
    expect(store().collapsedLines).toEqual([1, 2]);
    expect(screen.getByTestId('harness-rows')).toHaveTextContent(/^sec:1 sec:2$/);
    fireEvent.click(screen.getByTestId('data-view-expand-all'));
    expect(store().collapsedLines).toEqual([]);
    fireEvent.click(screen.getByTestId('data-view-line-headers'));
    expect(store().showLineHeaders).toBe(false);
    expect(screen.getByTestId('data-view-collapse-all')).toBeDisabled();
  });

  it('map toggle', () => {
    renderToolbar();
    const btn = screen.getByTestId('data-map-toggle');
    expect(btn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(btn);
    expect(store().mapPaneOpen).toBe(true);
    expect(btn).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('one menu at a time', () => {
  const MENUS = ['data-lines', 'data-columns', 'data-tint', 'data-filter', 'data-view', 'data-find-options'];
  const triggerOf = (menu: string) => screen.getByTestId(menu === 'data-find-options' ? menu : `${menu}-button`);
  const openMenus = () => MENUS.filter((m) => screen.queryByTestId(`${m}-menu`) !== null);
  /** A whole press, as a mouse makes it: the outside-press listener sees it too. */
  const press = (el: HTMLElement) => {
    fireEvent.mouseDown(el);
    fireEvent.mouseUp(el);
    fireEvent.click(el);
  };

  // jsdom has no scrollIntoView.
  beforeEach(() => void (Element.prototype.scrollIntoView = vi.fn()));

  it.each([
    ['mouse', press],
    // Enter and Space on a button arrive as a click with no press before it.
    ['keyboard', (el: HTMLElement) => fireEvent.click(el)],
  ])('each menu replaces the one before, and its own button closes it (%s)', (_, activate) => {
    renderToolbar();
    for (const menu of [...MENUS, ...[...MENUS].reverse()]) {
      if (openMenus()[0] !== menu) activate(triggerOf(menu));
      expect(openMenus()).toEqual([menu]);
    }
    activate(triggerOf(MENUS[0]!));
    expect(openMenus()).toEqual([]);
    activate(triggerOf(MENUS[0]!));
    expect(openMenus()).toEqual([MENUS[0]]);
  });

  it.each([
    ['mouse', press],
    ['keyboard', (el: HTMLElement) => fireEvent.click(el)],
  ])('Filter keeps its place under its own lists, one of them at a time (%s)', (_, activate) => {
    renderToolbar();
    activate(triggerOf('data-filter'));
    activate(screen.getByTestId('data-filter-add-column'));
    const search = screen.getByTestId('data-filter-add-column-search');
    activate(search);
    fireEvent.change(search, { target: { value: 'dep' } });
    expect(search).toBeInTheDocument();
    expect(openMenus()).toEqual(['data-filter']);

    activate(screen.getByTestId('data-filter-add-op'));
    expect(screen.queryByTestId('data-filter-add-column-search')).toBeNull();
    expect(screen.getByTestId('data-filter-add-op-listbox')).toBeInTheDocument();
    expect(openMenus()).toEqual(['data-filter']);

    activate(triggerOf('data-columns'));
    expect(screen.queryByTestId('data-filter-add-op-listbox')).toBeNull();
    expect(openMenus()).toEqual(['data-columns']);
  });

  it('a press beside the list, in the Filter menu, closes only the list', () => {
    renderToolbar();
    press(triggerOf('data-filter'));
    press(screen.getByTestId('data-filter-add-column'));
    press(screen.getByTestId('data-filter-builder'));
    expect(screen.queryByTestId('data-filter-add-column-search')).toBeNull();
    expect(openMenus()).toEqual(['data-filter']);
  });

  it('a pick in the searched Column list lands, and leaves Filter open', () => {
    renderToolbar();
    press(triggerOf('data-filter'));
    press(screen.getByTestId('data-filter-add-column'));
    press(screen.getByTestId('data-filter-add-column-option-comment'));
    expect(screen.getByTestId('data-filter-add-column')).toHaveTextContent('Comment');
    expect(screen.queryByTestId('data-filter-add-column-listbox')).toBeNull();
    expect(openMenus()).toEqual(['data-filter']);
  });
});

describe('sort bar', () => {
  it('says what the rows are sorted by and returns to survey order', () => {
    renderToolbar();
    expect(screen.queryByTestId('data-sort-bar')).toBeNull();
    act(() => store().setSort({ colKey: 'length', dir: 'asc' }));
    expect(screen.getByTestId('data-sort-bar-text')).toHaveTextContent(
      'Sorted by Length (m), ascending. Survey order and the link rail are off.',
    );
    fireEvent.click(screen.getByTestId('data-sort-reset'));
    expect(store().sort).toBeNull();
    expect(screen.queryByTestId('data-sort-bar')).toBeNull();
  });
});

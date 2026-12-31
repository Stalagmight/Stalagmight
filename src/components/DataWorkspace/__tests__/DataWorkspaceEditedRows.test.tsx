/**
 * Edited rows stay until you reapply, in the mounted workspace: the note in the
 * gutter, the chip and the sort bar, where the active cell goes, and what
 * survives leaving Data. The scroll offsets themselves are covered in a real
 * browser (e2e-playwright/data-workspace-edited-rows.spec.ts); here the
 * requests are.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const scrollToIndex = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex,
  }),
}));
const invokeIpcMock = vi.hoisted(() => vi.fn(() => Promise.resolve(undefined)));
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

import '../../../i18n';
import { DataWorkspace } from '../DataWorkspace';
import { BackToDataChip } from '../BackToDataChip';
import { useDataWorkspaceStore } from '../store';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig, type Config } from '../../../types/config';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import type { Line, Shot } from '../../../types/project';
import type { FilterCondition } from '../types';
import { LINES, makeProject, STATIONS, WARNINGS } from './dataFixtures';

const store = () => useDataWorkspaceStore.getState();

/** The survey with some shots changed, as the backend answers an edit or an undo. */
function survey(changes: Record<number, Partial<Shot>> = {}) {
  const lines = LINES.map((l) => ({ ...l, shots: l.shots.map((s) => ({ ...s, ...changes[s.id] })) })) as Line[];
  return { project: makeProject(lines), surveyData: surveyDataFromLegacy(lines, STATIONS) };
}
const edit = (changes: Record<number, Partial<Shot>>) =>
  act(() => useProjectStore.setState(survey(changes) as never));

const rowIds = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid^="data-row-"]')]
    .map((el) => el.dataset.testid!)
    .filter((id) => /^data-row-(st|sh|sec)-[\d-]+$/.test(id))
    .map((id) => id.slice('data-row-'.length));
const grid = () => document.querySelector<HTMLElement>('[role="grid"]')!;
const activeCell = () => [store().activeRowKey, store().activeColKey];
const click = (testId: string) => {
  fireEvent.mouseDown(screen.getByTestId(testId));
  fireEvent.mouseUp(window);
};
/** keepKeyboardInData waits a frame. */
const frame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));
const longerThan = (value: string): FilterCondition => ({ id: 'c', colKey: 'length', op: 'gt', value });

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  // Room for 17 rows under the header.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  scrollToIndex.mockClear();
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    ...survey(),
    surveyDataAdjusted: null,
    warnings: WARNINGS,
    frozenShots: [],
  } as never);
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data' });
  useDataWorkspaceStore.setState(useDataWorkspaceStore.getInitialState(), true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a filtered list', () => {
  beforeEach(() => {
    store().addCondition(longerThan('10'));
    render(<DataWorkspace />);
  });

  it('keeps the corrected shot with its stations, says what it was, and offers Reapply filter', async () => {
    expect(rowIds()).toEqual(['sec-1', 'st-1-2', 'sh-1-3', 'st-1-3']);
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();
    click('data-cell-sh-1-3-length');
    edit({ 103: { length: 1.1 } });

    expect(rowIds()).toEqual(['sec-1', 'st-1-2', 'sh-1-3', 'st-1-3']);
    const note = screen.getByTestId('data-row-edited-sh-1-3');
    expect(note).toHaveTextContent('was 11.0');
    expect(note).toHaveAttribute('title', 'Length (m) was 11.0. The edited row no longer matches the filter. It stays until you reapply the filter.');
    expect(screen.getByTestId('data-row-edited-st-1-2')).toHaveTextContent(/^$/);
    expect(screen.getByTestId('data-row-edited-st-1-2')).toHaveAttribute('title', 'Shown with the edited row next to it, until you reapply the filter.');
    expect(screen.getByTestId('data-chip-edited')).toHaveTextContent('1 edited shot no longer matches');
    expect(screen.getByTestId('data-edited-status')).toHaveTextContent('1 edited shot no longer matches');
    expect(screen.getByTestId('data-status-filtered')).toHaveTextContent('Showing 3 of 21');
    expect(activeCell()).toEqual(['sh:1:103', 'length']);

    // The last match is gone now, on request; the keyboard goes to the way out.
    fireEvent.click(screen.getByTestId('data-chip-edited-reapply'));
    await frame();
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows match the current filters.');
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();
    expect(screen.getByTestId('data-empty-clear-filters')).toHaveFocus();
    // No row is listed, so the row shortcuts have nothing to act on.
    fireEvent.keyDown(screen.getByTestId('data-workspace'), { key: 's', code: 'KeyS', altKey: true });
    expect(useUIStore.getState().appMode).toBe('data');

    // Out of the filter, the corrected shot is the active cell among its neighbours.
    fireEvent.click(screen.getByTestId('data-empty-clear-filters'));
    await frame();
    expect(rowIds()).toHaveLength(24);
    expect(activeCell()).toEqual(['sh:1:103', 'length']);
    expect(document.querySelector('[data-active-cell="true"]')).toHaveAttribute('data-testid', 'data-grid-cell-6-length');
    expect(scrollToIndex).toHaveBeenLastCalledWith(6, { align: 'center' });
    expect(grid()).toHaveFocus();
  });

  it('undo takes the note away and leaves the row and the cursor', () => {
    click('data-cell-sh-1-3-length');
    edit({ 103: { length: 1.1 } });
    edit({});
    expect(screen.queryByTestId('data-row-edited-sh-1-3')).toBeNull();
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();
    expect(activeCell()).toEqual(['sh:1:103', 'length']);
  });

  it('Reapply goes on to the next match, in the same column', async () => {
    act(() => store().setFilters({ conditions: store().filters.conditions.map((c) => ({ ...c, value: '8' })) }));
    expect(rowIds()).toEqual(['sec-1', 'st-1-0', 'sh-1-1', 'st-1-1', 'st-1-2', 'sh-1-3', 'st-1-3', 'sec-3', 'st-3-2', 'sh-3-3', 'st-3-3']);
    click('data-cell-sh-1-3-length');
    edit({ 103: { length: 1.1 } });
    // Enter moved on to the station below; Length means nothing there.
    fireEvent.keyDown(grid(), { key: 'ArrowDown' });
    fireEvent.click(screen.getByTestId('data-chip-edited-reapply'));
    await frame();
    expect(rowIds()).toEqual(['sec-1', 'st-1-0', 'sh-1-1', 'st-1-1', 'sec-3', 'st-3-2', 'sh-3-3', 'st-3-3']);
    expect(activeCell()).toEqual(['sh:3:303', 'length']);
  });

  it('counts shots and stations as what they are', () => {
    act(() => {
      store().clearFilters();
      store().setQuickFilter('comments', true);
    });
    expect(rowIds()).toEqual(['sec-1', 'sh-1-1', 'st-1-2', 'sec-2', 'st-2-0']);
    edit({ 101: { comment: null } });
    expect(screen.getByTestId('data-chip-edited')).toHaveTextContent('1 edited shot no longer matches');
    expect(screen.getByTestId('data-row-edited-sh-1-1')).toHaveTextContent('was Entrance squeeze');
    const stations = STATIONS.map((s) => ({ ...s, comment: null }));
    act(() => useProjectStore.setState({ surveyData: surveyDataFromLegacy(LINES, stations as never) } as never));
    expect(screen.getByTestId('data-chip-edited')).toHaveTextContent('2 edited stations no longer match');
  });
});

describe('a sorted list', () => {
  const sortedBy = (dir: 'asc' | 'desc') => act(() => store().setSort({ colKey: 'length', dir }));

  it('opens on its first row in the sorted column, wherever the cell was', () => {
    render(<DataWorkspace />);
    click('data-cell-st-3-1-comment');
    sortedBy('desc');
    expect(activeCell()).toEqual(['sh:1:103', 'length']);
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: 'start' });
    // A shot the column applies to moves as well: the largest values were asked for.
    click('data-cell-sh-3-2-azimuth');
    sortedBy('asc');
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
    // Back in survey order the row is kept, with its neighbours around it.
    fireEvent.click(screen.getByTestId('data-sort-reset'));
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
    expect(scrollToIndex).toHaveBeenLastCalledWith(20, { align: 'center' });
  });

  it('keeps an edited shot in its place until Reapply sort', async () => {
    render(<DataWorkspace />);
    sortedBy('desc');
    const order = rowIds();
    expect(order[0]).toBe('sh-1-3');
    expect(screen.queryByTestId('data-sort-reapply')).toBeNull();
    edit({ 103: { length: 1.1 } });
    expect(rowIds()).toEqual(order);
    expect(screen.getByTestId('data-row-edited-sh-1-3')).toHaveTextContent('was 11.0');
    expect(screen.getByTestId('data-sort-bar-edited')).toHaveTextContent('1 edited shot kept its place.');
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();

    fireEvent.click(screen.getByTestId('data-sort-reapply'));
    await frame();
    expect(rowIds().indexOf('sh-1-3')).toBe(8);
    expect(screen.queryByTestId('data-sort-bar-edited')).toBeNull();
    // The row that moved does not take the cursor along: the next one has it.
    expect(activeCell()).toEqual(['sh:3:303', 'length']);
    expect(grid()).toHaveFocus();
  });

  it('picking the same sort again sorts again', () => {
    render(<DataWorkspace />);
    sortedBy('desc');
    edit({ 103: { length: 1.1 } });
    sortedBy('desc');
    expect(rowIds().indexOf('sh-1-3')).toBe(8);
  });
});

describe('narrowing the list', () => {
  it('starts at the top, in the same column, when the active row is not in it', () => {
    render(<DataWorkspace />);
    click('data-cell-sh-1-2-azimuth');
    act(() => store().setFilters({ scope: { groupIds: [], lineIds: [3], heldLineIds: [] } }));
    expect(activeCell()).toEqual(['sh:3:301', 'azimuth']);
    // The header and the first station above it are on screen too.
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: 'start' });
  });

  it('keeps the active cell in view when the row is in it, also at the same index', () => {
    render(<DataWorkspace />);
    click('data-cell-sh-1-2-azimuth');
    scrollToIndex.mockClear();
    act(() => store().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } }));
    expect(activeCell()).toEqual(['sh:1:102', 'azimuth']);
    expect(scrollToIndex).toHaveBeenLastCalledWith(4, { align: 'center' });
  });

  it('"Filter to this line" keeps the right-clicked row', () => {
    render(<DataWorkspace />);
    click('data-cell-sh-1-1-length');
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-3-2-azimuth'));
    fireEvent.click(screen.getByTestId('data-ctx-filter-line'));
    expect(activeCell()).toEqual(['sh:3:302', 'azimuth']);
  });

  it('a deleted or collapsed row hands over to what is next to it, not to the top', () => {
    render(<DataWorkspace />);
    click('data-cell-sh-3-1-length');
    act(() => store().toggleLineCollapsed(3));
    expect(store().activeRowKey).toBe('sec:3');
    act(() => store().toggleLineCollapsed(3));
    click('data-cell-sh-3-2-length');
    const lines = LINES.map((l) => (l.id === 3 ? { ...l, shots: l.shots.filter((s) => s.id !== 302) } : l)) as Line[];
    act(() => useProjectStore.setState({ project: makeProject(lines), surveyData: surveyDataFromLegacy(lines, STATIONS.slice(0, -1)) } as never));
    expect(activeCell()).toEqual(['sh:3:303', 'length']);
  });

  it('Clear all keeps the row, as removing the chip does', async () => {
    render(<DataWorkspace />);
    act(() => store().setFilters({ scope: { groupIds: [], lineIds: [3], heldLineIds: [] } }));
    click('data-cell-sh-3-2-length');
    fireEvent.click(screen.getByTestId('data-chips-clear-all'));
    await frame();
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
    expect(grid()).toHaveFocus();
  });
});

describe('leaving Data and coming back', () => {
  const leave = (view: ReturnType<typeof render>) => {
    view.unmount();
    useUIStore.setState({ appMode: 'survey' });
  };

  it('returns to the same row and column', () => {
    const first = render(<DataWorkspace />);
    click('data-cell-sh-3-2-azimuth');
    leave(first);
    render(<DataWorkspace />);
    expect(activeCell()).toEqual(['sh:3:302', 'azimuth']);
    expect(document.querySelector('[data-active-cell="true"]')).toHaveAttribute('data-testid', 'data-grid-cell-20-azimuth');
  });

  it('Open in Survey from a right-clicked cell comes back to that cell', () => {
    const first = render(<DataWorkspace />);
    click('data-cell-sh-1-1-length');
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-3-2-comment'));
    fireEvent.click(screen.getByTestId('data-ctx-open-in-survey'));
    expect(useUIStore.getState().appMode).toBe('survey');
    first.unmount();
    render(<BackToDataChip />);
    fireEvent.click(screen.getByTestId('back-to-data'));
    render(<DataWorkspace />);
    expect(activeCell()).toEqual(['sh:3:302', 'comment']);
  });

  it('a column hidden meanwhile gives way to the first one the row has a value for', () => {
    const first = render(<DataWorkspace />);
    click('data-cell-sh-3-2-azimuth');
    leave(first);
    store().setHiddenColumns([...store().hiddenColumns, 'azimuth']);
    render(<DataWorkspace />);
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
  });

  it('an open find does not pull the cell to its match', () => {
    act(() => store().setSearch({ open: true, query: 'squeeze' }));
    const first = render(<DataWorkspace />);
    expect(activeCell()).toEqual(['sh:1:101', 'comment']);
    click('data-cell-sh-3-2-length');
    leave(first);
    render(<DataWorkspace />);
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
    expect(store().currentMatch).toBe(0);
  });

  it('an open find stays on its match when an edit made elsewhere takes one before it', () => {
    act(() => store().setSearch({ open: true, query: 'squeeze|junction', regex: true }));
    const first = render(<DataWorkspace />);
    fireEvent.click(screen.getByTestId('data-find-next'));
    // The second of three: Main's station 2, which Branch B shows too.
    expect([store().currentMatch, store().activeRowKey]).toEqual([1, 'st:1:2']);
    click('data-cell-sh-3-2-length');
    leave(first);
    edit({ 101: { comment: null } });
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-find-count')).toHaveTextContent('1 of 2');
    expect(store().currentMatch).toBe(0);
    expect(activeCell()).toEqual(['sh:3:302', 'length']);
  });

  it('keeps the list it left while a listed shot is corrected in Survey', () => {
    store().addCondition(longerThan('10'));
    const first = render(<DataWorkspace />);
    leave(first);
    edit({ 103: { length: 1.1 } });
    render(<DataWorkspace />);
    expect(rowIds()).toEqual(['sec-1', 'st-1-2', 'sh-1-3', 'st-1-3']);
    expect(screen.getByTestId('data-row-edited-sh-1-3')).toHaveTextContent('was 11.0');
  });

  it('keeps an edited row after a visit to Plan too, which leaves the adjusted geometry behind', () => {
    // Without closures the adjusted data is the measured data; an edit drops it.
    act(() => useProjectStore.setState((s) => ({ surveyDataAdjusted: s.surveyData })));
    store().addCondition(longerThan('10'));
    render(<DataWorkspace />);
    act(() => useProjectStore.setState({ ...survey({ 103: { length: 1.1 } }), surveyDataAdjusted: null } as never));
    expect(rowIds()).toEqual(['sec-1', 'st-1-2', 'sh-1-3', 'st-1-3']);
  });

  it('switching to the Closures Computed View is not an edit', () => {
    store().addCondition({ id: 'x', colKey: 'x', op: 'gt', value: '40' });
    render(<DataWorkspace />);
    expect(rowIds()).toEqual(['sec-3', 'sh-3-3', 'st-3-3']);
    const adjusted = surveyDataFromLegacy(LINES, STATIONS.map((s) => ({ ...s, coordinates: { ...s.coordinates, x: s.coordinates.x - 10 } })));
    act(() => {
      useProjectStore.setState({ surveyDataAdjusted: adjusted } as never);
      useUIStore.setState({ geometryMode: 'closureAdjusted' });
    });
    expect(screen.getByTestId('data-empty')).toBeInTheDocument();
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();
  });

  it('undo in the Closures Computed View keeps the row it takes out', () => {
    store().addCondition(longerThan('10'));
    const adjusted = surveyDataFromLegacy(LINES, STATIONS.map((s) => ({ ...s, coordinates: { ...s.coordinates, x: s.coordinates.x - 1 } })));
    useProjectStore.setState({ surveyDataAdjusted: adjusted } as never);
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    render(<DataWorkspace />);
    // Undo answers with the measured survey; the adjusted one is computed again after.
    act(() => useProjectStore.setState({ ...survey({ 103: { length: 1.1 } }), surveyDataAdjusted: null } as never));
    expect(rowIds()).toEqual(['sec-1', 'st-1-2', 'sh-1-3', 'st-1-3']);
    expect(screen.getByTestId('data-row-edited-sh-1-3')).toHaveTextContent('was 11.0');
  });

  it('another project starts with nothing kept', () => {
    store().addCondition(longerThan('10'));
    render(<DataWorkspace />);
    edit({ 103: { length: 1.1 } });
    expect(store().applied).not.toBeNull();
    act(() => useProjectStore.setState({ project: { ...makeProject(), created_at: '2026-02-02T00:00:00Z' } } as never));
    expect(store().filters.conditions).toEqual([]);
    expect(store().applied).toBeNull();
    expect(screen.queryByTestId('data-chip-edited')).toBeNull();
  });
});

/**
 * Picking lines in the Sections panel (plain, Shift, Ctrl; pointer and
 * keyboard), and how the panel follows the Data table (#923): the line the
 * table is on is marked and scrolled to, and never touches the selection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const scrollToIndex = vi.fn();
/** Where the virtualizer has measured the rows; empty = nowhere above the window. */
const measured: { start: number }[] = [];
vi.mock('@tanstack/react-virtual', () => {
  // One stable instance, as the real hook returns.
  const measureElement = vi.fn();
  let rows = 0;
  const virtualizer = {
    getVirtualItems: () => Array.from({ length: rows }, (_, index) => ({ index, key: index, start: index * 40, size: 40 })),
    getTotalSize: () => rows * 40,
    scrollToIndex: (...args: unknown[]) => scrollToIndex(...args),
    measureElement,
    get measurementsCache() {
      return measured;
    },
  };
  return {
    useVirtualizer: ({ count }: { count: number }) => {
      rows = count;
      return virtualizer;
    },
  };
});
vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn().mockResolvedValue(undefined), getErrorMessage: String }));

import '../../../i18n';
import SectionsPanel from '../SectionsPanel';
import { useDataWorkspaceStore } from '../../DataWorkspace/store';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import type { Line } from '../../../types/ipc/Line';

/** Rows: 0 "North" (1, 2, 3), 4 "South" (4, 5), 7 Unassigned (6). */
const LINES = [1, 2, 3, 4, 5, 6].map((id) => ({
  id,
  name: `Traverse 0${id}`,
  color: '#3b82f6',
  shots: [],
  ...(id <= 3 ? { cave_section_id: 7 } : id <= 5 ? { cave_section_id: 8 } : {}),
})) as unknown as Line[];
const move = (id: number, section: number) => LINES.map((l) => (l.id === id ? { ...l, cave_section_id: section } : l)) as Line[];

let rerender: (lines: Line[]) => void;
function setup(appMode: 'survey' | 'data' = 'survey', collapsed: number[] = []) {
  useProjectStore.setState({
    project: {
      created_at: 'p1',
      lines: LINES,
      cave_sections: [
        { id: 7, name: 'North', color: '#ff0000' },
        { id: 8, name: 'South', color: '#00ff00' },
      ],
    } as never,
    surveyData: null,
  });
  useUIStore.setState({
    appMode,
    geometryMode: 'measured',
    selection: null,
    multiSelection: [],
    hiddenSections: [],
    collapsedSections: { p1: collapsed },
    pendingSectionRename: null,
    pendingNewSection: null,
    activeDialog: null,
    hoveredLineId: null,
    hoveredShot: null,
    hoveredStation: null,
  });
  useSpeleoStore.setState({ projectLinkKind: 'local' } as never);
  useDataWorkspaceStore.setState({ activeRowKey: null });
  const view = render(<SectionsPanel lines={LINES} />);
  rerender = (lines) => view.rerender(<SectionsPanel lines={lines} />);
  scrollToIndex.mockClear();
}

const row = (id: number) => screen.getByTestId(`line-row-${id}`);
const north = () => screen.getByTestId('section-header-7');
const south = () => screen.getByTestId('section-header-8');
const picked = () => useUIStore.getState().multiSelection.map((s) => s.lineId);
const primary = () => useUIStore.getState().selection?.lineId;
const press = (el: HTMLElement, init: object = {}) => {
  fireEvent.mouseDown(el, { button: 0, ...init });
  fireEvent.click(el, { button: 0, ...init });
};
const key = (el: HTMLElement, name: string, init: object = {}) => {
  act(() => el.focus());
  fireEvent.keyDown(el, { key: name, ...init });
};
const tableOn = (rowKey: string | null) => act(() => useDataWorkspaceStore.getState().setActiveRowKey(rowKey));
/** The row last scrolled to. */
const revealed = () => scrollToIndex.mock.calls[scrollToIndex.mock.calls.length - 1]?.[0] as number | undefined;

describe('picking lines', () => {
  beforeEach(() => setup());

  it('Shift-click selects the range from the last plain click, in place of the last range', () => {
    press(row(1));
    press(row(3), { shiftKey: true });
    expect(picked()).toEqual([1, 2, 3]);
    expect(primary()).toBe(3);
    press(row(2), { shiftKey: true });
    expect(picked()).toEqual([1, 2]);
    // Upwards, across a header.
    press(row(5));
    press(row(3), { shiftKey: true });
    expect(picked()).toEqual([5, 4, 3]);
  });

  it('Ctrl-click adds a line or takes it out, and the next range starts there', () => {
    press(row(1));
    press(row(4), { ctrlKey: true });
    expect(picked()).toEqual([1, 4]);
    press(row(6), { shiftKey: true });
    expect(picked()).toEqual([4, 5, 6]);
    press(row(5), { metaKey: true });
    expect(picked()).toEqual([4, 6]);
  });

  it('Ctrl+Shift-click adds the range to the selection', () => {
    press(row(1));
    press(row(4), { ctrlKey: true });
    press(row(6), { ctrlKey: true, shiftKey: true });
    expect(picked()).toEqual([1, 4, 5, 6]);
  });

  it('a range starts from a selection made elsewhere since (the map)', () => {
    press(row(1));
    act(() => useUIStore.getState().setSelection({ type: 'shot', lineId: 4, shotId: 1 }));
    press(row(6), { shiftKey: true });
    expect(picked()).toEqual([4, 5, 6]);
  });

  it('counts the selection in the header, names it on hover, and on a collapsed Section', () => {
    press(row(3));
    expect(screen.queryByTestId('sections-selected-count')).toBeNull();
    fireEvent.click(screen.getByTestId('section-collapse-8'));
    press(row(6), { shiftKey: true });
    // The lines of the collapsed Section are in the range, and its header says so.
    expect(picked()).toEqual([3, 4, 5, 6]);
    expect(screen.getByTestId('sections-selected-count')).toHaveTextContent('4 selected');
    expect(screen.getByTestId('sections-selected-count')).toHaveAttribute('title', 'Traverse 03\nTraverse 04\nTraverse 05\nTraverse 06');
    expect(screen.getByTestId('section-header-8-selected')).toHaveTextContent('2 selected');
    expect(screen.queryByTestId('section-header-7-selected')).toBeNull();
    // Making a range opens nothing and scrolls nowhere.
    expect(south()).toHaveAttribute('aria-expanded', 'false');
  });

  it('Shift+arrows walk the range along, over an open header and back', () => {
    press(row(2));
    key(row(2), 'ArrowDown', { shiftKey: true });
    expect(picked()).toEqual([2, 3]);
    expect(row(3)).toHaveFocus();
    key(row(3), 'ArrowDown', { shiftKey: true });
    expect(south()).toHaveFocus();
    expect(picked()).toEqual([2, 3]);
    key(south(), 'ArrowDown', { shiftKey: true });
    expect(picked()).toEqual([2, 3, 4]);
    key(row(4), 'ArrowUp', { shiftKey: true });
    key(south(), 'ArrowUp', { shiftKey: true });
    key(row(3), 'ArrowUp', { shiftKey: true });
    expect(picked()).toEqual([2]);
    key(row(2), 'Home', { shiftKey: true });
    expect(picked()).toEqual([2, 1]);
    key(north(), 'End', { shiftKey: true });
    expect(picked()).toEqual([2, 3, 4, 5, 6]);
  });

  it('Shift+arrows start at the focused row when nothing was picked there', () => {
    key(row(4), 'ArrowDown', { shiftKey: true });
    expect(picked()).toEqual([4, 5]);
  });

  it('Space selects, Ctrl+Space toggles, Shift+Space takes the range; plain arrows only move', () => {
    key(row(1), ' ');
    key(row(1), 'ArrowDown');
    expect(picked()).toEqual([1]);
    key(row(3), ' ', { ctrlKey: true });
    expect(picked()).toEqual([1, 3]);
    key(row(5), ' ', { shiftKey: true });
    expect(picked()).toEqual([3, 4, 5]);
    // On a header: its lines; plain Space still opens and closes it.
    key(north(), ' ', { ctrlKey: true });
    expect(picked()).toEqual([3, 4, 5, 1, 2]);
    key(north(), ' ');
    expect(north()).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('names', () => {
  it('the name has its own line over the counts, and the tooltip starts with it', () => {
    setup();
    const name = screen.getByTestId('section-name-7');
    expect(name).toHaveTextContent('North');
    expect(name).not.toContainElement(screen.getByTestId('section-stats-7'));
    expect(screen.getByTestId('section-stats-7').parentElement).not.toContainElement(name);
    expect(north().getAttribute('title')).toMatch(/^North\n/);
    expect(row(2).getAttribute('title')).toMatch(/^Traverse 02\n/);
  });

  it('a long name keeps both ends; the focused header shows it whole', () => {
    setup();
    act(() => useProjectStore.setState((s) => ({
      project: { ...s.project!, cave_sections: [{ id: 7, name: 'Upstream gallery passage north', color: '#ff0000' }] } as never,
    })));
    const name = () => screen.getByTestId('section-name-7');
    expect(name()).toHaveTextContent(/^Upstream gallery passage north$/);
    expect(name().lastElementChild).toHaveTextContent('orth');
    fireEvent.click(north());
    expect(name().children).toHaveLength(0);
  });
});

describe('following the Data table', () => {
  it('marks the line the table is on and scrolls to it, leaving a multi-selection alone', () => {
    setup('data');
    press(row(1));
    press(row(3), { shiftKey: true });
    const before = useUIStore.getState().multiSelection;
    tableOn('st:6:20');
    expect(row(6)).toHaveAttribute('aria-current', 'true');
    expect(screen.getByTestId('line-in-table-6')).toHaveTextContent('in table');
    expect(row(6)).toHaveAttribute('aria-selected', 'false');
    expect(revealed()).toBe(8);
    expect(useUIStore.getState().multiSelection).toBe(before);
    tableOn('sh:4:401');
    expect(screen.queryByTestId('line-in-table-6')).toBeNull();
    expect(row(4)).toHaveAttribute('aria-current', 'true');
    expect(revealed()).toBe(5);
  });

  it('a jump to a line of a collapsed Section opens it; closing it again stands, the header then marks it', () => {
    setup('data', [8]);
    tableOn('st:1:0');
    tableOn('st:5:0');
    expect(south()).toHaveAttribute('aria-expanded', 'true');
    expect(revealed()).toBe(6);
    fireEvent.click(screen.getByTestId('section-collapse-8'));
    expect(screen.getByTestId('section-header-8-in-table')).toHaveTextContent('in table');
    scrollToIndex.mockClear();
    // The next row of the same line: the header stands for it.
    tableOn('st:5:1');
    expect(south()).toHaveAttribute('aria-expanded', 'false');
    expect(revealed()).toBe(4);
  });

  it('entering Data scrolls to the line without opening Sections; leaving it takes the mark away', () => {
    setup('survey', [8]);
    tableOn('st:5:0');
    expect(screen.queryByTestId('section-header-8-in-table')).toBeNull();
    expect(scrollToIndex).not.toHaveBeenCalled();
    act(() => useUIStore.setState({ appMode: 'data' }));
    expect(south()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('section-header-8-in-table')).toBeInTheDocument();
    expect(revealed()).toBe(4);
    act(() => useUIStore.setState({ appMode: 'survey' }));
    expect(screen.queryByTestId('section-header-8-in-table')).toBeNull();
  });

  it('stays put on an edit, a collapse elsewhere and a pick made here', () => {
    setup('data');
    press(row(1));
    tableOn('st:6:0');
    scrollToIndex.mockClear();
    rerender([...LINES]);
    fireEvent.click(screen.getByTestId('section-collapse-8'));
    // The table follows a Ctrl-click to that line: no need to scroll to it.
    press(row(3), { ctrlKey: true });
    tableOn('sec:3');
    expect(scrollToIndex).not.toHaveBeenCalled();
    expect(row(3)).toHaveAttribute('aria-current', 'true');
    // Only that once: coming back to the picked line later scrolls to it.
    tableOn('st:1:0');
    tableOn('st:3:2');
    expect(revealed()).toBe(3);
  });

  it('follows the line when it is moved to another Section', () => {
    setup('data');
    tableOn('st:1:0');
    scrollToIndex.mockClear();
    rerender(move(1, 8));
    // North (2, 3) is rows 0-2, South 3, then line 1.
    expect(revealed()).toBe(4);
  });

  it('going up to the first line of a Section stops at its header', () => {
    setup('data');
    tableOn('st:6:0');
    measured.push(...Array.from({ length: 9 }, (_, i) => ({ start: i * 40 })));
    screen.getByTestId('sections-list').scrollTop = 300;
    try {
      tableOn('st:4:0');
      expect(revealed()).toBe(4);
      tableOn('st:3:0');
      expect(revealed()).toBe(3);
    } finally {
      measured.length = 0;
    }
  });

  it('stays put when the project gets its first Section', () => {
    setup('data');
    const flat = LINES.map(({ id, name, color, shots }) => ({ id, name, color, shots })) as unknown as Line[];
    const withSections = (cave_sections: object[]) =>
      act(() => useProjectStore.setState((s) => ({ project: { ...s.project!, lines: flat, cave_sections } as never })));
    withSections([]);
    rerender(flat);
    tableOn('st:6:0');
    scrollToIndex.mockClear();
    withSections([{ id: 7, name: 'North', color: '#ff0000' }]);
    expect(north()).toBeInTheDocument();
    expect(scrollToIndex).not.toHaveBeenCalled();
  });

  it('waits while the list is hidden, also when it was mounted hidden', () => {
    const resize: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize.push(callback); }
      observe() {}
      disconnect() {}
    });
    let height = 0;
    const clientHeight = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => height);
    const resized = (to: number) => act(() => { height = to; resize.forEach((cb) => cb()); });
    try {
      setup('data');
      tableOn('st:6:0');
      // Hidden from the start: that reveal went nowhere, and is made up for.
      resized(0);
      scrollToIndex.mockClear();
      resized(500);
      expect(revealed()).toBe(8);
      scrollToIndex.mockClear();
      resized(0);
      tableOn('st:4:0');
      expect(scrollToIndex).not.toHaveBeenCalled();
      resized(500);
      expect(revealed()).toBe(5);
      // Hidden again, nothing new: shown again, the list is as it was.
      scrollToIndex.mockClear();
      resized(0);
      resized(500);
      expect(scrollToIndex).not.toHaveBeenCalled();
    } finally {
      clientHeight.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('a hover from the table scrolling under a resting pointer does not pull the list away', () => {
    vi.useFakeTimers();
    try {
      setup('data');
      const hover = (lineId: number) => {
        act(() => useUIStore.setState({ hoveredStation: { line_id: lineId, station_index: 0 } }));
        act(() => vi.advanceTimersByTime(200));
      };
      fireEvent.mouseMove(window, { clientX: 400, clientY: 300 });
      tableOn('st:6:0');
      scrollToIndex.mockClear();
      hover(1);
      expect(scrollToIndex).not.toHaveBeenCalled();
      // The pointer moves: a hover again, shown while it lasts.
      fireEvent.mouseMove(window, { clientX: 401, clientY: 300 });
      hover(2);
      expect(revealed()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

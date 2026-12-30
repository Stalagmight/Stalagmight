/**
 * What the Data workspace hands the SpreadsheetGrid through its layout props:
 * line headers starting in the gutter, the header corner naming the
 * line whose header scrolled away, the station link chips spanning the
 * shot-only columns, and the column-order constraint.
 *
 * The props are captured (the real grid still renders), and their content is
 * rendered on its own here, so these tests hold whether or not the grid draws
 * it yet.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SpreadsheetGridProps } from '../../common/SpreadsheetGrid';
import type { DataColumnKey, DataRow } from '../types';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(() => Promise.resolve(undefined)) }));
vi.mock('../../../hooks/useEditingBlocked', () => ({
  useEditingBlocked: () => false,
  isEditingBlockedNow: () => false,
  useEditingBlockedNotice: () => null,
  notifyIfEditingBlocked: () => false,
}));

const captured = vi.hoisted(() => ({ props: null as unknown }));
vi.mock('../../common/SpreadsheetGrid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/SpreadsheetGrid')>();
  const Real = actual.SpreadsheetGrid;
  return {
    ...actual,
    SpreadsheetGrid: (props: SpreadsheetGridProps<DataRow>) => {
      captured.props = props;
      return <Real {...props} />;
    },
  };
});

import '../../../i18n';
import * as viewModel from '../model/view';
import * as summary from '../selectionSummary';
import { DataWorkspace } from '../DataWorkspace';
import { useDataWorkspaceStore } from '../store';
import { resetDataWorkspaceViewPersistenceForTests } from '../useDataWorkspaceViewPersistence';
import { GUTTER_RAIL_LANE } from '../DataRowLabel';
import { DATA_COLUMNS } from '../columnsMeta';
import { constrainDataColumnOrder } from '../model/columnGroups';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig, type Config } from '../../../types/config';
import { makeData, makeProject, WARNINGS } from './dataFixtures';

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  resetDataWorkspaceViewPersistenceForTests();
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    project: makeProject(),
    surveyData: makeData(),
    surveyDataAdjusted: null,
    warnings: WARNINGS,
    frozenShots: [{ line_id: 3, shot_index: 0 }],
  } as never);
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data' });
  useDataWorkspaceStore.setState({ ...useDataWorkspaceStore.getInitialState(), showLineHeaders: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const grid = () => captured.props as SpreadsheetGridProps<DataRow>;
const rowIndex = (key: string) => grid().rows.findIndex((r) => r.key === key);
/** Render a piece of the grid's content (a corner, a span) on its own. */
const renderPart = (node: ReactNode) => {
  const { container } = render(<div>{node}</div>);
  return { getByTestId: (id: string) => within(container).getByTestId(id) as HTMLElement };
};

it('reuses the search results while typing a replacement and rebuilds on a new query', () => {
  const { setSearch } = useDataWorkspaceStore.getState();
  setSearch({ open: true, replaceOpen: true, query: 'Main' });
  const build = vi.spyOn(viewModel, 'buildDataView');
  try {
    render(<DataWorkspace />);
    expect(build).toHaveBeenCalled();
    build.mockClear();
    const rows = grid().rows;
    for (const value of ['s', 'su', 'sum']) fireEvent.change(screen.getByTestId('data-replace-input'), { target: { value } });
    expect(useDataWorkspaceStore.getState().search.replacement).toBe('sum');
    act(() => setSearch({ replaceOpen: false }));
    expect(grid().rows).toBe(rows);
    expect(build).not.toHaveBeenCalled();
    act(() => setSearch({ query: 'Branch' }));
    expect(build).toHaveBeenCalled();
  } finally {
    build.mockRestore();
  }
});

describe('selection summary', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
    vi.spyOn(summary, 'summarizeSelection');
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const frame = () => act(() => { vi.advanceTimersToNextFrame(); });
  const select = (r0: number, r1: number, colKey = 'length') => {
    act(() => grid().onSelectionChange!({
      rows: r1 - r0 + 1, cols: 1, activeRow: r1, activeColKey: colKey,
      rect: { r0, r1, c0: 0, c1: 0, colKeys: [colKey] },
    }));
  };

  it('summarizes only the final range in a frame without rerendering the grid host', () => {
    render(<DataWorkspace />);
    const props = grid();
    const r0 = rowIndex('sh:1:101');
    const r1 = rowIndex('sh:1:102');
    select(r0, rowIndex('sh:1:104'));
    select(r0, r1);
    expect(summary.summarizeSelection).not.toHaveBeenCalled();
    frame();
    expect(summary.summarizeSelection).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent('3 cells · Σ Length 14.8 m');
    expect(grid()).toBe(props);
    select(r0, r1, 'azimuth');
    frame();
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent('Σ Azimuth');
  });

  it('moves the active cell through a selected column without scanning it again', () => {
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-header-length'));
    fireEvent.mouseUp(window);
    frame();
    expect(summary.summarizeSelection).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent('24 cells · Σ Length');
    const scroller = screen.getByRole('grid');
    const active = new Set<string | null>();
    for (let i = 0; i < 8; i++) {
      fireEvent.keyDown(scroller, { key: 'Enter' });
      active.add(useDataWorkspaceStore.getState().activeRowKey);
    }
    expect(active.size).toBe(8);
    frame();
    expect(summary.summarizeSelection).toHaveBeenCalledTimes(1);
  });

  it('refreshes an unchanged range when the survey values change', () => {
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-header-length'));
    fireEvent.mouseUp(window);
    frame();
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent('Σ Length 60.5 m');
    const surveyData = makeData();
    surveyData.shotLength[0] = 10.25;
    act(() => useProjectStore.setState({ surveyData }));
    frame();
    expect(summary.summarizeSelection).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent('Σ Length 62.5 m');
  });

  it('cancels a pending scan when the range collapses or the grid unmounts', () => {
    const { unmount } = render(<DataWorkspace />);
    const request = vi.spyOn(globalThis, 'requestAnimationFrame');
    const cancel = vi.spyOn(globalThis, 'cancelAnimationFrame');
    select(0, 5);
    expect(request).toHaveBeenCalledTimes(1);
    select(0, 0);
    expect(cancel).toHaveBeenCalledWith(request.mock.results[0]!.value);
    select(0, 5);
    expect(request).toHaveBeenCalledTimes(2);
    unmount();
    expect(cancel).toHaveBeenCalledWith(request.mock.results[1]!.value);
    frame();
    expect(summary.summarizeSelection).not.toHaveBeenCalled();
  });
});

describe('line header rows start in the gutter', () => {
  it('asks the grid to start the header content right after the rail', () => {
    render(<DataWorkspace />);
    expect(grid().groupContentStart).toBe('gutter');
    expect(grid().groupContentInset).toBe(GUTTER_RAIL_LANE);
  });

  it("the header row's gutter holds only the rail; the header names the line", () => {
    render(<DataWorkspace />);
    const i = rowIndex('sec:2');
    const gutter = screen.getByTestId(`data-grid-gutter-${i}`);
    expect(gutter.querySelector('.dw-rail-elbow')).not.toBeNull();
    // The gutter's own label is the rail only: the only text in the gutter is
    // the header content the grid places there (groupContentStart='gutter').
    const content = screen.getByTestId(`data-grid-group-content-${i}`);
    expect(gutter.contains(content)).toBe(true);
    expect((gutter.textContent ?? '').replace(content.textContent ?? '', '')).toBe('');
    const band = renderPart(grid().groupRowContent!(grid().rows[i]!, i)).getByTestId('data-line-header-2');
    // Chevron, dot, name, counts and the "continues from" pill.
    expect(band).toHaveTextContent(/^Branch B3 stations/);
    expect(within(band).getByTestId('data-line-toggle-2')).toBeInTheDocument();
    expect(within(band).getByTestId('data-line-counts-2')).toHaveTextContent('3 stations · 2 shots');
    expect(within(band).getByTestId('data-line-continues-2')).toHaveTextContent(/^Main: 2 Station ID #12$/);
  });
});

describe('header corner', () => {
  it('names the line of the top row once its header scrolled away', () => {
    render(<DataWorkspace />);
    const corner = grid().headerCorner!;
    // The header row itself is on top: nothing to repeat.
    expect(corner(rowIndex('sec:1'))).toBeNull();
    expect(corner(rowIndex('sec:2'))).toBeNull();
    // Scrolled into line 3: its dot and name.
    const el = renderPart(corner(rowIndex('sh:3:302'))).getByTestId('data-line-corner-3');
    expect(el).toHaveTextContent(/^Downstream sump 1A$/);
    expect(el).toHaveAttribute('title', 'Downstream sump 1A');
    expect(corner(rowIndex('st:1:0'))).not.toBeNull();
  });

  it('shows nothing without rows, and nothing while sorted (rows mix lines)', () => {
    render(<DataWorkspace />);
    expect(grid().headerCorner!(-1)).toBeNull();
    cleanup();
    useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } });
    render(<DataWorkspace />);
    expect(grid().headerCorner!(0)).toBeNull();
    expect(grid().headerCorner!(5)).toBeNull();
  });

  it('with line headers off, names the line of the top row', () => {
    useDataWorkspaceStore.setState({ showLineHeaders: false });
    render(<DataWorkspace />);
    expect(renderPart(grid().headerCorner!(0)).getByTestId('data-line-corner-1')).toHaveTextContent(/^Main$/);
  });
});

describe("station link chips span the shot-only columns", () => {
  const span = (key: string) => grid().spanCells!(grid().rows[rowIndex(key)]!, rowIndex(key));
  const renderSpan = (key: string) => renderPart(span(key)!.content);

  it('spans the shown shot-only block on a station with links; nothing on shots or bare stations', () => {
    render(<DataWorkspace />);
    expect(span('st:1:4')).toMatchObject({ from: 'length', to: 'kind' });
    expect(span('sh:1:102')).toBeUndefined();
    expect(span('st:1:3')).toBeUndefined();
  });

  it('draws where a link goes as a line pill, the misclosure after it', () => {
    render(<DataWorkspace />);
    const part = renderSpan('st:1:4');
    const closure = part.getByTestId('data-chip-closure-st-1-4-7-3-3');
    // The loop end by its own name: the row already says "4", which it shows.
    expect(closure).toHaveTextContent('Closes to Downstream sump 1A: 3 Station ID #33 Δ 0.7 m · 1.3 %'.replace(/ (?=Down|Δ)/g, ''));
    expect(closure.querySelector('.sh-lpill')).toHaveTextContent('Downstream sump 1A: 3 Station ID #33');
    expect(part.getByTestId('data-chip-misclosure-st-1-4-7')).toHaveTextContent('Δ 0.7 m · 1.3 %');
    expect(renderSpan('st:1:0').getByTestId('data-chip-zero-st-1-0')).toHaveTextContent('Zero datum');
    // One station on two lines: only the other line is named.
    const branch = renderSpan('st:2:0').getByTestId('data-chip-branch-st-2-0-1-2');
    expect(branch.querySelector('.sh-lpill')).toHaveTextContent(/^Main$/);
    expect(branch).toHaveAttribute('title', expect.stringContaining('on Main too'));
  });

  it('a chip jumps to the partner row, revealing it when the filters hide it', () => {
    useDataWorkspaceStore.setState({ collapsedLines: [3] });
    render(<DataWorkspace />);
    renderSpan('st:1:2').getByTestId('data-chip-merge-st-1-2-2-0').click();
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'st:2:0', align: 'center' });
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual([]);
    renderSpan('st:1:4').getByTestId('data-chip-closure-st-1-4-7-3-3').click();
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual(['st:3:3']);
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'st:3:3' });
  });

  it('a find match in the links outlines the chip it falls in', () => {
    useDataWorkspaceStore.setState({ search: { ...useDataWorkspaceStore.getState().search, open: true, query: 'with branch b' } });
    render(<DataWorkspace />);
    const chip = renderSpan('st:1:2').getByTestId('data-chip-merge-st-1-2-2-0');
    expect(chip.querySelector('.sh-lpill')).toHaveClass('dw-match-outline', 'dw-match-outline-current');
    expect(renderSpan('st:1:4').getByTestId('data-chip-closure-st-1-4-7-3-3').querySelector('.dw-match-outline')).toBeNull();
  });

  it('with no shot-only column shown, the gutter counts the links instead', () => {
    const shotOnly: DataColumnKey[] = ['length', 'azimuth', 'depth_in', 'depth_out', 'left', 'right', 'up', 'down', 'kind'];
    useDataWorkspaceStore.setState({ hiddenColumns: [...useDataWorkspaceStore.getState().hiddenColumns, ...shotOnly] });
    render(<DataWorkspace />);
    expect(span('st:1:4')).toBeUndefined();
    const linksOf = (part: string) => screen.getByTestId(['data', 'row', 'links', part].join('-'));
    const closure = linksOf('st-1-4');
    expect(closure).toHaveTextContent('1');
    expect(closure).toHaveAttribute('title', 'Closes to Downstream sump 1A / 3 #33 · Δ 0.7 m · 1.3 %');
    closure.click();
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'st:3:3' });
    // A zero datum alone goes nowhere: no button.
    expect(linksOf('st-1-0').tagName).toBe('SPAN');
    expect(screen.queryByTestId(['data', 'row', 'links', 'st-1-3'].join('-'))).toBeNull();
  });

  it('with a shot-only column shown, the gutter does not count them', () => {
    render(<DataWorkspace />);
    expect(screen.queryByTestId(['data', 'row', 'links', 'st-1-4'].join('-'))).toBeNull();
  });
});

describe('column order: the shot-only columns stay one block', () => {
  it('hands the grid the constraint, and applies it to a reorder too', () => {
    render(<DataWorkspace />);
    expect(grid().constrainColumnOrder).toBe(constrainDataColumnOrder);
    // A drag the grid would report: Comment dropped between Length and Azimuth.
    const order: DataColumnKey[] = DATA_COLUMNS.map((c) => c.key).filter((k) => k !== 'comment');
    order.splice(order.indexOf('azimuth'), 0, 'comment');
    act(() => grid().onColumnOrderChange!(order));
    const stored = useDataWorkspaceStore.getState().columnOrder;
    // Two shot columns before it, many after: the start edge.
    expect(stored.indexOf('comment')).toBe(stored.indexOf('fromTo') - 1);
  });
});

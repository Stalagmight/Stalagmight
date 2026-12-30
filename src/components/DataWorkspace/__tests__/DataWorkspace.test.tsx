/**
 * The Data workspace shell over a synthetic 3-line survey (merge, closure,
 * zero datum, frozen shot, Jump shot, warnings): interleaved rows, gutter
 * names, rail glyphs, link chips, hover card, edit dispatch, context menu
 * actions, the Back to Data chip and Open in Data.
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));
const blocked = vi.hoisted(() => ({ value: false, notified: 0 }));
vi.mock('../../../hooks/useEditingBlocked', () => ({
  useEditingBlocked: () => blocked.value,
  isEditingBlockedNow: () => blocked.value,
  notifyIfFileReadOnly: () => blocked.value,
  editingBlockedNoticeNow: () => (blocked.value ? 'This view is read-only.' : null),
  useEditingBlockedNotice: () => (blocked.value ? 'This view is read-only.' : null),
  notifyIfEditingBlocked: () => {
    if (blocked.value) blocked.notified += 1;
    return blocked.value;
  },
}));

import '../../../i18n';
import { DataWorkspace } from '../DataWorkspace';
import { DATA_COLUMNS } from '../columnsMeta';
import { BackToDataChip } from '../BackToDataChip';
import { DataMapPaneHeader } from '../DataMapPaneHeader';
import { OpenInDataButton } from '../OpenInDataButton';
import { FIND_PULSE_MS, useDataWorkspaceStore } from '../store';
import { resetDataWorkspaceViewPersistenceForTests } from '../useDataWorkspaceViewPersistence';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore, type Selection } from '../../../store/uiStore';
import { DATA_PASTE_ID, hasHeldPaste, usePastePreviewStore } from '../../../store/pastePreviewStore';
import { defaultConfig, type Config } from '../../../types/config';
import { makeCtx, makeData, makeProject, WARNINGS } from './dataFixtures';
import { DataLineHeader } from '../DataLineHeader';
import { lineStatsOf, useDataWorkspaceModel } from '../useDataWorkspaceModel';
import { openRowInSurvey, useDataNavigation, type DataNav } from '../useDataNavigation';
import { linesOnly } from '../model/lineScope';

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const actions = {
  updateShot: vi.fn(() => Promise.resolve({})),
  updateStationComment: vi.fn(() => Promise.resolve({})),
  setStationName: vi.fn(() => Promise.resolve({})),
  editShotCredit: vi.fn(() => Promise.resolve({})),
  executeBatch: vi.fn((_commands: unknown[]) => Promise.resolve({})),
  setShotKind: vi.fn(() => Promise.resolve({})),
};

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', NoopResizeObserver);
  invokeIpcMock.mockReset();
  invokeIpcMock.mockImplementation(() => Promise.resolve(undefined));
  // The persisted-view baseline is module state: forget it, as a fresh app
  // start would, or the previous test's map pane state leaks into this one.
  resetDataWorkspaceViewPersistenceForTests();
  blocked.value = false;
  for (const fn of Object.values(actions)) fn.mockClear();
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    project: makeProject(),
    surveyData: makeData(),
    surveyDataAdjusted: null,
    warnings: WARNINGS,
    frozenShots: [{ line_id: 3, shot_index: 0 }],
    ...actions,
  } as never);
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data', requestReveal: null });
  useDataWorkspaceStore.setState({
    ...useDataWorkspaceStore.getInitialState(),
    tintMode: 'line',
    showLineHeaders: true,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const rowIds = () =>
  [...document.querySelectorAll<HTMLElement>('[data-testid^="data-row-"]')]
    .map((el) => el.dataset.testid!)
    .filter((id) => /^data-row-(st|sh|sec)-[\d-]+$/.test(id));

/** The gutter name element of a row ("st-1-1", "sh-1-2"). */
const rowNameEl = (part: string) => screen.getByTestId(['data', 'row', 'name', part].join('-'));

describe('DataWorkspace rows and gutter', () => {
  it('interleaves every line: header, station 0, shot 1, station 1, ...', () => {
    render(<DataWorkspace />);
    expect(rowIds().slice(0, 11)).toEqual([
      'data-row-sec-1',
      'data-row-st-1-0',
      'data-row-sh-1-1',
      'data-row-st-1-1',
      'data-row-sh-1-2',
      'data-row-st-1-2',
      'data-row-sh-1-3',
      'data-row-st-1-3',
      'data-row-sh-1-4',
      'data-row-st-1-4',
      'data-row-sec-2',
    ]);
    expect(rowIds()).toHaveLength(24);
  });

  it('names a station by its name and Station ID, a shot by its two stations', () => {
    render(<DataWorkspace />);
    expect(rowNameEl('st-1-1')).toHaveTextContent(/^A1Station ID #11$/);
    expect(rowNameEl('sh-1-2')).toHaveTextContent(/^A1 → 2$/);
    expect(rowNameEl('st-3-1')).toHaveTextContent(/^1Station ID #31$/);
    // The line is named by its header, not repeated on every row, and a plain row has no pill.
    expect(rowNameEl('st-3-1')).not.toHaveTextContent('Downstream');
    expect(rowNameEl('st-1-1').querySelector('.sh-lpill')).toBeNull();
    expect(rowNameEl('sh-1-2').querySelector('.sh-lpill')).toBeNull();
  });

  it("draws a station of another line, a loop end, and the shots at them, as pills in that line's colour", () => {
    render(<DataWorkspace />);
    const pill = (part: string) => rowNameEl(part).querySelector<HTMLElement>('.sh-lpill');
    // Branch B starts at Main's station 2.
    expect(pill('st-2-0')).toHaveTextContent('2 (Main) Station ID #12');
    expect(pill('st-2-0')).toHaveAttribute('data-owner-line', '1');
    expect(pill('sh-2-1')).toHaveTextContent('2 (Main) → 1');
    expect(pill('sh-2-1')).toHaveClass('sh-lpill--split');
    // The loop end shows the station it closes to, Main's 4.
    expect(pill('st-3-3')).toHaveTextContent('4 (Main) loop end Station ID #14');
    expect(pill('sh-3-3')).toHaveTextContent('2 → 4 (Main) loop end');
    // On its own line the shared station is an ordinary row.
    expect(pill('st-1-2')).toBeNull();
  });

  it('below the Full highlighting level the same rows say it in words', () => {
    useUIStore.setState({ syntacticLevel: 'icons' });
    try {
      render(<DataWorkspace />);
      expect(document.querySelector('.sh-lpill')).toBeNull();
      expect(rowNameEl('st-2-0')).toHaveTextContent('2 (Main)Station ID #12');
      expect(rowNameEl('sh-3-3')).toHaveTextContent('2 → 4 (loop end on Downstream sump 1A)');
      expect(screen.getByTestId('data-chip-branch-st-2-0-1-2')).toHaveTextContent('Shared withMain');
      expect(screen.getByTestId('data-chip-closure-st-1-4-7-3-3')).toHaveTextContent('Downstream sump 1A / 3#33');
    } finally {
      useUIStore.setState({ syntacticLevel: 'full' });
    }
  });

  it('rows say their line where no header row does: every row while sorted, the first of a line with headers off', () => {
    const prefix = (part: string) => rowNameEl(part).querySelector('.dw-line-prefix')?.textContent ?? null;
    render(<DataWorkspace />);
    expect(prefix('st-1-0')).toBeNull();
    act(() => useDataWorkspaceStore.getState().setSort({ colKey: 'length', dir: 'asc' }));
    expect([prefix('st-1-0'), prefix('sh-1-2'), prefix('sh-3-1')]).toEqual(['Main:', 'Main:', 'Downstream sump 1A:']);
    act(() => useDataWorkspaceStore.setState({ sort: null, showLineHeaders: false }));
    expect([prefix('st-1-0'), prefix('sh-1-1'), prefix('st-2-0'), prefix('sh-2-1')]).toEqual(['Main:', null, 'Branch B:', null]);
  });

  it('never shows a positional handle: no line:index, no line number', () => {
    useDataWorkspaceStore.setState({ hiddenColumns: [] });
    render(<DataWorkspace />);
    fireEvent.click(screen.getByTestId('data-lines-button'));
    const texts = [document.body.textContent ?? ''];
    for (const el of document.querySelectorAll('[title], [aria-label]')) {
      texts.push(el.getAttribute('title') ?? '', el.getAttribute('aria-label') ?? '');
    }
    for (const text of texts) expect(text).not.toMatch(/(^|[^\d])[123]:\d/);
    // "#" is only ever a Station ID.
    const ids = new Set(makeData().stationIds);
    for (const [, id] of (document.body.textContent ?? '').matchAll(/#(\d+)/g)) expect(ids).toContain(Number(id));
  });

  it('draws the rail: dot, zero datum, junction ring, closure, dashed Jump line, branch elbow', () => {
    render(<DataWorkspace />);
    const gutter = (id: string) => screen.getByTestId(id);
    expect(gutter('data-row-st-1-0').querySelector('.dw-rail-dot')).not.toBeNull();
    expect(gutter('data-row-st-1-0').querySelector('.dw-rail-zero')).not.toBeNull();
    expect(gutter('data-row-st-1-2').querySelector('.dw-rail-ring')).not.toBeNull();
    expect(gutter('data-row-st-1-4').querySelector('.dw-rail-closure')).not.toBeNull();
    expect(gutter('data-row-sh-2-2').querySelector('.dw-rail-line-dashed')).not.toBeNull();
    expect(gutter('data-row-sh-1-1').querySelector('.dw-rail-line-solid')).not.toBeNull();
    expect(gutter('data-row-sec-2').querySelector('.dw-rail-elbow')).not.toBeNull();
  });

  it('hides the rail while sorted', () => {
    useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } });
    render(<DataWorkspace />);
    expect(document.querySelector('.dw-rail')).toBeNull();
  });

  it('does not load the persisted view itself (SingleSystemView does, in every mode)', () => {
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().viewLoaded).toBe(false);
  });

  it('shows the counts in the status bar', () => {
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-status-counts')).toHaveTextContent('21 rows · 12 stations · 9 shots · 3 lines');
    expect(screen.queryByTestId('data-status-filtered')).toBeNull();
  });

  it('collapsing a line hides its rows and the status bar says so', () => {
    render(<DataWorkspace />);
    act(() => useDataWorkspaceStore.getState().toggleLineCollapsed(2));
    expect(screen.queryByTestId('data-row-st-2-1')).toBeNull();
    expect(screen.getByTestId('data-status-collapsed')).toHaveTextContent('1 line collapsed');
    expect(screen.queryByTestId('data-status-filtered')).toBeNull();
  });
});

describe('Find in row names', () => {
  const nameOf = (part: string) => screen.getByTestId(['data', 'row', 'name', part].join('-'));
  const find = (query: string) =>
    useDataWorkspaceStore.setState({ search: { ...useDataWorkspaceStore.getState().search, open: true, query } });

  const marksIn = (part: string) => [...nameOf(part).querySelectorAll('mark.sg-mark')].map((m) => m.textContent);

  it('marks a match inside the shown name like a cell match, in the station and the shots at it', () => {
    find('a1');
    render(<DataWorkspace />);
    expect([marksIn('st-1-1'), marksIn('sh-1-1'), marksIn('sh-1-2')]).toEqual([['A1'], ['A1'], ['A1']]);
    expect(nameOf('st-1-3').querySelector('mark, .dw-name-match')).toBeNull();
  });

  it('marks a Station ID, and a match across a shot name', () => {
    find('#31');
    render(<DataWorkspace />);
    expect(marksIn('st-3-1')).toEqual(['#31']);
    act(() => find('1 → 2'));
    expect(marksIn('sh-3-2')).toEqual(['1', '→', '2']);
  });

  it('marks the rows of a station of another line below the Full highlighting level too', () => {
    useUIStore.setState({ syntacticLevel: 'icons' });
    try {
      find('#12');
      render(<DataWorkspace />);
      expect([marksIn('st-1-2'), marksIn('st-2-0')]).toEqual([['#12'], ['#12']]);
      act(() => find('(main)'));
      expect([marksIn('st-2-0'), marksIn('sh-2-1')]).toEqual([['(Main)'], ['(Main)']]);
    } finally {
      useUIStore.setState({ syntacticLevel: 'full' });
    }
  });

  it('marks the line where the row spells it out, not the name after it', () => {
    find('main');
    useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } });
    render(<DataWorkspace />);
    const row = nameOf('sh-1-2');
    expect(row.querySelector('.dw-name-match')).toHaveTextContent('Main:');
    act(() => find('main: a1'));
    expect([...row.querySelectorAll('.dw-name-match')].map((e) => e.textContent)).toEqual(['Main:', 'A1 → 2']);
  });

  it('highlights the whole name when the match is in the name of the line', () => {
    find('downstream');
    render(<DataWorkspace />);
    const hit = nameOf('sh-3-2').querySelector('.dw-name-match');
    expect(hit).toHaveTextContent('1 → 2');
    // The current match has the strong look (the first one is Main's link to this line).
    act(() => useDataWorkspaceStore.getState().setCurrentMatch(1));
    expect(nameOf('st-3-0').querySelector('.dw-name-match-current')).not.toBeNull();
    expect(nameOf('sh-3-2').querySelector('.dw-name-match-current')).toBeNull();
    // Its gutter label is what glows when find moves to it.
    expect([...document.querySelectorAll('.dw-gutter-match-current')]).toEqual([nameOf('st-3-0').closest('.dw-gutter-match-current')]);
    // A pill is outlined instead.
    expect(nameOf('st-3-3').querySelector('.sh-lpill')).toHaveClass('dw-match-outline');
    // Rows of other lines do not match.
    expect(nameOf('st-1-1').querySelector('mark, .dw-name-match')).toBeNull();
  });
});

describe('DataWorkspace find pulse', () => {
  it('marks the grid 0 and 1 in turn while a pulse runs, and not after', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    const frame = document.querySelector<HTMLElement>('.dw-grid')!;
    const pulse = () => act(() => useDataWorkspaceStore.getState().pulseFind());
    expect(frame).not.toHaveAttribute('data-find-pulse');
    pulse();
    const first = frame.dataset.findPulse!;
    pulse();
    expect([first, frame.dataset.findPulse].sort()).toEqual(['0', '1']);
    act(() => void vi.advanceTimersByTime(FIND_PULSE_MS + 50));
    expect(frame).not.toHaveAttribute('data-find-pulse');
  });

  it('is left behind with the project', () => {
    act(() => useDataWorkspaceStore.getState().pulseFind());
    act(() => useDataWorkspaceStore.getState().resetForProject());
    expect(useDataWorkspaceStore.getState().findPulse).toBeNull();
  });
});

describe('DataWorkspace empty state', () => {
  const narrowTo = (query: string, rowScope: 'visible' | 'all' = 'visible') =>
    useDataWorkspaceStore.setState({
      search: { ...useDataWorkspaceStore.getState().search, open: true, query, onlyMatchingRows: true, rowScope },
    });

  it('says when "Show only rows with matches" empties the view and offers Show all rows', () => {
    narrowTo('zzzz');
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows contain “zzzz”.');
    expect(screen.queryByTestId('data-empty-clear-filters')).toBeNull();
    fireEvent.click(screen.getByTestId('data-empty-show-all-rows'));
    expect(useDataWorkspaceStore.getState().search.onlyMatchingRows).toBe(false);
    expect(screen.queryByTestId('data-empty')).toBeNull();
  });

  it('offers both when the filters and the search narrowing contribute', () => {
    useDataWorkspaceStore.getState().setFilters({ scope: linesOnly([1]) });
    narrowTo('zzzz');
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows the filters show contain “zzzz”.');
    expect(screen.getByTestId('data-empty-show-all-rows')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('data-empty-clear-filters'));
    expect(useDataWorkspaceStore.getState().filters.scope).toBeNull();
  });

  it('searching all rows, the filters do not matter: only Show all rows', () => {
    useDataWorkspaceStore.getState().setFilters({ scope: linesOnly([1]) });
    narrowTo('zzzz', 'all');
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows contain “zzzz”.');
    expect(screen.queryByTestId('data-empty-clear-filters')).toBeNull();
  });

  it('blames the search, too, when only lines that moved out of the filter were left', () => {
    // A picked Section nothing is in any more; its lines are still shown.
    useDataWorkspaceStore.getState().setFilters({ scope: { groupIds: [77], lineIds: [], heldLineIds: [1] } });
    narrowTo('zzzz');
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows the filters show contain “zzzz”.');
    fireEvent.click(screen.getByTestId('data-empty-show-all-rows'));
    expect(screen.queryByTestId('data-empty')).toBeNull();
  });

  it('filters that let nothing through: only Clear filters', () => {
    useDataWorkspaceStore.getState().setFilters({ scope: linesOnly([]) });
    narrowTo('zzzz');
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No rows match the current filters.');
    expect(screen.queryByTestId('data-empty-show-all-rows')).toBeNull();
    expect(screen.getByTestId('data-empty-clear-filters')).toBeInTheDocument();
  });
});

describe('DataWorkspace keyboard focus', () => {
  const grid = () => document.querySelector<HTMLElement>('[role="grid"]')!;

  it('puts the keyboard in the grid on entry', () => {
    render(<DataWorkspace />);
    expect(grid()).toContainElement(document.activeElement as HTMLElement);
  });

  it('never pulls the keyboard out of the find box when rows come back', () => {
    render(<DataWorkspace />);
    act(() => useDataWorkspaceStore.getState().setSearch({ open: true }));
    const input = screen.getByTestId('data-find-input');
    input.focus();
    fireEvent.change(input, { target: { value: 'zzzz' } });
    act(() => useDataWorkspaceStore.getState().setSearch({ query: 'zzzz', onlyMatchingRows: true }));
    expect(screen.getByTestId('data-empty')).toBeInTheDocument();
    act(() => useDataWorkspaceStore.getState().setSearch({ query: 'squeeze' }));
    expect(screen.queryByTestId('data-empty')).toBeNull();
    expect(document.activeElement).toBe(input);
  });

  it('does not take the keyboard from the find box on entry either', () => {
    useDataWorkspaceStore.setState({ search: { ...useDataWorkspaceStore.getState().search, open: true, query: 'zzzz', onlyMatchingRows: true } });
    render(<DataWorkspace />);
    const input = screen.getByTestId('data-find-input');
    input.focus();
    act(() => useDataWorkspaceStore.getState().setSearch({ query: 'squeeze' }));
    expect(document.activeElement).toBe(input);
  });
});

describe('DataLineHeader', () => {
  it('shows the counts and length, toggles collapse and jumps to the parent', () => {
    const nav = { goToRow: vi.fn() } as unknown as DataNav;
    const ctx = makeCtx();
    render(
      <DataLineHeader lineId={2} ctx={ctx} stats={lineStatsOf(ctx.data).get(2)} collapsed={false} nav={nav} />,
    );
    expect(screen.getByTestId('data-line-header-2')).toHaveTextContent('Branch B');
    expect(screen.getByTestId('data-line-counts-2')).toHaveTextContent('3 stations · 2 shots · 10.50 m');
    fireEvent.click(screen.getByTestId('data-line-toggle-2'));
    expect(useDataWorkspaceStore.getState().collapsedLines).toEqual([2]);
    expect(screen.getByTestId('data-line-continues-2')).toHaveTextContent('Main: 2 Station ID #12');
    fireEvent.click(screen.getByTestId('data-line-continues-2'));
    expect(nav.goToRow).toHaveBeenCalledWith('st:1:2');
  });
});

describe('DataWorkspace cells', () => {
  it('shows the issue icons and frozen lock at the end of the gutter name, and the J/R glyph', () => {
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-issues-sh-3-3')).toHaveClass('text-error');
    expect(screen.getByTestId('data-issues-sh-3-2')).toHaveClass('text-warning-text');
    expect(screen.getByTestId('data-issues-sh-3-1')).toHaveClass('text-text-secondary');
    expect(screen.queryByTestId('data-issues-sh-1-1')).toBeNull();
    // In the gutter, after the "Show on map" pin; no Issues column any more.
    const gutter = screen.getByTestId('data-row-sh-3-3');
    expect(gutter.lastElementChild!.lastElementChild).toBe(screen.getByTestId('data-issues-sh-3-3'));
    expect(screen.getByTestId('data-issues-sh-3-3').previousElementSibling).toBe(screen.getByTestId('data-row-map-sh-3-3'));
    expect(screen.queryByTestId('data-grid-header-issues')).toBeNull();
    expect(screen.getByTestId('data-kind-sh-2-2')).toHaveTextContent('J');
  });

  it('a click on a shot issue opens Survey with the resolver, as the old column did', () => {
    const resolve = vi.spyOn(useUIStore.getState(), 'triggerResolveWarning');
    render(<DataWorkspace />);
    fireEvent.click(screen.getByTestId('data-issues-sh-3-3'));
    expect(useUIStore.getState().appMode).toBe('survey');
    expect(useUIStore.getState().selection).toEqual({ type: 'shot', lineId: 3, shotId: 303 });
    expect(resolve).toHaveBeenCalledWith(3, 303);
    resolve.mockRestore();
  });

  it('a find match in the issue text outlines the icon', () => {
    useDataWorkspaceStore.setState({ search: { ...useDataWorkspaceStore.getState().search, open: true, query: 'depth jump' } });
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-issues-sh-3-3')).toHaveClass('dw-match-outline', 'dw-match-outline-current');
    expect(screen.getByTestId('data-issues-sh-3-2')).not.toHaveClass('dw-match-outline');
  });

  it('cycles the shot kind on click', () => {
    render(<DataWorkspace />);
    fireEvent.click(screen.getByTestId('data-kind-sh-2-1'));
    expect(actions.setShotKind).toHaveBeenCalledWith(2, 201, 'Jump');
  });
});

describe('DataWorkspace hover card', () => {
  it('opens after a delay with merges, closures and actions', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(screen.getByTestId('data-row-name-st-1-2').parentElement!);
    expect(screen.queryByTestId('data-hover-card-st-1-2')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const card = screen.getByTestId('data-hover-card-st-1-2');
    // The title names the line, then the station's name and Station ID.
    expect(card).toHaveTextContent(/^MainStation2Station ID12X \/ Y/);
    expect(screen.getByTestId('data-hover-merges-st-1-2')).toHaveTextContent(/^Branch B$/);
    expect(card).toHaveTextContent('A1 → 2 · 6.5 m');
    // The partner row is highlighted while the junction is hovered.
    expect(screen.getByTestId('data-grid-row-11')).toHaveClass('dw-row-partner');

    fireEvent.click(screen.getByTestId('data-hover-show-on-map-st-1-2'));
    expect(useDataWorkspaceStore.getState().mapPaneOpen).toBe(true);
    expect(useUIStore.getState().selection).toEqual({ type: 'station', stationRef: { line_id: 1, station_index: 2 } });
    expect(useUIStore.getState().requestCenterOnStation).toEqual({ line_id: 1, station_index: 2 });
  });

  it('says whose station a shared row shows, and which one a loop end hides', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(trigger('st-2-0'));
    wait();
    expect(screen.getByTestId('data-hover-card-st-2-0')).toHaveTextContent('Belongs toMain');
    fireEvent.mouseLeave(trigger('st-2-0'));
    fireEvent.mouseEnter(trigger('st-3-3'));
    wait();
    expect(screen.getByTestId('data-hover-loop-end-st-3-3')).toHaveTextContent('Its own, 3 (Station ID 33), is hidden');
    expect(screen.getByTestId('data-hover-closures-st-3-3')).toHaveTextContent('Main: 4');
  });

  const trigger = (part: string) => screen.getByTestId(`data-row-name-${part}`).parentElement!;
  const wait = (ms = 400) =>
    act(() => {
      vi.advanceTimersByTime(ms);
    });

  it('switches to the next row name the pointer moves to', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(trigger('st-1-2'));
    wait();
    expect(screen.getByTestId('data-hover-card-st-1-2')).toBeInTheDocument();
    for (const [from, to] of [
      ['st-1-2', 'sh-1-3'],
      ['sh-1-3', 'st-1-3'],
      ['st-1-3', 'st-1-1'],
    ] as const) {
      fireEvent.mouseLeave(trigger(from));
      fireEvent.mouseEnter(trigger(to));
      wait();
      expect(screen.queryByTestId(`data-hover-card-${from}`)).toBeNull();
      expect(screen.getByTestId(`data-hover-card-${to}`)).toBeInTheDocument();
      expect(document.querySelectorAll('.dw-hover-card')).toHaveLength(1);
    }
  });

  it('closes on a press in the grid and when the context menu opens, until hovered again', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(trigger('st-1-2'));
    wait();
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-3-length'));
    expect(screen.queryByTestId('data-hover-card-st-1-2')).toBeNull();

    fireEvent.mouseLeave(trigger('st-1-2'));
    wait();
    fireEvent.mouseEnter(trigger('st-1-2'));
    wait();
    expect(screen.getByTestId('data-hover-card-st-1-2')).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByTestId('data-row-name-st-1-2'));
    expect(screen.getByTestId('data-grid-context-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('data-hover-card-st-1-2')).toBeNull();
  });

  it('a right-click before the open delay ran out cancels the pending card', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(trigger('st-1-2'));
    wait(100);
    fireEvent.contextMenu(screen.getByTestId('data-row-name-st-1-2'));
    wait();
    expect(screen.getByTestId('data-grid-context-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('data-hover-card-st-1-2')).toBeNull();
  });

  it('keeps the card open for a press inside it', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(trigger('st-1-2'));
    wait();
    fireEvent.mouseDown(screen.getByTestId('data-hover-show-on-map-st-1-2'));
    expect(screen.getByTestId('data-hover-card-st-1-2')).toBeInTheDocument();
  });

  it('lists a shot warnings, the ignored one marked', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseEnter(screen.getByTestId('data-row-name-sh-3-3').parentElement!);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const list = screen.getByTestId('data-hover-warnings-sh-3-3');
    expect(list).toHaveTextContent('Depth jump too large');
    expect(list).toHaveTextContent('Long shot (ignored)');
  });
});

describe('DataWorkspace editing', () => {
  const typeInto = (testId: string, draft: string) => {
    fireEvent.doubleClick(screen.getByTestId(testId));
    const editor = screen.getByTestId('data-grid-cell-editor');
    fireEvent.change(editor, { target: { value: draft } });
    fireEvent.keyDown(editor, { key: 'Enter' });
  };

  it('commits a shot length as one update_shot', () => {
    render(<DataWorkspace />);
    typeInto('data-cell-sh-1-1-length', '9.5');
    expect(actions.updateShot).toHaveBeenCalledWith(1, 101, { length: 9.5 });
  });

  it('commits a station comment through updateStationComment', () => {
    render(<DataWorkspace />);
    typeInto('data-cell-st-1-3-comment', 'Dome');
    expect(actions.updateStationComment).toHaveBeenCalledWith({ line_id: 1, station_index: 3 }, 'Dome');
  });

  it('commits a single station name through setStationName, not a batch', () => {
    useDataWorkspaceStore.setState({ hiddenColumns: [] });
    render(<DataWorkspace />);
    typeInto('data-cell-st-1-3-name', 'B7');
    expect(actions.setStationName).toHaveBeenCalledWith({ line_id: 1, station_index: 3 }, 'B7');
    expect(actions.executeBatch).not.toHaveBeenCalled();
  });

  const pasteAt = (testId: string, text: string) => {
    fireEvent.mouseDown(screen.getByTestId(testId));
    fireEvent.mouseUp(window);
    fireEvent.paste(document.querySelector('[role="grid"]')!, { clipboardData: { getData: () => text } });
  };

  it('pastes an external column into consecutive shots as ONE batch, past the station rows', () => {
    render(<DataWorkspace />);
    // Copied from a spreadsheet: one value per shot, no blank lines for the
    // station rows interleaved between them.
    pasteAt('data-cell-sh-1-1-length', '3\n4\n5');
    expect(actions.executeBatch).toHaveBeenCalledTimes(1);
    expect(actions.executeBatch.mock.calls[0]![0]).toEqual([
      { type: 'update_shot', line_id: 1, shot_id: 101, updates: { length: 3 } },
      { type: 'update_shot', line_id: 1, shot_id: 102, updates: { length: 4 } },
      { type: 'update_shot', line_id: 1, shot_id: 103, updates: { length: 5 } },
    ]);
  });

  it('keeps a Comment paste positional: stations and shots both take a line', () => {
    render(<DataWorkspace />);
    pasteAt('data-cell-sh-1-1-comment', 'a\nb\nc');
    expect(actions.executeBatch).toHaveBeenCalledTimes(1);
    expect(actions.executeBatch.mock.calls[0]![0]).toEqual([
      { type: 'update_shot', line_id: 1, shot_id: 101, updates: { comment: 'a' } },
      { type: 'set_station_comment', station_ref: { line_id: 1, station_index: 1 }, comment: 'b' },
      { type: 'update_shot', line_id: 1, shot_id: 102, updates: { comment: 'c' } },
    ]);
  });

  it("pastes the grid's own copy 1:1, its station gaps included", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText, readText: vi.fn().mockRejectedValue(new Error('denied')) } });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-1-length'));
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'), { shiftKey: true });
    fireEvent.mouseUp(window);
    const grid = document.querySelector('[role="grid"]')!;
    await act(async () => {
      fireEvent.keyDown(grid, { key: 'c', ctrlKey: true });
    });
    const copied = writeText.mock.calls[0]![0] as string;
    expect(copied.split('\n')).toHaveLength(3); // shot 1, station 1 (blank), shot 2
    pasteAt('data-cell-sh-1-3-length', copied);
    expect(actions.executeBatch.mock.calls[0]![0]).toEqual([
      { type: 'update_shot', line_id: 1, shot_id: 103, updates: { length: 8.25 } },
      { type: 'update_shot', line_id: 1, shot_id: 104, updates: { length: 6.5 } },
    ]);
  });

  describe('a paste with a value it cannot write (#917)', () => {
    const strip = () => screen.queryByTestId('data-grid-paste-strip');
    const cellText = (id: string) => screen.getByTestId(id).textContent;
    const editor = () => screen.getByTestId('data-grid-cell-editor');
    const typeOver = (draft: string) => {
      fireEvent.change(editor(), { target: { value: draft } });
      fireEvent.keyDown(editor(), { key: 'Enter' });
    };
    beforeEach(() => {
      usePastePreviewStore.setState({ held: {}, shown: null });
      actions.executeBatch.mockImplementation(() => Promise.resolve({ success: true }));
    });

    it('keeps Insert inside the paste preview instead of starting another shot', () => {
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', 'x');
      fireEvent.keyDown(editor(), { key: 'Insert' });
      expect(useDataWorkspaceStore.getState().drafts).toHaveLength(0);
      expect(strip()).not.toBeNull();
    });

    it('is held: no command leaves, the strip says where, and one batch writes it once fixed', async () => {
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', '3.2\t80\n0\t90');
      expect(actions.executeBatch).not.toHaveBeenCalled();
      expect(screen.getByTestId('data-grid-paste-summary')).toHaveTextContent(
        /Paste preview, nothing saved yet\..*Main.*, .*0 → A1.* to .*A1 → 2.*: 4 values, 1 to fix\./,
      );
      expect(screen.getByTestId('data-grid-cell-problem')).toHaveTextContent(/Length must be greater than 0\.\s*For a tie, type 0\.001\.\s*Keep 6\.5/);
      typeOver('0.001');
      expect(cellText('data-cell-sh-1-2-length')).toBe('0.001'); // never 0.0
      await act(async () => {
        fireEvent.click(screen.getByTestId('data-grid-paste-apply'));
      });
      expect(actions.executeBatch).toHaveBeenCalledTimes(1);
      const sent = actions.executeBatch.mock.calls[0]![0] as { shot_id: number; updates: Record<string, number> }[];
      expect(sent.map((c) => [c.shot_id, c.updates.length])).toEqual([[101, 3.2], [102, 0.001]]);
      expect(strip()).toBeNull();
    });

    it('stays when the backend refuses the batch', async () => {
      actions.executeBatch.mockImplementation(() => Promise.resolve({ success: false }));
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', 'x');
      typeOver('3');
      await act(async () => {
        fireEvent.click(screen.getByTestId('data-grid-paste-apply'));
      });
      expect(strip()).not.toBeNull();
      expect(cellText('data-cell-sh-1-1-length')).toBe('3.0');
    });

    it('whole shots, Length to Comment, land on the shots past the stations between them', () => {
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', '3\t10\t1\t2\t1\t1\t1\t1\t\tsilty\n4\t20\t2\t3\t1\t1\t1\t1\tJ\tlow');
      expect(strip()).toBeNull();
      const sent = actions.executeBatch.mock.calls[0]![0] as { type: string; shot_id?: number; updates?: { comment?: string } }[];
      expect(sent.map((c) => [c.type, c.shot_id, c.updates?.comment])).toEqual([
        ['update_shot', 101, 'silty'],
        ['update_shot', 102, 'low'],
      ]);
    });

    it('a frozen shot stops the paste, says so, and keeps its readings', () => {
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-3-1-length', '99');
      expect(screen.getByTestId('data-grid-cell-problem')).toHaveTextContent('Geometry locked');
      fireEvent.click(screen.getByTestId('data-grid-cell-problem-keep'));
      expect(screen.getByTestId('data-grid-paste-apply')).toHaveTextContent('Close, nothing to paste');
    });

    it('filters, search and collapse never hide a row it writes', () => {
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', '3\nx');
      act(() => useDataWorkspaceStore.setState({ collapsedLines: [1] }));
      expect(rowIds().filter((id) => id.includes('-1-'))).toEqual(['data-row-sh-1-1', 'data-row-sh-1-2']);
      expect(screen.getByTestId('data-row-revealed-sh-1-1')).toHaveAttribute('title', 'Shown because your paste changes it');
      act(() => useDataWorkspaceStore.setState({ collapsedLines: [], filters: { ...useDataWorkspaceStore.getState().filters, scope: { groupIds: [], lineIds: [2], heldLineIds: [] } } }));
      expect(editor()).toHaveValue('x');
      act(() => useDataWorkspaceStore.getState().setSort({ colKey: 'length', dir: 'desc' }));
      expect(cellText('data-cell-sh-1-1-length')).toBe('3.0');
    });

    it('survives leaving Data, saying it is still open', async () => {
      const { unmount } = render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', 'x');
      await act(async () => unmount());
      expect(useUIStore.getState().toasts.map((toast) => toast.message)).toEqual(['Your paste is still open in Data. It is not saved yet.']);
      expect(hasHeldPaste(DATA_PASTE_ID)).toBe(true);
      render(<DataWorkspace />);
      expect(cellText('data-cell-sh-1-1-length')).toBe('x');
    });

    it('a row copied out and back changes nothing, whatever the display rounded', () => {
      const data = makeData();
      data.shotAzimuthIn[0] = 45.04; // drawn "45.0"
      data.shotLength[0] = 8.273;
      useProjectStore.setState({ surveyData: data });
      useDataWorkspaceStore.setState({ hiddenColumns: [] });
      render(<DataWorkspace />);
      const cols = ['length', 'azimuth', 'azimuth_in', 'azimuth_out'];
      const shown = cols.map((k) => cellText(`data-cell-sh-1-1-${k}`));
      for (const [i, k] of cols.entries()) pasteAt(`data-cell-sh-1-1-${k}`, shown[i]!);
      expect(strip()).toBeNull();
      expect(actions.executeBatch).not.toHaveBeenCalled();
    });

    it('in a read-only view a paste is refused with the reason, not held', () => {
      blocked.value = true;
      render(<DataWorkspace />);
      pasteAt('data-cell-sh-1-1-length', '3');
      expect(blocked.notified).toBeGreaterThan(0);
      expect(strip()).toBeNull();
      expect(actions.executeBatch).not.toHaveBeenCalled();
    });
  });

  it('a typed zero stays in its editor with the rule and a way out', () => {
    render(<DataWorkspace />);
    typeInto('data-cell-sh-1-1-length', '0');
    expect(screen.getByTestId('data-grid-cell-editor')).toHaveValue('0');
    expect(screen.getByTestId('data-grid-cell-problem')).toHaveTextContent(
      /Length must be greater than 0\.\s*For a tie, type 0\.001\. Esc keeps 8\.3\./,
    );
    expect(actions.updateShot).not.toHaveBeenCalled();
  });

  it('clearing a range says that the readings stayed, also when it cleared a comment', () => {
    render(<DataWorkspace />);
    // The first shot, Azimuth through its comment.
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-2-azimuth'));
    fireEvent.mouseUp(window);
    fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key: 'End', shiftKey: true });
    fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key: 'Delete' });
    expect(actions.executeBatch).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('data-notice')).toHaveTextContent('Kept required Azimuth');
  });

  it('an edit that goes through ends the refusal before it', () => {
    render(<DataWorkspace />);
    act(() => useUIStore.getState().showToast('Refused', 'data-record-warning', 'warning'));
    expect(screen.getByTestId('data-notice')).toHaveTextContent('Refused');
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-2-comment'));
    fireEvent.mouseUp(window);
    fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key: 'Delete' });
    expect(screen.queryByTestId('data-notice')).toBeNull();
  });

  it('never edits while blocked, and says why', () => {
    blocked.value = true;
    render(<DataWorkspace />);
    expect(screen.getByTestId('data-readonly-banner')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('data-kind-sh-2-1'));
    expect(actions.setShotKind).not.toHaveBeenCalled();
  });
});

/**
 * #918: a saved reading is never drawn as an empty cell. Delete on one opens
 * its editor; a row clear takes the optional fields only and names the rest.
 */
describe('DataWorkspace required readings', () => {
  const grid = () => document.querySelector('[role="grid"]')!;
  const press = (testId: string) => {
    fireEvent.mouseDown(screen.getByTestId(testId));
    fireEvent.mouseUp(window);
  };
  const del = () => fireEvent.keyDown(grid(), { key: 'Delete' });
  const editor = () => screen.queryByTestId('data-grid-cell-editor');
  const note = () => screen.getByTestId('data-grid-cell-editor-note');
  const toastText = () => useUIStore.getState().toasts.map((toast) => toast.message);
  const nothingSent = () => {
    for (const fn of Object.values(actions)) expect(fn).not.toHaveBeenCalled();
  };

  it.each([
    ['length', 'Length', ' m'],
    ['azimuth', 'Azimuth', '°'],
    ['azimuth_in', 'Azimuth in', '°'],
    ['azimuth_out', 'Azimuth out', '°'],
    ['depth_in', 'Depth in', ' m'],
    ['depth_out', 'Depth out', ' m'],
  ])('Delete on %s opens a red editor that names the reading', (key, field, unit) => {
    useDataWorkspaceStore.setState({ hiddenColumns: [] });
    render(<DataWorkspace />);
    const cell = `data-cell-sh-1-1-${key}`;
    const before = screen.getByTestId(cell).textContent!;
    expect(before).toMatch(/^\d+\.\d$/);
    press(cell);
    del();
    expect(editor()).toHaveValue('');
    expect(editor()).toHaveAttribute('placeholder', before);
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(note()).toHaveTextContent(`${field} is required. Type a new value, or Enter / Esc keeps ${before}${unit}.`);
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    expect(screen.getByTestId(cell)).toHaveTextContent(before);
    expect(toastText()).toEqual([]);
    nothingSent();
  });

  it('a station keeps its name the same way', () => {
    useDataWorkspaceStore.setState({ hiddenColumns: [] });
    render(<DataWorkspace />);
    press('data-cell-st-1-1-name');
    del();
    expect(note()).toHaveTextContent('Station name is required. Type a new value, or Enter / Esc keeps A1.');
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(screen.getByTestId('data-cell-st-1-1-name')).toHaveTextContent('A1');
    nothingSent();
  });

  it('a blank name in a paste is still passed over, not a reason to refuse the rest', () => {
    useDataWorkspaceStore.setState({ hiddenColumns: [] });
    render(<DataWorkspace />);
    press('data-cell-st-3-1-name');
    fireEvent.paste(grid(), { clipboardData: { getData: () => '\nB7' } });
    expect(actions.executeBatch.mock.calls).toEqual([
      [[{ type: 'set_station_name', station_ref: { line_id: 3, station_index: 2 }, name: 'B7' }]],
    ]);
  });

  it('the replacement is one ordinary shot edit', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-1-1-length');
    del();
    fireEvent.change(editor()!, { target: { value: '7.4' } });
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(actions.updateShot).toHaveBeenCalledTimes(1);
    expect(actions.updateShot).toHaveBeenCalledWith(1, 101, { length: 7.4 });
  });

  it('a refused value stays open on blur until corrected or cancelled', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-1-1-length');
    del();
    fireEvent.change(editor()!, { target: { value: '0' } });
    fireEvent.keyDown(editor()!, { key: 'Enter' });
    expect(editor()).toHaveClass('sg-editor-issue');
    expect(note()).toHaveTextContent('Length must be greater than 0. Esc keeps 8.3 m.');
    expect(toastText()).toEqual([]);
    fireEvent.blur(editor()!);
    expect(editor()).toHaveValue('0');
    fireEvent.keyDown(editor()!, { key: 'Escape' });
    expect(editor()).toBeNull();
    expect(screen.getByTestId('data-cell-sh-1-1-length')).toHaveTextContent('8.3');
    expect(toastText()).toEqual([]);
    nothingSent();
  });

  it('an optional field still clears at once', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-1-1-comment');
    del();
    expect(editor()).toBeNull();
    expect(actions.executeBatch.mock.calls).toEqual([
      [[{ type: 'update_shot', line_id: 1, shot_id: 101, updates: { comment: null } }]],
    ]);
  });

  it('Clear row says what it takes and what it keeps, then does that in one batch', () => {
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-row-sh-1-1'));
    const entry = screen.getByTestId('data-grid-context-clear');
    expect(entry).toHaveTextContent('Clear L, R, D, CommentKeeps Length, Azimuth, Depth in, Depth out');
    fireEvent.click(entry);
    expect(actions.executeBatch.mock.calls).toEqual([
      [[{ type: 'update_shot', line_id: 1, shot_id: 101, updates: { left: null, right: null, down: null, comment: null } }]],
    ]);
    expect(toastText()).toEqual(['Cleared 4 cells. Kept required Length, Azimuth, Depth in, Depth out.']);
    expect(screen.getByTestId('data-cell-sh-1-1-length')).toHaveTextContent('8.3');
  });

  it('Clear row leaves a Jump a Jump', () => {
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-row-sh-2-2'));
    const entry = screen.getByTestId('data-grid-context-clear');
    expect(entry).toHaveTextContent('Keeps Length, Azimuth, Depth in, Depth out, J/R');
    fireEvent.click(entry);
    expect(actions.executeBatch.mock.calls).toEqual([
      [[{ type: 'update_shot', line_id: 2, shot_id: 202, updates: { left: null, right: null, down: null } }]],
    ]);
  });

  it('a range of readings only: nothing goes, and the toast says so', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-1-1-length');
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-3-length'), { shiftKey: true });
    fireEvent.mouseUp(window);
    del();
    expect(editor()).toBeNull();
    expect(toastText()).toEqual(['Nothing cleared. Kept required Length.']);
    nothingSent();
  });

  it('a frozen reading stays and says it is locked', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-3-1-length');
    del();
    expect(editor()).toBeNull();
    expect(screen.getByTestId('data-cell-sh-3-1-length')).toHaveTextContent('5.0');
    expect(toastText()).toEqual([expect.stringContaining('Geometry locked')]);
    nothingSent();
  });

  it('a row clear on a frozen shot takes its open fields, and never says nothing changed', () => {
    render(<DataWorkspace />);
    press('data-cell-sh-3-1-length');
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-3-1-comment'), { shiftKey: true });
    fireEvent.mouseUp(window);
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-3-1-comment'));
    fireEvent.click(screen.getByTestId('data-grid-context-clear'));
    expect(actions.executeBatch.mock.calls).toEqual([
      [[{ type: 'update_shot', line_id: 3, shot_id: 301, updates: { left: null, right: null, down: null } }]],
    ]);
    expect(toastText()).toEqual(['Cleared 3 cells. Kept required Length, Azimuth, Depth in, Depth out.']);
  });

  it('a read-only workspace opens nothing, clears nothing and offers no Clear', () => {
    blocked.value = true;
    render(<DataWorkspace />);
    press('data-cell-sh-1-1-length');
    del();
    expect(editor()).toBeNull();
    fireEvent.contextMenu(screen.getByTestId('data-row-sh-1-1'));
    expect(screen.getByTestId('data-grid-context-clear')).toHaveAttribute('aria-disabled', 'true');
    expect(toastText()).toEqual([]);
    nothingSent();
  });
});

describe('DataWorkspace context menu and shortcuts', () => {
  it('offers Show on map / Open in Survey / Copy / Filter / Collapse', () => {
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-2-length'));
    fireEvent.click(screen.getByText('Filter to this line'));
    expect(useDataWorkspaceStore.getState().filters.scope?.lineIds).toEqual([1]);

    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-2-length'));
    fireEvent.click(screen.getByText('Open in Survey'));
    expect(useUIStore.getState().appMode).toBe('survey');
    expect(useDataWorkspaceStore.getState().returnToData).toEqual({ rowKey: 'sh:1:102' });
    expect(useUIStore.getState().selection).toEqual({ type: 'shot', lineId: 1, shotId: 102 });
  });

  it('offers Collapse line only where it works (survey order, headers on)', () => {
    const { unmount } = render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-2-length'));
    expect(screen.getByTestId('data-ctx-toggle-line')).toHaveTextContent('Collapse line');
    unmount();

    useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } });
    const sorted = render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-2-length'));
    expect(screen.getByTestId('data-ctx-show-on-map')).toBeInTheDocument();
    expect(screen.queryByTestId('data-ctx-toggle-line')).toBeNull();
    sorted.unmount();

    useDataWorkspaceStore.setState({ sort: null, showLineHeaders: false });
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-2-length'));
    expect(screen.getByTestId('data-ctx-show-on-map')).toBeInTheDocument();
    expect(screen.queryByTestId('data-ctx-toggle-line')).toBeNull();
    expect(useDataWorkspaceStore.getState().collapsedLines).toEqual([]);
  });

  it('Alt+M shows the active row on the map', () => {
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-3-length'));
    fireEvent.keyDown(screen.getByTestId('data-workspace'), { key: 'm', code: 'KeyM', altKey: true });
    expect(useDataWorkspaceStore.getState().mapPaneOpen).toBe(true);
    expect(useUIStore.getState().requestCenterOnShot).toEqual({ lineId: 1, shotId: 103 });
  });

  it('header menu sorts, hides and adds a filter condition', () => {
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-length'));
    fireEvent.click(screen.getByTestId('data-header-menu-sort-desc'));
    expect(useDataWorkspaceStore.getState().sort).toEqual({ colKey: 'length', dir: 'desc' });
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-length'));
    fireEvent.click(screen.getByTestId('data-header-menu-filter'));
    expect(useDataWorkspaceStore.getState().filters.conditions).toMatchObject([{ colKey: 'length', op: 'gte', value: '' }]);
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-length'));
    fireEvent.click(screen.getByTestId('data-header-menu-hide'));
    expect(useDataWorkspaceStore.getState().hiddenColumns).toContain('length');
  });

  it('hiding the last visible column preserves the active row in the store', () => {
    const allExceptName = DATA_COLUMNS.map((c) => c.key).filter((k) => k !== 'name');
    useDataWorkspaceStore.setState({ hiddenColumns: allExceptName });
    render(<DataWorkspace />);
    const row23 = screen.getByTestId('data-grid-cell-23-name');
    fireEvent.mouseDown(row23, { button: 0 });
    fireEvent.mouseUp(window);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:3');
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-name'));
    fireEvent.click(screen.getByTestId('data-header-menu-hide'));
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:3');
  });
});

describe('Header menu on a search-revealed column', () => {
  const openFindRevealingComment = (columnScope: 'all' | 'custom', columns: ('comment' | 'length')[] = []) =>
    useDataWorkspaceStore.setState({
      hiddenColumns: ['comment'],
      search: { ...useDataWorkspaceStore.getState().search, open: true, query: 'squeeze', columnScope, columns },
    });

  it('offers "Hide search-revealed columns" (scope back to visible) instead of a no-op Hide', () => {
    openFindRevealingComment('all');
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-comment'));
    expect(screen.queryByTestId('data-header-menu-hide')).toBeNull();
    const item = screen.getByTestId('data-header-menu-hide-revealed');
    expect(item).toHaveTextContent('Hide search-revealed columns');
    expect(item.getAttribute('title')).toMatch(/searches all columns/);
    fireEvent.click(item);
    expect(useDataWorkspaceStore.getState().search.columnScope).toBe('visible');
    expect(screen.queryByTestId('data-grid-header-comment')).toBeNull();
  });

  it('takes the column out of a custom search scope', () => {
    openFindRevealingComment('custom', ['comment', 'length']);
    render(<DataWorkspace />);
    fireEvent.contextMenu(screen.getByTestId('data-grid-header-comment'));
    fireEvent.click(screen.getByTestId('data-header-menu-hide-revealed'));
    expect(useDataWorkspaceStore.getState().search).toMatchObject({ columnScope: 'custom', columns: ['length'] });
    expect(screen.queryByTestId('data-grid-header-comment')).toBeNull();
  });
});

describe('Focus requests', () => {
  it('a first entry starts on the first shot in the leading column, never on a header band', () => {
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sh:1:101');
    // Length, at the table's left edge: not the first station's Comment at its
    // far right, which scrolled the first headings away (#926).
    expect(document.querySelector('[data-active-cell="true"]')).toHaveAttribute('data-testid', 'data-grid-cell-2-length');
    expect(screen.getByTestId('data-grid-selection-overlay')).not.toHaveAttribute('data-band-focus');
  });

  it("a header row's gutter is the rail only (the header content names the line); its outline spans the row", () => {
    render(<DataWorkspace />);
    const gutter = screen.getByTestId('data-grid-gutter-10');
    expect(within(gutter).queryByTestId(['data', 'row', 'name', 'sec-2'].join('-'))).toBeNull();
    expect(gutter.querySelector('.dw-rail-elbow')).not.toBeNull();
    // The header content starts in the gutter, right after the rail.
    const content = screen.getByTestId('data-grid-group-content-10');
    expect(gutter.contains(content)).toBe(true);
    expect(within(content).getByTestId('data-line-header-2')).toHaveTextContent('Branch B');
    fireEvent.mouseDown(screen.getByTestId('data-grid-group-10'));
    fireEvent.mouseUp(window);
    expect(gutter).toHaveClass('sg-gutter-active');
    // Arrow onto the band from the row above: one cell selected, the row outlined.
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-9-length'));
    fireEvent.mouseUp(window);
    fireEvent.keyDown(document.querySelector('.sg-grid [tabindex="0"]')!, { key: 'ArrowDown' });
    expect(screen.getByTestId('data-grid-selection-overlay')).toHaveAttribute('data-band-focus', 'true');
  });

  it('returns to the column Data was left in, and to the same row', () => {
    const active = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');
    const first = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-5-comment'));
    fireEvent.mouseUp(window);
    first.unmount();
    expect(useDataWorkspaceStore.getState().gridReturn).toMatchObject({ colKey: 'comment' });
    render(<DataWorkspace />);
    expect(active()).toBe('data-grid-cell-5-comment');
  });

  it('a grid gone before it chose a cell forgets nothing (StrictMode mounts twice)', () => {
    // With a layout, choosing waits for the measured widths.
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1100);
    const first = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-5-comment'));
    fireEvent.mouseUp(window);
    first.unmount();
    render(<StrictMode><DataWorkspace /></StrictMode>);
    expect(document.querySelector('[data-active-cell="true"]')).toHaveAttribute('data-testid', 'data-grid-cell-5-comment');
    width.mockRestore();
  });

  it('a row asked for on the way in keeps the column too; a column asked for wins', () => {
    const active = () => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid');
    const first = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-5-comment'));
    fireEvent.mouseUp(window);
    first.unmount();
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sh:1:103' });
    const second = render(<DataWorkspace />);
    expect(active()).toBe('data-grid-cell-6-comment');
    second.unmount();
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sh:1:103', colKey: 'azimuth' });
    render(<DataWorkspace />);
    expect(active()).toBe('data-grid-cell-6-azimuth');
  });

  it('another project starts afresh: nothing of the last position is kept', () => {
    const first = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-grid-cell-5-comment'));
    fireEvent.mouseUp(window);
    // Closing the project resets the store, then takes the grid down.
    act(() => useDataWorkspaceStore.getState().resetForProject());
    useDataWorkspaceStore.setState({ activeRowKey: null });
    first.unmount();
    expect(useDataWorkspaceStore.getState().gridReturn).toBeNull();
  });

  it('a pending focus request beats the remembered active row on entry', () => {
    useDataWorkspaceStore.setState({ activeRowKey: 'st:1:1' });
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'st:3:2', align: 'center' });
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:2');
  });

  it('does not replay an old request when Data is entered again', () => {
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'st:3:2' });
    const first = render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:2');
    act(() => useDataWorkspaceStore.getState().setActiveRowKey('st:1:1'));
    first.unmount();
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:1:1');
  });

  it('lands a line header request on the line first row while sorted, never reveals a header', () => {
    useDataWorkspaceStore.setState({ sort: { colKey: 'length', dir: 'asc' } });
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sec:2' });
    render(<DataWorkspace />);
    const firstOfLine = rowIds().find((id) => /^data-row-(st|sh)-2-/.test(id));
    expect(firstOfLine).toBeDefined();
    expect(useDataWorkspaceStore.getState().activeRowKey).toMatch(/^(st|sh):2:/);
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual([]);
  });

  it('lands a line header request on station 0 with headers off', () => {
    useDataWorkspaceStore.setState({ showLineHeaders: false });
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sec:2' });
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:2:0');
  });

  it('drops a line header request when no row of the line passes the filters', () => {
    useDataWorkspaceStore.setState({ activeRowKey: 'st:1:1' });
    useDataWorkspaceStore.getState().setFilters({ scope: linesOnly([1]) });
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sec:3' });
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual([]);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:1:1');
  });

  it('reveals a requested row the filters hide, and drops a request for a gone row', () => {
    useDataWorkspaceStore.setState({ collapsedLines: [3] });
    useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sh:3:302' });
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual(['sh:3:302']);
    act(() => useDataWorkspaceStore.getState().requestFocus({ rowKey: 'st:99:0' }));
    expect(useDataWorkspaceStore.getState().revealRowKeys).toEqual(['sh:3:302']);
  });
});

describe('Map follow and map selection', () => {
  it('never echoes a map selection back (multi-selection survives, no pan)', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: true, mapFollow: true });
    render(<DataWorkspace />);
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => useUIStore.setState({ requestReveal: null }));
    const a = { type: 'shot' as const, lineId: 1, shotId: 103 };
    const b = { type: 'shot' as const, lineId: 1, shotId: 104 };
    act(() => useUIStore.setState({ selection: a, multiSelection: [a, b] }));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sh:1:103');
    expect(useUIStore.getState().multiSelection).toHaveLength(2);
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('follows the active row: selects it on the map and pans, after a short throttle', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: true, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useUIStore.getState().selection).toEqual({ type: 'shot', lineId: 1, shotId: 102 });
    expect(useUIStore.getState().requestReveal).toEqual({ type: 'shot', lineId: 1, shotId: 102 });
  });

  it('opening the map pane pans to the row the user is already on', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    // Pane closed: nothing followed yet.
    expect(useUIStore.getState().requestReveal).toBeNull();
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(useUIStore.getState().requestReveal).toEqual({ type: 'shot', lineId: 1, shotId: 102 });
  });

  const armFollow = () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    // Opening the pane arms the follow, which runs once React has laid it out.
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
  };
  const settle = () =>
    act(() => {
      vi.advanceTimersByTime(1000);
    });

  it('leaving Data before the follow runs selects and pans nothing', () => {
    armFollow();
    act(() => useUIStore.setState({ appMode: 'survey' }));
    settle();
    expect(useUIStore.getState().selection).toBeNull();
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('a project reset drops the pending follow', () => {
    // The hook alone: in the shell the grid at once re-picks the new project's
    // first row (a fresh, legitimate follow). What must not survive is the OLD
    // row's follow, which a next project with the same ids would also match.
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true, activeRowKey: 'sh:1:102' });
    useUIStore.setState({ requestReveal: null });
    renderHook(() => useDataNavigation(useDataWorkspaceModel(), null, () => undefined));
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    act(() => useDataWorkspaceStore.getState().resetForProject());
    settle();
    expect(useUIStore.getState().selection).toBeNull();
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('closing the pane, or unmounting, drops it too', () => {
    armFollow();
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(false));
    settle();
    expect(useUIStore.getState().requestReveal).toBeNull();
    cleanup();
    armFollow();
    cleanup();
    settle();
    expect(useUIStore.getState().selection).toBeNull();
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('"Show on map" on another row keeps that row selected, and its own camera move, once the pane is open', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent.click(screen.getByTestId('data-row-map-st-1-3'));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(useDataWorkspaceStore.getState().mapPaneOpen).toBe(true);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:1:3');
    expect(useUIStore.getState().selection).toEqual({ type: 'station', stationRef: { line_id: 1, station_index: 3 } });
    // Centred at point zoom; no follow pans over it at the old zoom.
    expect(useUIStore.getState().requestCenterOnStation).toEqual({ line_id: 1, station_index: 3 });
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('"Show on map" on a line header keeps the line, whatever row was active or about to be followed', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: true, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    // The click queues a follow of the shot, still waiting when the line is asked for.
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    fireEvent.contextMenu(screen.getByTestId('data-line-header-3'));
    fireEvent.click(screen.getByTestId('data-ctx-show-on-map'));
    settle();
    expect(useUIStore.getState().selection).toEqual({ type: 'line', lineId: 3 });
    expect(useUIStore.getState().requestZoomToLine).toBe(3);
    expect(useUIStore.getState().requestReveal).toBeNull();
    // The header is the active row, so opening the pane again comes back to it.
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sec:3');
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(false));
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    settle();
    expect(useUIStore.getState().selection).toEqual({ type: 'line', lineId: 3 });
    expect(useUIStore.getState().requestReveal).toEqual({ type: 'line', lineId: 3 });
  });

  it('opening the pane, and turning Follow on, reveal a row that is selected already', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: true, mapFollow: true });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    settle();
    const selected = useUIStore.getState().selection;
    expect(selected).toEqual({ type: 'shot', lineId: 1, shotId: 102 });
    for (const again of [
      () => {
        useDataWorkspaceStore.getState().setMapPaneOpen(false);
        useDataWorkspaceStore.getState().setMapPaneOpen(true);
      },
      () => {
        useDataWorkspaceStore.getState().setMapFollow(false);
        useDataWorkspaceStore.getState().setMapFollow(true);
      },
    ]) {
      useUIStore.setState({ requestReveal: null });
      act(again);
      settle();
      expect(useUIStore.getState().requestReveal).toEqual(selected);
      // Revealed, not selected again.
      expect(useUIStore.getState().selection).toBe(selected);
    }
  });

  it('opening the pane reveals the active row without collapsing a multi-selection', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    const a = { type: 'shot' as const, lineId: 1, shotId: 103 };
    const b = { type: 'shot' as const, lineId: 1, shotId: 104 };
    act(() => useUIStore.setState({ selection: a, multiSelection: [a, b] }));
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    settle();
    expect(useUIStore.getState().requestReveal).toEqual(a);
    expect(useUIStore.getState().multiSelection).toEqual([a, b]);
  });

  it('with Follow off, opening the pane selects and moves nothing', () => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: false });
    useUIStore.setState({ requestReveal: null });
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    settle();
    expect(useUIStore.getState().selection).toBeNull();
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('the status bar names collapsed lines instead of reporting "Showing 0"', () => {
    render(<DataWorkspace />);
    expect(screen.queryByTestId('data-status-collapsed')).toBeNull();
    const ids = useDataWorkspaceStore.getState();
    act(() => ids.setCollapsedLines([1, 2, 3]));
    expect(screen.getByTestId('data-status-collapsed')).toHaveTextContent('3 lines collapsed');
    // Collapse is not a filter: no "Showing X of Y".
    expect(screen.queryByTestId('data-status-filtered')).toBeNull();
  });

  it('Open in Survey leaves no focus request behind (hover card and map pane header)', () => {
    vi.useFakeTimers();
    render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-3-length'));
    fireEvent.mouseEnter(screen.getByTestId('data-row-name-st-1-2').parentElement!);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent.click(screen.getByTestId('data-hover-open-in-survey-st-1-2'));
    expect(useUIStore.getState().appMode).toBe('survey');
    expect(useUIStore.getState().selection).toEqual({ type: 'station', stationRef: { line_id: 1, station_index: 2 } });
    expect(useDataWorkspaceStore.getState().focusRequest).toBeNull();

    // The map pane header's path (store-only, no guard of its own).
    act(() => useUIStore.setState({ appMode: 'data' }));
    act(() => {
      openRowInSurvey('st:3:2');
    });
    expect(useUIStore.getState().selection).toEqual({ type: 'station', stationRef: { line_id: 3, station_index: 2 } });
    expect(useDataWorkspaceStore.getState().focusRequest).toBeNull();
  });

  it('focuses the row of a selection made on the map', () => {
    render(<DataWorkspace />);
    act(() => useUIStore.getState().setSelection({ type: 'station', stationRef: { line_id: 3, station_index: 2 } }));
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'st:3:2' });
  });
});

describe('Entering Data with something selected elsewhere', () => {
  /** Data on shot 1:102, left for Survey, where `sel` is then selected. */
  const leaveAndSelect = (sel: Selection | null) => {
    vi.useFakeTimers();
    useDataWorkspaceStore.setState({ mapPaneOpen: false, mapFollow: true });
    const { unmount } = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    act(() => useUIStore.setState({ appMode: 'survey' }));
    unmount();
    if (sel) act(() => useUIStore.getState().setSelection(sel));
    act(() => useUIStore.setState({ appMode: 'data', requestReveal: null }));
  };
  const openPane = () => {
    act(() => useDataWorkspaceStore.getState().setMapPaneOpen(true));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
  };

  it('starts on the row of a selection made in Survey, so the map pane opens on it', () => {
    const sel: Selection = { type: 'station', stationRef: { line_id: 3, station_index: 2 } };
    leaveAndSelect(sel);
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:2');
    openPane();
    expect(useUIStore.getState().selection).toBe(sel);
    expect(useUIStore.getState().requestReveal).toEqual(sel);
  });

  it('starts on a line selected in Survey, at its header', () => {
    leaveAndSelect({ type: 'line', lineId: 3 });
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sec:3');
  });

  it('stays on its own row when nothing new was selected', () => {
    leaveAndSelect(null);
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sh:1:102');
  });

  it('with the pane already open, brings its row onto the map like opening it does', () => {
    const sel: Selection = { type: 'station', stationRef: { line_id: 3, station_index: 2 } };
    for (const [selected, shown] of [
      [sel, sel],
      [null, { type: 'shot', lineId: 1, shotId: 102 }],
    ] as const) {
      leaveAndSelect(selected);
      act(() => useDataWorkspaceStore.setState({ mapPaneOpen: true }));
      const { unmount } = render(<DataWorkspace />);
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(useUIStore.getState().requestReveal).toEqual(shown);
      expect(useUIStore.getState().selection).toEqual(shown);
      unmount();
    }
  });

  it('with Follow off, brings nothing onto the map', () => {
    leaveAndSelect({ type: 'station', stationRef: { line_id: 3, station_index: 2 } });
    act(() => useDataWorkspaceStore.setState({ mapPaneOpen: true, mapFollow: false }));
    render(<DataWorkspace />);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:2');
    expect(useUIStore.getState().requestReveal).toBeNull();
  });

  it('keeps a line selected that the filters hide, though its first station stands in for it', () => {
    const line: Selection = { type: 'line', lineId: 3 };
    leaveAndSelect(line);
    act(() => useDataWorkspaceStore.getState().setFilters({ scope: { groupIds: [], lineIds: [1], heldLineIds: [] } }));
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('st:3:0');
    // The first opening, and any later one.
    for (let i = 0; i < 2; i++) {
      act(() => useUIStore.setState({ requestReveal: null }));
      openPane();
      expect(useUIStore.getState().selection).toBe(line);
      expect(useUIStore.getState().requestReveal).toEqual(line);
      act(() => useDataWorkspaceStore.getState().setMapPaneOpen(false));
    }
  });

  it('comes back to the row Open in Survey was used on, active or not', () => {
    const { unmount } = render(<DataWorkspace />);
    fireEvent.mouseDown(screen.getByTestId('data-cell-sh-1-2-length'));
    fireEvent.contextMenu(screen.getByTestId('data-cell-sh-1-3-length'));
    fireEvent.click(screen.getByTestId('data-ctx-open-in-survey'));
    unmount();
    act(() => useUIStore.setState({ appMode: 'data' }));
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sh:1:103');
  });

  it('goes where Back to Data asks, not to the Survey selection', () => {
    leaveAndSelect({ type: 'station', stationRef: { line_id: 3, station_index: 2 } });
    act(() => useDataWorkspaceStore.getState().requestFocus({ rowKey: 'sh:1:103', align: 'center' }));
    render(<DataWorkspace />);
    expect(useDataWorkspaceStore.getState().activeRowKey).toBe('sh:1:103');
  });
});

describe('Back to Data, map pane header and Open in Data', () => {
  it('returns to Data at the row and clears itself', () => {
    useUIStore.setState({ appMode: 'survey' });
    useDataWorkspaceStore.setState({ returnToData: { rowKey: 'sh:1:102' } });
    render(<BackToDataChip />);
    // The row's name, with its line: the table is not there to say it.
    expect(screen.getByTestId('back-to-data')).toHaveTextContent('Back to Data· Main: A1 → 2');
    fireEvent.click(screen.getByTestId('back-to-data'));
    expect(useUIStore.getState().appMode).toBe('data');
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'sh:1:102' });
    expect(useDataWorkspaceStore.getState().returnToData).toBeNull();
  });

  it('disappears when Survey is left another way', () => {
    useUIStore.setState({ appMode: 'survey' });
    useDataWorkspaceStore.setState({ returnToData: { rowKey: 'st:1:1' } });
    render(<BackToDataChip />);
    act(() => useUIStore.getState().setAppMode('plan'));
    expect(useDataWorkspaceStore.getState().returnToData).toBeNull();
  });

  it('hides while placement mode is active without dropping returnToData', () => {
    useUIStore.setState({ appMode: 'survey', placementMode: null });
    useDataWorkspaceStore.setState({ returnToData: { rowKey: 'st:1:1' } });
    render(<BackToDataChip />);
    expect(screen.getByTestId('back-to-data-chip')).toBeInTheDocument();
    act(() => {
      useUIStore.setState({
        placementMode: {
          lineData: { name: 'Line 1', shots: [] } as never,
          alignStationIndex: 0,
          cursorPosition: null,
          snappedToStation: null,
          purpose: 'pick-start',
        },
      });
    });
    expect(screen.queryByTestId('back-to-data-chip')).toBeNull();
    expect(useDataWorkspaceStore.getState().returnToData).toEqual({ rowKey: 'st:1:1' });
    act(() => useUIStore.setState({ placementMode: null }));
    expect(screen.getByTestId('back-to-data-chip')).toBeInTheDocument();
  });

  it('map pane header toggles follow, opens the active row in Survey and closes', () => {
    useDataWorkspaceStore.setState({ mapPaneOpen: true, activeRowKey: 'st:2:1' });
    render(<DataMapPaneHeader />);
    const follow = screen.getByTestId('data-map-pane-follow');
    expect(follow).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(follow);
    expect(useDataWorkspaceStore.getState().mapFollow).toBe(false);
    expect(screen.getByTestId('data-map-pane-open-in-survey')).toHaveTextContent('Branch B / 1');
    fireEvent.click(screen.getByTestId('data-map-pane-open-in-survey'));
    expect(useUIStore.getState().appMode).toBe('survey');
    expect(useDataWorkspaceStore.getState().returnToData).toEqual({ rowKey: 'st:2:1' });
    fireEvent.click(screen.getByTestId('data-map-pane-close'));
    expect(useDataWorkspaceStore.getState().mapPaneOpen).toBe(false);
  });

  it('Open in Data filters to the line at the selected row', () => {
    useUIStore.setState({ appMode: 'survey', selection: { type: 'shot', lineId: 3, shotId: 302 } });
    render(<OpenInDataButton lineId={3} />);
    fireEvent.click(screen.getByTestId('data-table-open-in-data'));
    expect(useDataWorkspaceStore.getState().filters.scope?.lineIds).toEqual([3]);
    expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: 'sh:3:302' });
    expect(useUIStore.getState().appMode).toBe('data');
  });
});

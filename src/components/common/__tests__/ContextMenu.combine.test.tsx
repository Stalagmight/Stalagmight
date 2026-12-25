/**
 * The combine row of the station context menu: reserved from the first render on
 * every line END station, so the backend's async answer never shifts the
 * rows under the pointer; absent on a mid-line station. With one other
 * line at the point it is that pair, directly; with two others, a submenu
 * of every pair; with more, a submenu per line of whom it merges with.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

type Resolve = (candidate: unknown) => void;
let resolveCandidate: Resolve = () => {};
const queryCombineCandidate = vi.fn(
  () =>
    new Promise((resolve) => {
      resolveCandidate = resolve;
    })
);
vi.mock('../../../utils/combineLines', () => ({
  queryCombineCandidates: () => queryCombineCandidate(),
  queryCombineCandidateForLines: () => queryCombineCandidate(),
  combinePreview: () => ({ lines: [], stations: [] }),
}));

let dialogData: Record<string, unknown> = {};
const openDialog = vi.fn();
const uiState = () => ({
  closeDialog: vi.fn(),
  dialogData,
  openDialog,
  setActiveTool: vi.fn(),
  setMergeStationA: vi.fn(),
  triggerZoomToLine: vi.fn(),
  multiSelection: [],
  geometryMode: 'measured',
  appMode: 'survey',
  syntacticLevel: 'none',
});
vi.mock('../../../store/uiStore', () => ({
  useUIStore: Object.assign((selector: (s: ReturnType<typeof uiState>) => unknown) => selector(uiState()), {
    getState: () => uiState(),
  }),
}));

const shot = (id: number) => ({ id, length: 5, azimuth_in: 0, azimuth_out: 0, depth_in: 0, depth_out: 0 });
vi.mock('../../../store/projectStore', () => ({
  useProjectStore: () => ({
    // Every line has a name (the backend seeds `Line N`); the menu names lines
    // by it, never by id.
    project: {
      lines: [
        { id: 1, name: 'Main', shots: [shot(1), shot(2), shot(3)] },
        { id: 2, name: 'Line 2', shots: [] },
        { id: 3, name: 'Line 3', shots: [] },
        { id: 4, name: 'Line 4', shots: [] },
        { id: 5, name: 'Line 5', shots: [] },
      ],
      station_merges: [],
    },
    stations: [],
    setShotKind: vi.fn(),
    unmergeStations: vi.fn(),
    unmergeStationPair: vi.fn(),
    removeLoopClosure: vi.fn(),
  }),
}));
vi.mock('../../../store/gasPlanStore', () => ({
  useGasPlanStore: { getState: () => ({ reachField: null, lastReachField: null }) },
}));
vi.mock('../../../store/speleoStore', () => ({
  useSpeleoStore: () => false,
  selectSpeleoReadOnly: () => false,
}));
vi.mock('../../../hooks/useDismissableLayer', () => ({ useDismissableLayer: () => {} }));
vi.mock('../../../utils/telemetry', () => ({
  setSource: vi.fn(),
  trackContextMenuAction: vi.fn(),
  trackDialogComplete: vi.fn(),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import ContextMenu from '../ContextMenu';

const rows = () => screen.getAllByRole('button').filter((b) => b.getAttribute('data-testid')?.startsWith('context-menu-item-'));
/** The combine row: the 8th row of an end station's menu, whatever its label. */
const combineRow = () => screen.getByRole('button', { name: /^Combine Line/ });
/** A flyout's rows, as [label, enabled, hint]. */
const submenuRows = (testId = 'context-menu-submenu') =>
  [...screen.getByTestId(testId).querySelectorAll('button')].map((b) => [
    b.getAttribute('aria-label') ?? b.textContent,
    !b.disabled,
    b.getAttribute('title'),
  ]);

function openOn(stationIndex: number) {
  dialogData = {
    target: { type: 'station', ref: { line_id: 1, station_index: stationIndex } },
    position: { x: 10, y: 10 },
    survivesScroll: true,
  };
  render(<ContextMenu />);
}

const candidate = (blocked: string | null, partner = 2, first = 1) => ({
  line_a: first,
  line_b: partner,
  end_a: 'end',
  end_b: 'start',
  station_a: { line_id: first, station_index: 3 },
  station_b: { line_id: partner, station_index: 0 },
  merged: true,
  reverses: false,
  blocked_reason: blocked,
  blocked_keeping_a: null,
  blocked_keeping_b: null,
  shot_count_a: 3,
  shot_count_b: 1,
  comment_a: null,
  comment_b: null,
  station_name_a: null,
  station_name_b: null,
  depth_difference_m: null,
  branches: [],
  loose_ends: [],
  join_kind: 'merged',
  passing_through: [],
  repeated_shot_ids: 0,
  plan_keeping_a: null,
  plan_keeping_b: null,
});

describe('ContextMenu combine row', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** The visible hint line of the combine row. */
  const hintLine = () => screen.getByTestId(`${combineRow().getAttribute('data-testid')}-hint`);
  /** Row positions: the rows never move when the answer arrives. */
  const rowIds = () => rows().map((r) => r.getAttribute('data-testid'));

  it('is reserved, disabled, while the answer is pending, then names the one other line directly', async () => {
    openOn(3);
    const before = rowIds();
    expect(combineRow()).toHaveAccessibleName('Combine Lines...');
    expect(combineRow()).toBeDisabled();
    expect(combineRow()).toHaveAttribute('title', expect.stringContaining('Checking'));
    expect(hintLine()).toHaveTextContent('Checking which lines meet here...');

    await act(async () => resolveCandidate([candidate(null)]));

    expect(rowIds()).toEqual(before);
    expect(combineRow()).toHaveAccessibleName('Combine Line With Line 2...');
    expect(combineRow()).toBeEnabled();
    expect(hintLine()).toHaveTextContent('Joined here');
    expect(combineRow()).not.toHaveAttribute('aria-haspopup');
    fireEvent.click(combineRow());
    expect(screen.queryByTestId('context-menu-submenu')).toBeNull();
    expect(openDialog).toHaveBeenCalledWith(
      'combine-lines',
      expect.objectContaining({ candidate: expect.objectContaining({ line_b: 2 }), keep: 1 })
    );
  });

  it('says when the one other line is across a loop closure', async () => {
    openOn(3);
    await act(async () => resolveCandidate([{ ...candidate(null), merged: false, join_kind: 'closure' }]));
    expect(combineRow()).toBeEnabled();
    expect(hintLine()).toHaveTextContent('Across a loop closure');
  });

  it('gives a hint one line in the menu, and lets a flyout row wrap', async () => {
    openOn(3);
    expect(hintLine().className).toContain('h-4');
    expect(hintLine().className).toContain('truncate');
    await act(async () => resolveCandidate([candidate(null, 2), candidate('A long reason', 4), candidate(null, 4, 2)]));
    fireEvent.mouseEnter(combineRow());
    const flyoutHint = screen.getByTestId('context-menu-subitem-1-hint');
    expect(flyoutHint.className).toContain('line-clamp-3');
    expect(flyoutHint.className).not.toContain('h-4');
  });

  it('shows the reason as a visible line under the label, not only as a tooltip', async () => {
    const reason = 'Line 1 and Line 2 each carry a zero datum: a line can hold only one';
    openOn(3);
    await act(async () => resolveCandidate([candidate(reason)]));
    expect(hintLine()).toHaveTextContent(reason);
    expect(hintLine()).toBeVisible();
    expect(combineRow()).toBeDisabled();
    expect(combineRow()).toHaveAttribute('title', reason);
  });

  it('measures the rendered menu and clamps it inside a short viewport without clipping the top', () => {
    const origHeight = window.innerHeight;
    const origWidth = window.innerWidth;
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    Object.defineProperty(window, 'innerWidth', { value: 800, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 500, configurable: true });
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute('data-testid') === 'context-menu') {
        return {
          left: 0,
          top: 0,
          right: 288,
          bottom: 447,
          width: 288,
          height: 447,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetRect.call(this);
    };
    try {
      dialogData = {
        target: { type: 'station', ref: { line_id: 1, station_index: 3 } },
        position: { x: 10, y: 495 },
        survivesScroll: true,
      };
      render(<ContextMenu />);
      const menu = screen.getByTestId('context-menu');
      const top = parseFloat(menu.style.top);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + 447).toBeLessThanOrEqual(500 - 8);
      expect(menu.style.maxHeight).toBe('484px');
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
      Object.defineProperty(window, 'innerWidth', { value: origWidth, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origHeight, configurable: true });
    }
  });

  it('stays in place with the reason when nothing else ends there', async () => {
    openOn(0);
    const before = rowIds();
    await act(async () => resolveCandidate([]));
    expect(rowIds()).toEqual(before);
    expect(combineRow()).toBeDisabled();
    expect(combineRow()).toHaveAttribute('title', 'No other line ends at this station');
  });

  it('with three lines at the point, lists every pair in one submenu', async () => {
    openOn(3);
    const pairs = [candidate(null, 2), candidate('Different quality', 4), candidate(null, 4, 2)];
    await act(async () => resolveCandidate(pairs));
    expect(combineRow()).toHaveAccessibleName('Combine Lines...');
    expect(combineRow()).toBeEnabled();
    expect(hintLine()).toHaveTextContent('3 lines end here');
    fireEvent.mouseEnter(combineRow());
    expect(submenuRows()).toEqual([
      ['Main with Line 2', true, 'Joined here'],
      ['Main with Line 4', false, 'Different quality'],
      ['Line 2 with Line 4', true, 'Joined here'],
    ]);
    // A disabled pair opens nothing; a pair of the others keeps the first-named.
    fireEvent.click(screen.getByTestId('context-menu-subitem-1'));
    expect(openDialog).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('context-menu-subitem-2'));
    expect(openDialog).toHaveBeenCalledWith('combine-lines', expect.objectContaining({ candidate: pairs[2], keep: 2 }));
    // Moving to another row closes the submenu.
    fireEvent.mouseEnter(rows()[0]!);
    expect(screen.queryByTestId('context-menu-submenu')).toBeNull();
  });

  it('with four or more, nests "A with..." over whom A merges with', async () => {
    openOn(3);
    const pairs = [
      candidate(null, 2),
      candidate(null, 4),
      candidate('No', 5),
      candidate(null, 4, 2),
      candidate(null, 5, 2),
      candidate(null, 5, 4),
    ];
    await act(async () => resolveCandidate(pairs));
    expect(hintLine()).toHaveTextContent('4 lines end here');
    fireEvent.click(combineRow());
    expect(submenuRows().map(([label]) => label)).toEqual([
      'Main with...',
      'Line 2 with...',
      'Line 4 with...',
      'Line 5 with...',
    ]);
    fireEvent.mouseEnter(screen.getByTestId('context-menu-subitem-0'));
    expect(submenuRows('context-menu-submenu-2')).toEqual([
      ['Line 2 (1 shot)', true, 'Joined here'],
      ['Line 4 (1 shot)', true, 'Joined here'],
      ['Line 5 (1 shot)', false, 'No'],
    ]);
    // Another line's list: it is the one kept.
    fireEvent.mouseEnter(screen.getByTestId('context-menu-subitem-3'));
    // (The fixture gives every pair's `line_a` 3 shots.)
    expect(submenuRows('context-menu-submenu-2').map(([label]) => label)).toEqual([
      'Main (3 shots)',
      'Line 2 (3 shots)',
      'Line 4 (3 shots)',
    ]);
    fireEvent.click(screen.getByTestId('context-menu-subitem-2-1'));
    expect(openDialog).toHaveBeenCalledWith('combine-lines', expect.objectContaining({ candidate: pairs[4], keep: 5 }));
    // Hovering a plain row of the first flyout would close the nested one;
    // hovering the top menu closes both.
    fireEvent.mouseEnter(rows()[0]!);
    expect(screen.queryByTestId('context-menu-submenu')).toBeNull();
    expect(screen.queryByTestId('context-menu-submenu-2')).toBeNull();
  });

  it('is absent on a mid-line station, where nothing is asked', () => {
    openOn(1);
    expect(screen.queryByRole('button', { name: /^Combine Line/ })).toBeNull();
    expect(queryCombineCandidate).not.toHaveBeenCalled();
  });
});

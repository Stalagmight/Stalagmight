/**
 * Context menu bounds, scrolling, keyboard navigation, and disabled-reason tests:
 * 1. Station/shot/line context menus constrain both axes to the viewport and
 *    cap maxHeight + scroll when the window is shorter than the menu.
 * 2. First and last actions are reachable by keyboard (ArrowDown/Up, Home/End,
 *    Enter/Space, nested ArrowRight/ArrowLeft/Escape) as well as mouse.
 * 3. Disabled rows show at most one explanation: read-only rows emit no native
 *    `title` and no competing inline hint alongside `DisabledReason`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MenuRow } from '../MenuRow';

const queryCombineCandidates = vi.fn();
vi.mock('../../../utils/combineLines', () => ({
  queryCombineCandidates: (...args: unknown[]) => queryCombineCandidates(...args),
  queryCombineCandidateForLines: (...args: unknown[]) => queryCombineCandidates(...args),
  combinePreview: () => ({ lines: [], stations: [] }),
}));

let dialogData: Record<string, unknown> = {};
let geometryMode: 'measured' | 'closureAdjusted' = 'measured';
let fileReadOnlyReason: string | null = null;
const closeDialog = vi.fn();
const openDialog = vi.fn();
const showToast = vi.fn();
const toasts: Array<{ key: string; message: string; kind?: string | undefined }> = [];

const uiState = () => ({
  toasts,
  showToast: (message: string, key: string, kind?: string) => {
    toasts.push({ key, message, kind });
    showToast(message, key, kind);
  },
  closeDialog,
  dialogData,
  openDialog,
  setActiveTool: vi.fn(),
  setMergeStationA: vi.fn(),
  triggerZoomToLine: vi.fn(),
  multiSelection: [],
  geometryMode,
  appMode: 'survey',
  syntacticLevel: 'icons',
});

vi.mock('../../../store/uiStore', () => ({
  useUIStore: Object.assign((selector: (s: ReturnType<typeof uiState>) => unknown) => selector(uiState()), {
    getState: () => uiState(),
  }),
}));

const shot = (id: number) => ({ id, length: 5, azimuth_in: 0, azimuth_out: 0, depth_in: 0, depth_out: 0 });
vi.mock('../../../store/projectStore', () => ({
  useProjectStore: () => ({
    project: {
      lines: [
        { id: 1, name: 'Main', shots: [shot(1), shot(2)] },
        { id: 2, name: 'Branch A', shots: [shot(3)] },
        { id: 3, name: 'Branch B', shots: [shot(4)] },
        { id: 4, name: 'Branch C', shots: [shot(5)] },
        { id: 5, name: 'Branch D', shots: [shot(6)] },
      ],
      station_merges: [
        { station_a: { line_id: 1, station_index: 2 }, station_b: { line_id: 2, station_index: 0 } },
      ],
    },
    stations: [
      {
        station_ref: { line_id: 1, station_index: 2 },
        coordinates: { x: 0, y: 0, z: 0 },
        is_zero_datum: false,
        gps_coordinates: null,
        merged_with: [
          { line_id: 2, station_index: 0 },
          { line_id: 3, station_index: 0 },
          { line_id: 4, station_index: 0 },
          { line_id: 5, station_index: 0 },
        ],
        closures_with: [
          { closure_id: 1n, station_ref: { line_id: 5, station_index: 0 }, is_transitive: false },
        ],
        id: 10,
        name: 'J1',
      },
    ],
    setShotKind: vi.fn(),
    fileReadOnlyReason,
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

const candidate = (partner: number, first = 1) => ({
  line_a: first,
  line_b: partner,
  end_a: 'end',
  end_b: 'start',
  station_a: { line_id: first, station_index: 2 },
  station_b: { line_id: partner, station_index: 0 },
  merged: true,
  reverses: false,
  blocked_reason: null,
  blocked_keeping_a: null,
  blocked_keeping_b: null,
  shot_count_a: 2,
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

function withViewportAndMenuRect(
  viewport: { width: number; height: number },
  menuSize: { width: number; height: number },
  run: () => void,
) {
  const origW = window.innerWidth;
  const origH = window.innerHeight;
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  Object.defineProperty(window, 'innerWidth', { value: viewport.width, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: viewport.height, configurable: true });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (this.getAttribute('data-testid') === 'context-menu') {
      return {
        left: 0,
        top: 0,
        right: menuSize.width,
        bottom: menuSize.height,
        width: menuSize.width,
        height: menuSize.height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return origRect.call(this);
  };
  try {
    run();
  } finally {
    HTMLElement.prototype.getBoundingClientRect = origRect;
    Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
  }
}

function openJunctionMenu(position = { x: 400, y: 350 }) {
  dialogData = {
    target: { type: 'station', ref: { line_id: 1, station_index: 2 } },
    position,
    survivesScroll: true,
  };
  render(<ContextMenu />);
}

describe('ContextMenu viewport bounds, scrolling, keyboard nav, and single-explanation invariant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toasts.length = 0;
    geometryMode = 'measured';
    fileReadOnlyReason = null;
    queryCombineCandidates.mockReturnValue(new Promise(() => {}));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the 5-line junction + closure menu inside an 800x500 (160% zoom) viewport', () => {
    withViewportAndMenuRect({ width: 800, height: 500 }, { width: 288, height: 447 }, () => {
      openJunctionMenu({ x: 400, y: 350 });
      const menu = screen.getByTestId('context-menu');
      expect(menu.style.visibility).toBe('visible');
      const top = parseFloat(menu.style.top);
      const left = parseFloat(menu.style.left);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + 447).toBeLessThanOrEqual(500 - 8);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 288).toBeLessThanOrEqual(800 - 8);
      expect(menu.className).toContain('overflow-y-auto');
    });
  });

  it('caps maxHeight and pins top to margin in a window shorter than the menu', () => {
    withViewportAndMenuRect({ width: 640, height: 320 }, { width: 288, height: 447 }, () => {
      openJunctionMenu({ x: 600, y: 280 });
      const menu = screen.getByTestId('context-menu');
      expect(parseFloat(menu.style.top)).toBe(8);
      expect(parseFloat(menu.style.maxHeight)).toBe(304);
      const left = parseFloat(menu.style.left);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 288).toBeLessThanOrEqual(640 - 8);
    });
  });

  it('reaches first and last actions via keyboard (Home/End/Arrow/Enter) and scrolls focused rows into view', () => {
    const origScrollIntoView = Element.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      openJunctionMenu();

      // First action: Edit Station
      fireEvent.keyDown(document, { key: 'ArrowDown' });
      const first = screen.getByRole('button', { name: 'Edit Station' });
      expect(document.activeElement).toBe(first);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });

      // Jump to last action: Delete Station
      fireEvent.keyDown(document, { key: 'End' });
      const last = screen.getByRole('button', { name: 'Delete Station' });
      expect(document.activeElement).toBe(last);

      // Jump back to first action with Home and activate with Enter
      fireEvent.keyDown(document, { key: 'Home' });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(document, { key: 'Enter' });
      expect(openDialog).toHaveBeenCalledWith('edit-station', {
        stationRef: { line_id: 1, station_index: 2 },
      });
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('does not replay stale keyboard focus or fire a prior row on Enter when hovering a submenu after keyboard nav', async () => {
    const origScrollIntoView = Element.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    try {
      queryCombineCandidates.mockResolvedValue([candidate(2, 1), candidate(3, 1), candidate(3, 2)]);
      openJunctionMenu();
      await act(async () => {
        await Promise.resolve();
      });

      // Keyboard End focuses Delete Station and sets a focusRequest.
      fireEvent.keyDown(document, { key: 'End' });
      const deleteBtn = screen.getByRole('button', { name: 'Delete Station' });
      expect(document.activeElement).toBe(deleteBtn);
      scrollIntoView.mockClear();

      // User moves the mouse and hovers Combine Lines... to open its submenu.
      fireEvent.mouseMove(document, { clientX: 50, clientY: 50 });
      fireEvent.mouseEnter(screen.getByRole('button', { name: 'Combine Lines...' }), {
        clientX: 50,
        clientY: 50,
      });
      expect(screen.getByTestId('context-menu-submenu')).toBeInTheDocument();
      // Opening the submenu must NOT replay the stale scroll/focus for Delete Station.
      expect(scrollIntoView).not.toHaveBeenCalled();
      expect(document.activeElement).not.toBe(deleteBtn);

      // Pressing Enter while the submenu has no active item must NOT trigger Delete Station.
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      document.dispatchEvent(enterEvent);
      expect(enterEvent.defaultPrevented).toBe(true);
      expect(openDialog).not.toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('ignores scroll-induced mouseEnter over another row after keyboard navigation until the pointer moves', () => {
    openJunctionMenu();
    fireEvent.keyDown(document, { key: 'End' });
    // Simulate a row scrolling underneath a stationary cursor.
    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Edit Station' }));
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(openDialog).toHaveBeenCalledWith('confirm-delete', {
      type: 'station',
      stationRef: { line_id: 1, station_index: 2 },
    });
  });

  it('activates the last action (Delete Station) directly via End + Enter', () => {
    openJunctionMenu();
    fireEvent.keyDown(document, { key: 'End' });
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(openDialog).toHaveBeenCalledWith('confirm-delete', {
      type: 'station',
      stationRef: { line_id: 1, station_index: 2 },
    });
  });

  it('traverses nested Combine Lines submenus via ArrowRight/ArrowLeft and closes one level per Escape', async () => {
    const pairs = [
      candidate(2, 1),
      candidate(3, 1),
      candidate(4, 1),
      candidate(5, 1),
      candidate(3, 2),
    ];
    queryCombineCandidates.mockResolvedValue(pairs);
    openJunctionMenu();
    await act(async () => {
      await Promise.resolve();
    });

    // Move to the Combine Lines... row via mouseEnter + ArrowRight
    const combineBtn = screen.getByRole('button', { name: 'Combine Lines...' });
    fireEvent.mouseEnter(combineBtn);
    expect(screen.getByTestId('context-menu-submenu')).toBeInTheDocument();

    // ArrowDown into level-1 submenu, ArrowRight into level-2 submenu
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('context-menu-subitem-0'));
    fireEvent.keyDown(document, { key: 'ArrowRight' });
    expect(screen.getByTestId('context-menu-submenu-2')).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId('context-menu-subitem-2-0'));

    // First Escape closes only level-2 submenu and returns focus to level-1 parent
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('context-menu-submenu-2')).toBeNull();
    expect(screen.getByTestId('context-menu-submenu')).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByTestId('context-menu-subitem-0'));
    expect(closeDialog).not.toHaveBeenCalled();

    // ArrowLeft closes level-1 submenu and returns focus to Combine Lines...
    fireEvent.keyDown(document, { key: 'ArrowLeft' });
    expect(screen.queryByTestId('context-menu-submenu')).toBeNull();
    expect(document.activeElement).toBe(combineBtn);
    expect(closeDialog).not.toHaveBeenCalled();

    // Escape at top level closes the context menu
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(closeDialog).toHaveBeenCalledTimes(1);
  });

  it('shows only one explanation per disabled row in read-only closure-adjusted view (no native title or competing hint)', () => {
    geometryMode = 'closureAdjusted';
    openJunctionMenu();

    // Combine query must not run while read-only.
    expect(queryCombineCandidates).not.toHaveBeenCalled();

    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThan(5);
    for (const button of buttons) {
      expect(button.getAttribute('aria-disabled')).toBe('true');
      // Never emit a native `title` alongside `DisabledReason`.
      expect(button.getAttribute('title')).toBeNull();
    }

    // Combine Lines... carries no competing inline hint under read-only gating.
    const combineBtn = screen.getByRole('button', { name: 'Combine Lines...' });
    expect(screen.queryByTestId(`${combineBtn.getAttribute('data-testid')}-hint`)).toBeNull();

    // Keyboard navigation still reaches first and last rows and reports the blocked notice on Enter.
    fireEvent.keyDown(document, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Delete Station' }));
    fireEvent.keyDown(document, { key: 'Enter' });
    expect(showToast).toHaveBeenCalledWith('map.readOnlyPill.resumeRawTitle', 'edit-disabled', 'warning');
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('MenuRow defensively strips native title whenever disabled reason is provided', () => {
    render(
      <MenuRow
        label="Combine Lines..."
        title="Competing native tooltip"
        reason="Read-only view"
        disabled
        showIcons={false}
        data-testid="guarded-row"
      />,
    );
    const button = screen.getByTestId('guarded-row');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.getAttribute('title')).toBeNull();
  });
});

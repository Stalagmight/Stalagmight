/**
 * The dock scrolls to a line hovered elsewhere, but only for a pointer that is
 * moving (#920). When a dialog closes, or the arrow keys scroll the Data
 * table, some row slides under a pointer at rest; following that "hover" took
 * the line just selected out of view again, sometimes for good.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const scrollToIndex = vi.hoisted(() => vi.fn());
// One object for the panel's life, as the real hook gives: its effects depend on it.
vi.mock('@tanstack/react-virtual', () => {
  let count = 0;
  const virtualizer = {
    measurementsCache: [],
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 40, size: 40 })),
    getTotalSize: () => count * 40,
    scrollToIndex,
    measureElement: () => {},
  };
  return {
    useVirtualizer: (opts: { count: number }) => {
      count = opts.count;
      return virtualizer;
    },
  };
});
vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn().mockResolvedValue(undefined), getErrorMessage: String }));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import type { Line } from '../../../types/ipc/Line';
import SectionsPanel from '../SectionsPanel';

const lines = Array.from({ length: 5 }, (_, id) => ({ id, name: `L${id}`, color: '#111111', shots: [] })) as unknown as Line[];
/** Past the panel's hover debounce. */
const settle = () => act(() => { vi.advanceTimersByTime(500); });
// jsdom has no PointerEvent coordinates.
const movePointer = (x: number, y: number) => act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y })); });
const hoverRowOf = (lineId: number | null) =>
  act(() => useUIStore.getState().setHoveredStation(lineId === null ? null : { line_id: lineId, station_index: 0 }));
const select = (lineId: number) =>
  act(() => useUIStore.getState().setSelection({ type: 'station', stationRef: { line_id: lineId, station_index: 0 } }));
const scrolledTo = () => scrollToIndex.mock.calls.map((c) => c[0] as number);

beforeEach(() => {
  vi.useFakeTimers();
  useProjectStore.setState({ project: { created_at: 'p1', lines, cave_sections: [] } as never, surveyData: null });
  useSpeleoStore.setState({ projectLinkKind: 'local' } as never);
  useUIStore.setState({
    appMode: 'data', geometryMode: 'measured', selection: null, multiSelection: [], hoveredLineId: null, hoveredShot: null, hoveredStation: null,
  });
  render(<SectionsPanel lines={lines} />);
  movePointer(400, 300);
  scrollToIndex.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('SectionsPanel hover follow', () => {
  it('stays on the line just selected while the pointer rests on another row', () => {
    select(4);
    hoverRowOf(1);
    settle();
    expect(scrolledTo()).toEqual([4]);
    // The browser repeats the last position when only the page moved under it.
    movePointer(400, 300);
    hoverRowOf(2);
    settle();
    expect(scrolledTo()).toEqual([4]);
  });

  it('follows again as soon as the pointer moves', () => {
    select(4);
    movePointer(401, 300);
    hoverRowOf(1);
    settle();
    expect(scrolledTo()).toEqual([4, 1]);
  });

  it('follows a hover when nothing was selected', () => {
    hoverRowOf(3);
    settle();
    expect(scrolledTo()).toEqual([3]);
  });
});

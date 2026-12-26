/**
 * Where the user ends up after New Line (#920). Coming back from Survey's map
 * the pane is still being laid out, so the framing waits for it - unless the
 * user has gone on to something else by then.
 *
 * `.tsx` so vitest runs it under jsdom.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { showNewLine } from '../showNewLine';
import { useDataWorkspaceStore } from '../store';
import { PANE_OPEN_SETTLE_MS } from '../useDataNavigation';

const ui = () => useUIStore.getState();
const data = () => useDataWorkspaceStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  useProjectStore.setState({ project: { lines: [{ id: 0, name: 'Main' }, { id: 7, name: 'New' }] } as never });
  useUIStore.setState({ appMode: 'survey', selection: null, requestZoomToLine: null, activeDialog: null });
  useDataWorkspaceStore.setState({ mapPaneOpen: true, addedLineId: null, activeRowKey: 'st:0:0', focusRequest: null });
});
afterEach(() => {
  vi.useRealTimers();
  useProjectStore.setState({ project: null });
});

describe('showNewLine', () => {
  it('returns to Data on the line, and frames it once the map pane has settled', () => {
    showNewLine(7, 'data');
    expect(ui().appMode).toBe('data');
    expect(ui().selection).toEqual({ type: 'station', stationRef: { line_id: 7, station_index: 0 } });
    expect(data()).toMatchObject({ addedLineId: 7, activeRowKey: 'st:7:0' });
    expect(ui().requestZoomToLine).toBeNull();
    vi.advanceTimersByTime(PANE_OPEN_SETTLE_MS);
    expect(ui().requestZoomToLine).toBe(7);
    expect(data().focusRequest).toMatchObject({ rowKey: 'st:7:0', takeFocus: true });
  });

  it('frames it at once when the map was not resized', () => {
    useUIStore.setState({ appMode: 'data' });
    showNewLine(7, 'data');
    expect(ui().requestZoomToLine).toBe(7);
  });

  it('works for line 0', () => {
    useUIStore.setState({ appMode: 'data' });
    showNewLine(0, 'data');
    expect(data().addedLineId).toBe(0);
    expect(ui().requestZoomToLine).toBe(0);
  });

  it('leaves the map alone when the user has moved on meanwhile', () => {
    showNewLine(7, 'data');
    ui().setSelection({ type: 'line', lineId: 0 });
    vi.advanceTimersByTime(PANE_OPEN_SETTLE_MS);
    expect(ui().requestZoomToLine).toBeNull();
  });

  it('does not pull the keyboard back into a Data the user has left', () => {
    showNewLine(7, 'data');
    ui().setAppMode('survey');
    vi.advanceTimersByTime(PANE_OPEN_SETTLE_MS);
    expect(data().focusRequest).toBeNull();
  });

  it('does nothing for a line that is not in the open project', () => {
    showNewLine(8, 'data');
    expect(ui().appMode).toBe('survey');
    expect(ui().selection).toBeNull();
    expect(data().addedLineId).toBeNull();
  });
});

/**
 * Delete Shot(s): both results drawn and worded before anything is picked, a
 * safe first key, and nothing deleted on facts that are missing or stale.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import type { DeleteShotImpact } from '../../../types/commands';
import DeleteShotsDialog from '../DeleteShotsDialog';
import { LINES, MAIN, NORTH, SHIFT, SPLIT, STATIONS, outcome, ref, shot } from '../deleteShots/__tests__/fixtures';
import { pillKinds, said } from './proseSentence';

const initial = { ui: useUIStore.getState(), speleo: useSpeleoStore.getState(), project: useProjectStore.getState() };
const actions = {
  deleteShot: vi.fn(),
  deleteShotAndSplit: vi.fn(),
  deleteShotRangeShift: vi.fn(),
  deleteShotRangeSplit: vi.fn(),
};
const ui = { closeDialog: vi.fn(), clearSelection: vi.fn(), setSelection: vi.fn() };

const both = (over: Partial<DeleteShotImpact> = {}): DeleteShotImpact => ({
  shift: SHIFT, split: SPLIT, shift_blocked: false, shift_blocked_reasons: [], ...over,
});
const project = (modified_at = '2026-01-01T00:00:00Z', lines: unknown = LINES) => ({
  created_at: '2026-01-01T00:00:00Z', modified_at, lines, station_merges: [],
});
/** Open the dialog on `dialogData` (by default the shot M2 -> M3). */
const open = (dialogData: Record<string, unknown> = { lineId: MAIN, shotId: 32 }) => {
  useUIStore.setState({ dialogData, activeDialog: 'startShotId' in dialogData ? 'bulk-delete' : 'delete-shot-choice' } as never);
  return render(<DeleteShotsDialog />);
};
/** The dialog once the preview answered. */
const loaded = async (impact: unknown, dialogData?: Record<string, unknown>) => {
  invokeIpc.mockResolvedValue(impact);
  const view = open(dialogData);
  await waitFor(() => expect(screen.queryByTestId('delete-shots-loading')).toBeNull());
  return view;
};
const confirmButton = () => screen.getByTestId('delete-shots-confirm');
const radio = (way: 'split' | 'shift') => screen.getByTestId(`delete-shots-choice-${way}`);
const rowsText = (way: 'split' | 'shift') => said(screen.getByTestId(`delete-shots-rows-${way}`));
const press = (key: string, target: Element = document.activeElement ?? document.body) => fireEvent.keyDown(target, { key });

interface Deferred { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }
const deferred = (): Deferred => {
  let resolve!: Deferred['resolve'];
  let reject!: Deferred['reject'];
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom lays nothing out, and the dialog focuses only what has a layout.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  invokeIpc.mockReset();
  for (const action of Object.values(actions)) action.mockResolvedValue({ success: true });
  useSpeleoStore.setState({ projectLinkKind: 'local', link: null } as never);
  useProjectStore.setState({
    project: project(), fileReadOnlyReason: null, surveyData: null, stations: STATIONS, isShotFrozen: () => false, ...actions,
  } as never);
  useUIStore.setState({ appMode: 'survey', geometryMode: 'measured', syntacticLevel: 'full', ...ui } as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  useUIStore.setState(initial.ui, true);
  useSpeleoStore.setState(initial.speleo, true);
  useProjectStore.setState(initial.project, true);
});

describe('a shot in the middle of a line', () => {
  it('names the shot, draws both results and says what each does', async () => {
    await loaded(both());
    const lead = screen.getByTestId('delete-shots-lead');
    expect(pillKinds(lead)).toEqual(['shot']);
    expect(said(lead)).toBe(
      'Shot Main Line: M2 → M3 (10.0 m, azimuth 90.0) is in the middle of the line. Choose what happens to the stations after it.',
    );
    expect(screen.getByTestId('delete-shots-drawing-split')).toBeInTheDocument();
    expect(screen.getByTestId('delete-shots-drawing-shift')).toBeInTheDocument();
    expect(rowsText('split')).toContain('Stations M3 to M6Stay where they are');
    expect(rowsText('split')).toContain('North branchStays connected at M3');
    expect(rowsText('split')).toContain('Main Line A (20.0 m), Main Line B (30.0 m)');
    expect(rowsText('shift')).toContain('Stations M4 to M6Move 10.0 m west');
    expect(rowsText('shift')).toContain('North branchNo longer connected at M3');
    expect(rowsText('shift')).toContain('Main Line (50.0 m), without station M3');
    // A screen reader hears the rows with the choice they belong to.
    expect(radio('shift')).toHaveAccessibleName('Close the gap');
    expect(radio('shift')).toHaveAccessibleDescription(expect.stringContaining('Move 10.0 m west'));
  });

  it('picks nothing at first and starts on Cancel, so Delete then Enter deletes nothing', async () => {
    await loaded(both());
    await waitFor(() => expect(screen.getByTestId('delete-shots-cancel')).toHaveFocus());
    expect(radio('split')).not.toBeChecked();
    expect(radio('shift')).not.toBeChecked();
    expect(confirmButton()).toBeDisabled();
    expect(confirmButton()).toHaveTextContent('Delete Shot');
    expect(confirmButton()).toHaveAttribute('title', 'Choose what happens to the stations first.');
    fireEvent.click(confirmButton());
    expect(actions.deleteShot).not.toHaveBeenCalled();
  });

  it('G then Enter closes the gap', async () => {
    await loaded(both());
    press('g', screen.getByTestId('delete-shots-cancel'));
    expect(radio('shift')).toBeChecked();
    expect(radio('shift')).toHaveFocus();
    expect(confirmButton()).toHaveTextContent('Delete and Close Gap');
    press('Enter');
    await waitFor(() => expect(ui.closeDialog).toHaveBeenCalledTimes(1));
    expect(actions.deleteShot).toHaveBeenCalledWith(MAIN, 32);
    expect(ui.clearSelection).toHaveBeenCalled();
  });

  it('S then Enter splits, under the names filled in', async () => {
    await loaded(both());
    expect(screen.queryByTestId('split-name-a')).toBeNull();
    press('s', screen.getByTestId('delete-shots-cancel'));
    expect(screen.getByTestId('split-name-a')).toHaveValue('Main Line A');
    expect(screen.getByLabelText('First line, up to station M2')).toHaveValue('Main Line A');
    expect(screen.getByLabelText('Second line, from station M3')).toHaveValue('Main Line B');
    press('Enter');
    await waitFor(() => expect(ui.closeDialog).toHaveBeenCalledTimes(1));
    expect(actions.deleteShotAndSplit).toHaveBeenCalledWith(MAIN, 32, 'Main Line A', 'Main Line B');
    // The first half keeps the line.
    expect(ui.setSelection).toHaveBeenCalledWith({ type: 'line', lineId: MAIN });
  });

  it('leaves the selection to the table when splitting from Data', async () => {
    useUIStore.setState({ appMode: 'data' } as never);
    await loaded(both());
    press('s', screen.getByTestId('delete-shots-cancel'));
    press('Enter');
    await waitFor(() => expect(ui.closeDialog).toHaveBeenCalledTimes(1));
    expect(ui.setSelection).not.toHaveBeenCalled();
  });

  it('letters typed in a name field are text, Enter there confirms, and the rows follow the names', async () => {
    await loaded(both());
    fireEvent.click(screen.getByTestId('delete-shots-card-split'));
    const nameA = screen.getByTestId('split-name-a');
    nameA.focus();
    press('g', nameA);
    expect(radio('split')).toBeChecked();
    fireEvent.change(nameA, { target: { value: 'Upstream' } });
    expect(rowsText('split')).toContain('Upstream (20.0 m), Main Line B (30.0 m)');
    fireEvent.change(nameA, { target: { value: 'North branch' } });
    expect(confirmButton()).toBeDisabled();
    press('Enter', nameA);
    expect(actions.deleteShotAndSplit).not.toHaveBeenCalled();
    fireEvent.change(nameA, { target: { value: 'Upstream' } });
    press('Enter', nameA);
    await waitFor(() => expect(actions.deleteShotAndSplit).toHaveBeenCalledWith(MAIN, 32, 'Upstream', 'Main Line B'));
  });

  it('ignores a held key and a shortcut with a modifier', async () => {
    await loaded(both());
    const cancel = screen.getByTestId('delete-shots-cancel');
    fireEvent.keyDown(cancel, { key: 's', ctrlKey: true });
    expect(radio('split')).not.toBeChecked();
    press('g', cancel);
    fireEvent.keyDown(radio('shift'), { key: 'Enter', repeat: true });
    expect(actions.deleteShot).not.toHaveBeenCalled();
  });

  it('opens with the way picked elsewhere (Edit Line), still on Cancel', async () => {
    await loaded(both(), { lineId: MAIN, shotId: 32, choice: 'split' });
    expect(radio('split')).toBeChecked();
    await waitFor(() => expect(screen.getByTestId('delete-shots-cancel')).toHaveFocus());
  });

  it('turns closing the gap off with the reason when it is refused, in place of its sketch', async () => {
    const { shift: _, ...rest } = both({ shift_blocked: true, shift_blocked_reasons: ['This shot is part of a loop.'] });
    await loaded(rest);
    expect(radio('shift')).toBeDisabled();
    expect(screen.getByTestId('delete-shots-unavailable-shift')).toHaveTextContent('Not available here.This shot is part of a loop.');
    expect(screen.queryByTestId('delete-shots-drawing-shift')).toBeNull();
    press('g', screen.getByTestId('delete-shots-cancel'));
    fireEvent.click(screen.getByTestId('delete-shots-card-shift'));
    expect(radio('shift')).not.toBeChecked();
    press('s', screen.getByTestId('delete-shots-cancel'));
    expect(confirmButton()).toBeEnabled();
  });

  it('keeps the dialog and says why when the backend refuses, or the call fails', async () => {
    await loaded(both());
    press('g', screen.getByTestId('delete-shots-cancel'));
    actions.deleteShot.mockResolvedValueOnce({ success: false, error: 'Cannot delete a frozen shot.' });
    fireEvent.click(confirmButton());
    expect(await screen.findByTestId('delete-shots-error')).toHaveTextContent('Cannot delete a frozen shot.');
    expect(ui.closeDialog).not.toHaveBeenCalled();
    expect(ui.clearSelection).not.toHaveBeenCalled();
    await waitFor(() => expect(confirmButton()).toBeEnabled());
    actions.deleteShot.mockRejectedValueOnce(new Error('IPC channel closed'));
    fireEvent.click(confirmButton());
    await waitFor(() => expect(screen.getByTestId('delete-shots-error')).toHaveTextContent('IPC channel closed'));
  });
});

describe('a zero-length shot', () => {
  const lines = (over: Record<string, unknown> = {}) => LINES.map((l) =>
    l.id === MAIN ? { ...l, shots: l.shots.map((s) => (s.id === 32 ? shot(32, { length: 0, ...over }) : s)) } : l);
  const nothing = both({ shift: outcome({ removed_stations: [ref(MAIN, 3)] }) });

  it('has no choice to make when nothing else goes with it', async () => {
    useProjectStore.setState({ project: project(undefined, lines()) } as never);
    await loaded(nothing);
    expect(said(screen.getByTestId('delete-shots-lead'))).toBe(
      'Shot Main Line: M2 → M3 has a length of exactly 0 and no depth change, so deleting it moves nothing.',
    );
    expect(said(screen.getByTestId('delete-shots-zero'))).toBe(
      'Station M3 goes. Nothing else is connected to it. Main Line stays one line, and M4 follows M2.',
    );
    expect(screen.queryByTestId('delete-shots-card-split')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('delete-shots-cancel')).toHaveFocus());
    fireEvent.click(confirmButton());
    await waitFor(() => expect(actions.deleteShot).toHaveBeenCalledWith(MAIN, 32));
  });

  it('keeps the way picked in Edit Line, where the simplified delete would do the other one', async () => {
    useProjectStore.setState({ project: project(undefined, lines()) } as never);
    await loaded(nothing, { lineId: MAIN, shotId: 32, choice: 'split' });
    expect(radio('split')).toBeChecked();
    fireEvent.click(confirmButton());
    await waitFor(() => expect(actions.deleteShotAndSplit).toHaveBeenCalledWith(MAIN, 32, 'Main Line A', 'Main Line B'));
    expect(actions.deleteShot).not.toHaveBeenCalled();
  });

  it('claims nothing until the preview has answered', () => {
    useProjectStore.setState({ project: project(undefined, lines()) } as never);
    invokeIpc.mockReturnValue(new Promise(() => {}));
    open();
    expect(screen.queryByTestId('delete-shots-lead')).toBeNull();
    expect(screen.getByTestId('delete-shots-loading')).toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
  });

  it('keeps the full choice when its station has a connection', async () => {
    useProjectStore.setState({ project: project(undefined, lines()) } as never);
    await loaded(both({ shift: outcome({ removed_merges: [{ station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }] }) }));
    expect(screen.getByTestId('delete-shots-card-split')).toBeInTheDocument();
  });

  it('keeps the full choice for a short tie, and prints its length', async () => {
    useProjectStore.setState({ project: project(undefined, lines({ length: 0.04 })) } as never);
    await loaded(nothing);
    expect(said(screen.getByTestId('delete-shots-lead'))).toContain('(0.04 m, azimuth 90.0)');
    expect(screen.getByTestId('delete-shots-card-shift')).toBeInTheDocument();
  });
});

describe('a shot at an end of the line', () => {
  it('needs no choice: it names the shot and what is left', async () => {
    const { split: _, ...edge } = both({ shift: outcome({ removed_stations: [ref(MAIN, 0)], removed_comments: [ref(MAIN, 0)] }) });
    await loaded(edge, { lineId: MAIN, shotId: 30 });
    expect(said(screen.getByTestId('delete-shots-lead'))).toBe(
      'Shot Main Line: M0 → M1 (10.0 m, azimuth 90.0) is the first of its line.',
    );
    expect(rowsText('shift')).toBe(
      'Stations M1 to M6Stay where they areComment on M0RemovedLinesMain Line (50.0 m), without station M0',
    );
    expect(screen.queryByRole('radio')).toBeNull();
    await waitFor(() => expect(screen.getByTestId('delete-shots-cancel')).toHaveFocus());
    fireEvent.click(confirmButton());
    await waitFor(() => expect(actions.deleteShot).toHaveBeenCalledWith(MAIN, 30));
  });
});

describe('a range of shots', () => {
  const range = { lineId: MAIN, startShotId: 31, endShotId: 33 };
  const impact = {
    line_id: MAIN, start_pos: 1, end_pos: 3, kind: 'interior', blocking_datums: [], ...both({
      shift: outcome({ removed_stations: [2, 3, 4].map((i) => ref(MAIN, i)) }),
      split: outcome({ removed_stations: [2, 3].map((i) => ref(MAIN, i)) }),
    }),
  };

  it('asks the same question with the same cards', async () => {
    await loaded(impact, range);
    expect(invokeIpc).toHaveBeenCalledWith('preview_delete_shot_range', range, expect.anything());
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Delete Shots');
    const lead = screen.getByTestId('delete-shots-lead');
    expect(pillKinds(lead)).toEqual(['station', 'station', 'line']);
    expect(said(lead)).toBe(
      '3 shots, stations M1 to M4 of Main Line (30.0 m), are in the middle of the line. Choose what happens to the stations after them.',
    );
    expect(rowsText('split')).toContain('without stations M2 to M3');
    expect(rowsText('shift')).toContain('without stations M2 to M4');
    press('g', screen.getByTestId('delete-shots-cancel'));
    press('Enter');
    await waitFor(() => expect(actions.deleteShotRangeShift).toHaveBeenCalledWith(MAIN, 31, 33));
  });

  it('splits around the range', async () => {
    await loaded(impact, range);
    press('s', screen.getByTestId('delete-shots-cancel'));
    press('Enter');
    await waitFor(() => expect(actions.deleteShotRangeSplit).toHaveBeenCalledWith(MAIN, 31, 33, 'Main Line A', 'Main Line B'));
  });

  it('at an end of the line it says which zero datum is in the way', async () => {
    const { shift: _s, split: _p, ...rest } = impact;
    const blocked = { ...rest, kind: 'prefix', shift_blocked: true, shift_blocked_reasons: ['x'], blocking_datums: [ref(MAIN, 1)] };
    await loaded(blocked, { lineId: MAIN, startShotId: 30, endShotId: 31 });
    const box = screen.getByTestId('delete-shots-blocked');
    expect(pillKinds(box)).toEqual(['station']);
    expect(said(box)).toContain('Zero datum on M1.');
    expect(confirmButton()).toBeDisabled();
  });
});

describe('facts that are missing or stale', () => {
  it('waits for the preview, whatever is picked', async () => {
    const pending = deferred();
    invokeIpc.mockReturnValueOnce(pending.promise);
    open();
    expect(screen.getAllByTestId('delete-shots-loading')).toHaveLength(2);
    press('g', screen.getByTestId('delete-shots-cancel'));
    press('Enter');
    expect(actions.deleteShot).not.toHaveBeenCalled();
    await act(async () => pending.resolve(both()));
    expect(confirmButton()).toBeEnabled();
  });

  it('ignores a late answer about another shot, or an older state of the project', async () => {
    const [first, second, third] = [deferred(), deferred(), deferred()];
    invokeIpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    open();
    press('g', screen.getByTestId('delete-shots-cancel'));
    act(() => useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 33 } } as never));
    await act(async () => first.resolve(both()));
    expect(confirmButton()).toBeDisabled();
    act(() => useProjectStore.setState({ project: project('2026-01-01T00:05:00Z') } as never));
    await act(async () => second.reject(new Error('stale')));
    expect(screen.queryByTestId('delete-shots-check-failed')).toBeNull();
    expect(confirmButton()).toBeDisabled();
    await act(async () => third.resolve(both()));
    expect(confirmButton()).toBeEnabled();
  });

  it('deletes nothing when the preview failed, and recovers with Retry', async () => {
    invokeIpc.mockRejectedValueOnce(new Error('Backend preview timeout')).mockResolvedValueOnce(both());
    open();
    expect(await screen.findByTestId('delete-shots-check-failed')).toHaveTextContent('Backend preview timeout');
    expect(confirmButton()).toBeDisabled();
    fireEvent.click(screen.getByTestId('delete-shots-retry'));
    expect(await screen.findByTestId('delete-shots-drawing-split')).toBeInTheDocument();
    expect(screen.queryByTestId('delete-shots-check-failed')).toBeNull();
  });

  it('holds what it shows while the delete changes the project under it', async () => {
    const running = deferred();
    await loaded(both());
    press('g', screen.getByTestId('delete-shots-cancel'));
    const sketch = screen.getByTestId('delete-shots-drawing-shift').innerHTML;
    actions.deleteShot.mockImplementationOnce(() => {
      const without = LINES.map((l) => (l.id === MAIN ? { ...l, shots: l.shots.filter((s) => s.id !== 32) } : l));
      // The stations past the shot have moved up, too.
      const stations = STATIONS.map((s) => ({ ...s, coordinates: { ...s.coordinates, x: s.coordinates.x - 10 } }));
      useProjectStore.setState({ project: project('2026-01-01T00:10:00Z', without), stations } as never);
      return running.promise;
    });
    fireEvent.click(confirmButton());
    expect(invokeIpc).toHaveBeenCalledTimes(1);
    expect(said(screen.getByTestId('delete-shots-lead'))).toContain('M2 → M3');
    expect(screen.getByTestId('delete-shots-drawing-shift').innerHTML).toBe(sketch);
    expect(screen.queryByTestId('delete-shots-loading')).toBeNull();
    await act(async () => running.resolve({ success: true }));
    await waitFor(() => expect(ui.closeDialog).toHaveBeenCalledTimes(1));
    expect(invokeIpc).toHaveBeenCalledTimes(1);
  });

  it('leaves a dialog alone that took over while the delete ran', async () => {
    const running = deferred();
    await loaded(both());
    press('g', screen.getByTestId('delete-shots-cancel'));
    actions.deleteShot.mockReturnValueOnce(running.promise);
    fireEvent.click(confirmButton());
    useUIStore.setState({ dialogData: { other: true } } as never);
    await act(async () => running.resolve({ success: true }));
    expect(ui.closeDialog).not.toHaveBeenCalled();
  });

  it('says so when the shot is gone', () => {
    open({ lineId: MAIN, shotId: 999 });
    expect(screen.getByTestId('delete-shots-lead')).toHaveTextContent('This shot is no longer in the project.');
    expect(confirmButton()).toBeDisabled();
    expect(invokeIpc).not.toHaveBeenCalled();
  });
});

describe('read-only and locked', () => {
  it.each([
    ['the Closures Computed View', () => useUIStore.setState({ geometryMode: 'closureAdjusted' } as never)],
    ['Plan mode', () => useUIStore.setState({ appMode: 'plan' } as never)],
    ['a read-only file', () => useProjectStore.setState({ fileReadOnlyReason: 'newer' } as never)],
    ['a shot that got locked', () => useProjectStore.setState({ isShotFrozen: (_: number, i: number) => i === 2 } as never)],
  ])('%s turns the delete off, with the reason, while the dialog is open', async (_, block) => {
    await loaded(both());
    press('g', screen.getByTestId('delete-shots-cancel'));
    expect(confirmButton()).toBeEnabled();
    act(block);
    expect(screen.getByTestId('delete-shots-readonly')).not.toBeEmptyDOMElement();
    expect(confirmButton()).toBeDisabled();
    expect(radio('split')).toBeDisabled();
    fireEvent.click(confirmButton());
    fireEvent.click(screen.getByTestId('delete-shots-card-split'));
    expect(within(screen.getByTestId('delete-shots-dialog')).queryByTestId('split-name-a')).toBeNull();
    expect(actions.deleteShot).not.toHaveBeenCalled();
  });
});

/**
 * New Line's "Starts at" (#920), in the whole form: what each answer sends to
 * the backend, that nothing is joined or left unjoined without a word, and
 * where the user ends up. The map step itself is MapCanvas's; here
 * `startPlacementMode` is caught and played by hand.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore, type PlacementResult } from '../../../store/uiStore';
import { accessibleText } from '../../../test/accessibleText';
import type { ShotData } from '../../../types/project';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { LINES, STATIONS } from '../../DataWorkspace/__tests__/dataFixtures';
import { useDataWorkspaceStore } from '../../DataWorkspace/store';
import type { ShotDraft } from '../../SingleSystemView/dataTableDrafts';
import ImportDialog from '../ImportDialog';

const realUi = useUIStore.getState();
const realProject = useProjectStore.getState();
const createLine = vi.fn();
const createLineAndMerge = vi.fn();
const moveLine = vi.fn();
const NEW_ID = 9;

const shot = (depth_in: number): Partial<ShotData> => ({ length: 10, azimuth_in: 90, azimuth_out: 90, depth_in, depth_out: depth_in + 1 });
const draft = (key: number, data: Partial<ShotData>): ShotDraft => ({ key, anchor: 'end', data });
const project = (lines = LINES, sections: { id: number; name: string }[] = []) =>
  ({ lines, cave_sections: sections, loop_closures: [], zero_datums: [] }) as never;

/** The form with one shot typed in (starting at `depthIn`), the way it comes
 *  back from the map: the only way to seed rows without driving the grid. */
function open({ mode = 'data' as 'data' | 'survey', depthIn = 2, data = {} as Record<string, unknown>, form = {} as Record<string, unknown> } = {}) {
  useUIStore.setState({
    appMode: mode,
    activeDialog: 'import',
    dialogData: {
      ...data,
      savedFormState: {
        name: 'Traverse 51', people: { surveyors: [], explorers: [] }, date: '', color: '#123456',
        drafts: [draft(1, shot(depthIn)), draft(2, {})], nextKey: 3, ...form,
      },
    },
  });
  return render(<ImportDialog />);
}

const input = () => screen.getByTestId('line-start-input') as HTMLInputElement;
const create = () => screen.getByTestId('import-line-create');
const note = () => accessibleText(screen.getByTestId('line-start-note'));
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const key = (k: string, opts = {}) => fireEvent.keyDown(input(), { key: k, ...opts });
const ui = () => useUIStore.getState();

beforeEach(() => {
  vi.clearAllMocks();
  const added = { success: true, line_id: NEW_ID, line_ids: [], warnings: [], error: null };
  // The line is in the project by the time the command resolves (executeCommand).
  const land = async () => {
    const line = { ...LINES[1]!, id: NEW_ID, name: 'Traverse 51' };
    useProjectStore.setState((s) => ({ project: { ...s.project!, lines: [...s.project!.lines, line] } }));
    return added;
  };
  createLine.mockImplementation(land);
  createLineAndMerge.mockImplementation(land);
  useProjectStore.setState({
    project: project(), surveyData: surveyDataFromLegacy(LINES, STATIONS), stations: STATIONS, config: null,
    createLine, createLineAndMerge, moveLine,
  });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local', divergence: null });
  useUIStore.setState({ geometryMode: 'measured', placementMode: null, selection: null, mapViewportCenterProject: null, requestZoomToLine: null });
  useDataWorkspaceStore.setState({ addedLineId: null, activeRowKey: null, focusRequest: null, mapPaneOpen: false });
});
afterEach(() => {
  useUIStore.setState({ ...realUi, activeDialog: null, dialogData: {} });
  useProjectStore.setState({ ...realProject, project: null, surveyData: null, stations: [] });
});

describe('the first line', () => {
  beforeEach(() => useProjectStore.setState({ project: project([]), surveyData: null, stations: [] }));

  it.each(['data', 'survey'] as const)('is answered already in %s, and is created at the map center with no map step', async (mode) => {
    useUIStore.setState({ mapViewportCenterProject: { x: 12.3456, y: -7 } });
    open({ mode });
    expect(input()).toHaveValue('Map center');
    expect(screen.getByTestId('line-start-first-line')).toHaveTextContent('First line: nothing to join yet.');
    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(createLine).toHaveBeenCalledWith(expect.objectContaining({ name: 'Traverse 51' }), null, { x: 12.35, y: -7 });
    expect(ui().placementMode).toBeNull();
    expect(ui().appMode).toBe(mode);
  });

  it('says why it is answered beside the buttons when the Section picker takes the room', () => {
    useProjectStore.setState({ project: project([], [{ id: 5, name: 'Entrance' }]) });
    open();
    expect(screen.queryByTestId('line-start-first-line')).toBeNull();
    expect(note()).toContain('First line: nothing to join yet.');
  });

  it('can still be placed on the map', () => {
    open();
    fireEvent.mouseDown(screen.getByTestId('line-start-field'));
    fireEvent.click(screen.getByTestId('line-start-map'));
    expect(create()).toHaveTextContent('Place on map...');
  });
});

describe('a later line, from Data', () => {
  it('asks: Create waits for an answer and says so', () => {
    open();
    expect(input()).toHaveValue('');
    expect(create()).toBeDisabled();
    expect(screen.getByTestId('import-line-blocker')).toHaveTextContent('Choose where the line starts.');
  });

  it('joins the station typed and picked with the keyboard, in one command, and shows the line in Data', async () => {
    open();
    type('main 3');
    key('ArrowDown');
    key('Enter');
    expect(input()).toHaveValue('Main / 3');
    expect(note()).toContain('Joins station 0 to Main / 3.');
    expect(screen.getByTestId('line-start-depths')).toHaveTextContent('Depths agree: 2.0 m and 2.0 m.');
    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(createLineAndMerge).toHaveBeenCalledTimes(1);
    expect(createLineAndMerge).toHaveBeenCalledWith(expect.objectContaining({ name: 'Traverse 51' }), 0, { line_id: 1, station_index: 3 }, 'Move', null);
    expect(createLine).not.toHaveBeenCalled();
    expect(ui().appMode).toBe('data');
    expect(ui().selection).toEqual({ type: 'station', stationRef: { line_id: NEW_ID, station_index: 0 } });
    expect(useDataWorkspaceStore.getState()).toMatchObject({ addedLineId: NEW_ID, activeRowKey: `st:${NEW_ID}:0` });
    await waitFor(() =>
      expect(useDataWorkspaceStore.getState().focusRequest).toMatchObject({ rowKey: `st:${NEW_ID}:0`, takeFocus: true }),
    );
    expect(ui().requestZoomToLine).toBe(NEW_ID);
  });

  it('takes "main:3" with Enter, or on leaving the field, without the list', () => {
    open();
    type('main:3');
    key('Enter');
    expect(input()).toHaveValue('Main / 3');
    type('branch b / 1');
    fireEvent.blur(input());
    expect(input()).toHaveValue('Branch B / 1');
    expect(create()).toBeEnabled();
  });

  it('never keeps an answer the field no longer shows', () => {
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    expect(input()).toHaveValue('Main / 3');
    expect(create()).toBeEnabled();
    type('1');
    expect(create()).toBeDisabled();
    fireEvent.blur(input());
    expect(screen.getByTestId('line-start-problem')).toHaveTextContent('"1" could be several stations. Pick one from the list.');
    expect(create()).toBeDisabled();
    type('gallery');
    fireEvent.blur(input());
    expect(screen.getByTestId('line-start-problem')).toHaveTextContent('No station matches "gallery".');
  });

  it('Escape closes the list and puts the answer back, before it would close the form', () => {
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    type('zz');
    expect(screen.getByTestId('line-start-list')).toBeInTheDocument();
    key('Escape');
    expect(screen.queryByTestId('line-start-list')).toBeNull();
    expect(input()).toHaveValue('Main / 3');
    expect(ui().activeDialog).toBe('import');
    expect(screen.queryByTestId('dirty-dialog-discard')).toBeNull();
  });

  it('marks the stations at the first Depth In, and notes a difference without blocking', () => {
    open({ depthIn: 2 });
    type('main');
    expect(screen.getByTestId('line-start-station-13')).toHaveTextContent('same depth - 2.0 m');
    expect(screen.getByTestId('line-start-station-10')).toHaveTextContent('0.0 m deep');
    fireEvent.click(screen.getByTestId('line-start-station-10'));
    const depths = screen.getByTestId('line-start-depths');
    expect(depths).toHaveAttribute('data-agreement', 'apart');
    expect(depths).toHaveTextContent('Depths differ by 2.0 m: the station is at 0.0 m, the first Depth In is 2.0 m. Check that this is the right station.');
    expect(create()).toBeEnabled();
  });

  it('"Not joined" starts clear of the survey, so it does not look joined', async () => {
    // The map is centered on Main's station 1:3.
    useUIStore.setState({ mapViewportCenterProject: { x: 20, y: 8 } });
    open();
    fireEvent.mouseDown(screen.getByTestId('line-start-field'));
    fireEvent.click(screen.getByTestId('line-start-center'));
    expect(input()).toHaveValue('Not joined - near the map center');
    expect(note()).toBe('Joined to nothing. You can move or merge it later.');
    fireEvent.click(create());
    await waitFor(() => expect(createLine).toHaveBeenCalled());
    const at = createLine.mock.calls[0]![2] as { x: number; y: number };
    expect(Math.hypot(at.x - 20, at.y - 8)).toBeGreaterThanOrEqual(5);
  });

  it('forgets a station that is gone when the form comes back', () => {
    open({ form: { start: { kind: 'station', stationId: 4040 } } });
    expect(input()).toHaveValue('');
    expect(create()).toBeDisabled();
  });

  it('stays, with why, when the backend refuses', async () => {
    createLineAndMerge.mockResolvedValue({ success: false, error: 'The station is gone', line_ids: [], warnings: [] });
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.click(create());
    await waitFor(() => expect(screen.getByTestId('import-line-blocker')).toHaveTextContent('The station is gone'));
    expect(ui().activeDialog).toBe('import');
    expect(input()).toHaveValue('Main / 3');
    expect(create()).toBeEnabled();
    expect(ui().selection).toBeNull();
  });

  it('hands over to the SpeleoDB prompt when the write lock is gone, the form and its start kept', async () => {
    createLineAndMerge.mockImplementation(async () => {
      useSpeleoStore.setState({ divergence: 'reverify' });
      return { success: false, error: 'EDIT_REVERIFY_DIVERGED: lock lost', line_ids: [], warnings: [] };
    });
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBe('speleodb-divergence'));
    expect(ui().dialogData).toMatchObject({
      returnTo: { dialog: 'import', data: { savedFormState: { name: 'Traverse 51', start: { kind: 'station', stationId: 13 } } } },
    });
    expect(ui().selection).toBeNull();
  });

  it('says the shortcut on the button', () => {
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    expect(create()).toHaveAttribute('title', 'Create the line (Ctrl+Enter)');
  });

  it('sends one create however often it is asked, and cannot be closed meanwhile', async () => {
    let settle!: (v: unknown) => void;
    createLineAndMerge.mockImplementation(() => new Promise((r) => { settle = r; }));
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.click(create());
    expect(create()).toBeDisabled();
    expect(create()).toHaveTextContent('Creating...');
    fireEvent.click(create());
    expect(screen.getByTestId('import-line-cancel')).toBeDisabled();
    await act(async () => settle({ success: false, error: 'no', line_ids: [], warnings: [] }));
    expect(createLineAndMerge).toHaveBeenCalledTimes(1);
  });

  it('Ctrl+Enter creates from anywhere in the form', async () => {
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.keyDown(screen.getByTestId('line-name-input'), { key: 'Enter', ctrlKey: true });
    await waitFor(() => expect(createLineAndMerge).toHaveBeenCalledTimes(1));
  });

  describe('Ctrl+Enter takes in what is still being typed', () => {
    const station = { start: { kind: 'station', stationId: 13 } };
    const editor = () => screen.getByTestId('new-line-cell-editor') as HTMLTextAreaElement;
    const openCell = (id: string) => fireEvent.doubleClick(screen.getByTestId(id));
    const frames = () => act(async () => {
      for (let i = 0; i < 3; i++) await new Promise((r) => requestAnimationFrame(r));
    });
    const sent = () => createLineAndMerge.mock.calls[0]![0] as { shots: ShotData[] };

    it('a value in an open cell', async () => {
      open({ form: station });
      openCell('new-line-cell-0-length');
      expect(document.activeElement).toBe(editor());
      fireEvent.change(editor(), { target: { value: '15' } });
      fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(createLineAndMerge).toHaveBeenCalledTimes(1));
      expect(sent().shots.map((s) => s.length)).toEqual([15]);
    });

    it('a comment, with no line break added', async () => {
      open({ form: station });
      openCell('new-line-cell-0-comment');
      fireEvent.change(editor(), { target: { value: 'low arch' } });
      fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(createLineAndMerge).toHaveBeenCalledTimes(1));
      expect(sent().shots[0]!.comment).toBe('low arch');
    });

    it('but creates nothing on a value the column refuses, and leaves it open to fix', async () => {
      open({ form: station });
      openCell('new-line-cell-0-length');
      fireEvent.change(editor(), { target: { value: '1o5' } });
      fireEvent.keyDown(editor(), { key: 'Enter', ctrlKey: true });
      await frames();
      expect(createLineAndMerge).not.toHaveBeenCalled();
      expect(editor()).toHaveValue('1o5');
    });

    it('a surveyor', async () => {
      open({ form: station });
      const field = screen.getByTestId('import-line-surveyors-input');
      act(() => field.focus());
      fireEvent.change(field, { target: { value: 'Ann Diver' } });
      fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
      await waitFor(() => expect(createLineAndMerge).toHaveBeenCalledTimes(1));
      expect(sent().shots[0]!.credit?.surveyors).toEqual([{ name: 'Ann Diver' }]);
    });

    it('a station named outright, and not one that could be several', async () => {
      open();
      act(() => input().focus());
      type('1');
      key('Enter', { ctrlKey: true });
      await frames();
      expect(createLineAndMerge).not.toHaveBeenCalled();
      type('main:3');
      key('Enter', { ctrlKey: true });
      await waitFor(() => expect(createLineAndMerge).toHaveBeenCalledTimes(1));
      expect(createLineAndMerge.mock.calls[0]![2]).toEqual({ line_id: 1, station_index: 3 });
    });

    it('is not for the "Unsaved Changes" question', async () => {
      open({ form: station });
      fireEvent.click(screen.getByTestId('import-line-dialog-close'));
      const discard = screen.getByTestId('dirty-dialog-discard');
      fireEvent.keyDown(discard, { key: 'Enter', ctrlKey: true });
      await frames();
      expect(createLineAndMerge).not.toHaveBeenCalled();
    });
  });

  it('reads the first Depth In past a blank first row, which is not created', () => {
    open({ form: { start: { kind: 'station', stationId: 13 }, drafts: [draft(1, {}), draft(2, shot(2)), draft(3, {})], nextKey: 4 } });
    expect(screen.getByTestId('line-start-depths')).toHaveTextContent('Depths agree: 2.0 m and 2.0 m.');
  });

  it('asks again once another copy of the project was loaded, where the ID can be another station', () => {
    useProjectStore.setState({ projectOpenGeneration: 7 });
    open({ form: { start: { kind: 'station', stationId: 13 }, startGeneration: 7 } });
    expect(input()).toHaveValue('Main / 3');
    act(() => useProjectStore.setState({ projectOpenGeneration: 8 }));
    expect(input()).toHaveValue('');
    expect(create()).toBeDisabled();
    // The shots stay.
    expect(screen.getByTestId('new-line-cell-0-length')).toHaveTextContent('10');
  });

  it('shows nothing when the project was switched while the line was being created', async () => {
    createLineAndMerge.mockImplementation(async () => {
      // The next project has a line with the same id.
      useProjectStore.setState((s) => ({
        projectOpenGeneration: s.projectOpenGeneration + 1,
        project: { ...project([{ ...LINES[0]!, id: NEW_ID }]) as object, created_at: 'other' } as never,
      }));
      return { success: true, line_id: NEW_ID, line_ids: [], warnings: [], error: null };
    });
    open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(ui().selection).toBeNull();
    expect(useDataWorkspaceStore.getState().addedLineId).toBeNull();
  });

  it('says a refusal in a toast when another dialog has taken the form away', async () => {
    let settle!: (v: unknown) => void;
    createLineAndMerge.mockImplementation(() => new Promise((r) => { settle = r; }));
    const view = open({ form: { start: { kind: 'station', stationId: 13 } } });
    fireEvent.click(create());
    view.unmount();
    act(() => useUIStore.setState({ activeDialog: 'unsaved-changes', toasts: [] }));
    await act(async () => settle({ success: false, error: 'The station is gone', line_ids: [], warnings: [] }));
    expect(ui().toasts.map((x) => x.message)).toEqual(['The station is gone']);
    expect(ui().activeDialog).toBe('unsaved-changes');
  });

  it('Ctrl+Enter does nothing while the form is not ready', async () => {
    open();
    fireEvent.keyDown(screen.getByTestId('line-name-input'), { key: 'Enter', ctrlKey: true });
    await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
    expect(createLine).not.toHaveBeenCalled();
    expect(createLineAndMerge).not.toHaveBeenCalled();
  });
});

describe('Choose on the map...', () => {
  const place = async (result: Partial<PlacementResult>) => {
    const placement = ui().placementMode!;
    await act(async () => {
      await placement.onComplete?.({ position: { x: 0, y: 0, z: 0 }, snappedToStation: null, ...result });
    });
  };

  it('announces the map step and the way back, then goes there', () => {
    open({ form: { start: { kind: 'map' } } });
    expect(create()).toHaveTextContent('Place on map...');
    expect(note()).toBe('Next: click where it starts on the map. Then you come back to Data.');
    fireEvent.click(create());
    expect(ui().activeDialog).toBeNull();
    expect(ui().appMode).toBe('survey');
    expect(ui().placementMode).toMatchObject({ purpose: 'new-line', lineData: { name: 'Traverse 51' } });
  });

  it('Escape comes back to the same form over Data', () => {
    open({ form: { start: { kind: 'map' }, caveSectionId: null } });
    fireEvent.click(create());
    act(() => ui().placementMode!.onCancel!());
    expect(ui().appMode).toBe('data');
    expect(ui().activeDialog).toBe('import');
    expect(ui().dialogData).toMatchObject({
      savedFormState: { name: 'Traverse 51', drafts: [{ data: shot(2) }, { data: {} }], start: { kind: 'map' } },
    });
    expect(createLine).not.toHaveBeenCalled();
  });

  it('a drop on open space is one create at that point, and Data shows the line', async () => {
    open({ form: { start: { kind: 'map' } } });
    fireEvent.click(create());
    await place({ position: { x: 40.5, y: -3, z: 0 } });
    expect(createLine).toHaveBeenCalledWith(expect.objectContaining({ name: 'Traverse 51' }), null, { x: 40.5, y: -3, z: 0 });
    expect(moveLine).not.toHaveBeenCalled();
    expect(ui().appMode).toBe('data');
    expect(useDataWorkspaceStore.getState().addedLineId).toBe(NEW_ID);
  });

  it('a snap joins that station', async () => {
    open({ form: { start: { kind: 'map' } } });
    fireEvent.click(create());
    await place({ snappedToStation: { line_id: 1, station_index: 4 } });
    expect(createLineAndMerge).toHaveBeenCalledWith(expect.anything(), 0, { line_id: 1, station_index: 4 }, 'Move', null);
    expect(ui().appMode).toBe('data');
  });

  it('a refused drop brings the form back over Data, with why', async () => {
    createLine.mockResolvedValue({ success: false, error: 'No room', line_ids: [], warnings: [] });
    open({ form: { start: { kind: 'map' } } });
    fireEvent.click(create());
    await place({});
    expect(ui().appMode).toBe('data');
    expect(ui().activeDialog).toBe('import');
    expect(ui().dialogData).toMatchObject({ submitError: 'No room', savedFormState: { name: 'Traverse 51' } });
  });

  it('creates nothing once the project has become read-only', async () => {
    open({ form: { start: { kind: 'map' } } });
    fireEvent.click(create());
    useSpeleoStore.setState({ projectLinkKind: 'unknown' });
    await place({});
    expect(createLine).not.toHaveBeenCalled();
    expect(ui().dialogData).toMatchObject({ submitError: expect.stringContaining('Editing is disabled') });
  });
});

describe('from Survey', () => {
  it('leaves Starts at unanswered initially, then supports deferred map placement and stays in Survey', async () => {
    open({ mode: 'survey' });
    expect(input()).toHaveValue('');
    expect(create()).toBeDisabled();
    expect(screen.getByTestId('import-line-blocker')).toHaveTextContent('Choose where the line starts.');

    fireEvent.mouseDown(screen.getByTestId('line-start-field'));
    fireEvent.click(screen.getByTestId('line-start-map'));
    expect(input()).toHaveValue('Place line on map after entering shots...');
    expect(create()).toHaveTextContent('Place on map...');
    expect(note()).toBe('Next: click where it starts on the map.');
    fireEvent.click(create());
    await act(async () => {
      await ui().placementMode!.onComplete!({ position: { x: 1, y: 2, z: 0 }, snappedToStation: null });
    });
    expect(createLine).toHaveBeenCalledTimes(1);
    expect(ui().appMode).toBe('survey');
    expect(ui().requestZoomToLine).toBeNull();
    expect(useDataWorkspaceStore.getState().addedLineId).toBeNull();
  });

  it('shows a line joined by name on the map, still in Survey', async () => {
    open({ mode: 'survey' });
    type('main / 3');
    key('Enter');
    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(ui().appMode).toBe('survey');
    expect(ui().selection).toEqual({ type: 'line', lineId: NEW_ID });
    expect(ui().requestZoomToLine).toBe(NEW_ID);
    expect(useDataWorkspaceStore.getState().addedLineId).toBeNull();
  });
});

describe('Pick start on map now', () => {
  const pickResult = async (result: Partial<PlacementResult>) => {
    const placement = ui().placementMode!;
    await act(async () => {
      await placement.onComplete?.({ position: { x: 0, y: 0, z: 0 }, snappedToStation: null, ...result });
    });
  };

  it('picks a station immediately with zero shots or half-typed rows and preserves drafts on reopen', async () => {
    // Open with one incomplete shot (missing azimuth/depths) and unanswered start.
    const view = open({
      mode: 'survey',
      form: {
        drafts: [draft(1, { length: 12 }), draft(2, {})],
        nextKey: 3,
      },
    });
    expect(create()).toBeDisabled();

    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(ui().activeDialog).toBeNull();
    expect(ui().placementMode).toMatchObject({
      purpose: 'pick-start',
      lineData: { name: 'Traverse 51', shots: [] },
    });

    // Snap to Branch B station 0, which shares canonical station Main / 2 (#12).
    await pickResult({ snappedToStation: { line_id: 2, station_index: 0 }, position: { x: 10, y: 0, z: 0 } });
    expect(ui().activeDialog).toBe('import');
    expect(ui().appMode).toBe('survey');

    // Re-render the reopened dialog with the stored dialogData.
    view.unmount();
    render(<ImportDialog />);
    expect(input()).toHaveValue('Main / 2');
    expect(screen.getByTestId('new-line-cell-0-length')).toHaveTextContent('12');
    expect(createLine).not.toHaveBeenCalled();
    expect(createLineAndMerge).not.toHaveBeenCalled();
  });

  it('picks a free point on the map via the dropdown option and creates the line at those coordinates', async () => {
    const view = open({ mode: 'survey' });
    fireEvent.mouseDown(screen.getByTestId('line-start-field'));
    fireEvent.click(screen.getByTestId('line-start-pick-map-option'));
    expect(ui().placementMode).toMatchObject({ purpose: 'pick-start' });

    await pickResult({ position: { x: 42.5, y: -13.25, z: 0 }, snappedToStation: null });
    view.unmount();
    render(<ImportDialog />);
    expect(input()).toHaveValue('Map point (42.50, -13.25 m)');
    expect(note()).toBe('Starts at (42.50, -13.25 m), joined to nothing. You can move or merge it later.');

    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(createLine).toHaveBeenCalledWith(expect.objectContaining({ name: 'Traverse 51' }), null, { x: 42.5, y: -13.25 });
    expect(createLineAndMerge).not.toHaveBeenCalled();
  });

  it('clears a picked map point if another copy of the project is loaded', () => {
    useProjectStore.setState({ projectOpenGeneration: 7 });
    open({
      mode: 'survey',
      form: { start: { kind: 'point', position: { x: 10, y: 20 } }, startGeneration: 7 },
    });
    expect(input()).toHaveValue('Map point (10.00, 20.00 m)');
    expect(create()).toBeEnabled();
    act(() => useProjectStore.setState({ projectOpenGeneration: 8 }));
    expect(input()).toHaveValue('');
    expect(create()).toBeDisabled();
  });

  it('Escape during pick restores the previous start and drafts intact', () => {
    const view = open({
      mode: 'survey',
      form: {
        start: { kind: 'station', stationId: 13 },
        drafts: [draft(1, { length: 7 }), draft(2, {})],
        nextKey: 3,
      },
    });
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(ui().placementMode).toMatchObject({ purpose: 'pick-start' });

    act(() => ui().placementMode!.onCancel!());
    expect(ui().activeDialog).toBe('import');

    view.unmount();
    render(<ImportDialog />);
    expect(input()).toHaveValue('Main / 3');
    expect(screen.getByTestId('new-line-cell-0-length')).toHaveTextContent('7');
  });

  it('preserves initialName and initialPeople dirty-state baselines across map-pick round-trips', async () => {
    useUIStore.setState({
      appMode: 'survey',
      activeDialog: 'import',
      dialogData: {},
      lastUsedCredit: { surveyors: [{ name: 'Ann Diver' }], explorers: [] },
    });
    const view = render(<ImportDialog />);
    // Edit only the name (shots stay completely blank).
    fireEvent.change(screen.getByTestId('line-name-input'), { target: { value: 'Custom Passage' } });

    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    await pickResult({ snappedToStation: { line_id: 1, station_index: 3 }, position: { x: 20, y: 8, z: 0 } });

    view.unmount();
    const reopened = render(<ImportDialog />);
    expect(screen.getByTestId('line-name-input')).toHaveValue('Custom Passage');
    expect(input()).toHaveValue('Main / 3');
    // Closing must still prompt Unsaved Changes because name differs from original default.
    fireEvent.click(screen.getByTestId('import-line-dialog-close'));
    expect(screen.getByTestId('dirty-dialog-discard')).toBeInTheDocument();
    reopened.unmount();

    // Same for editing only people.
    useUIStore.setState({
      appMode: 'survey',
      activeDialog: 'import',
      dialogData: {},
      lastUsedCredit: { surveyors: [], explorers: [] },
    });
    const view2 = render(<ImportDialog />);
    const surveyorsInput = screen.getByTestId('import-line-surveyors-input');
    fireEvent.change(surveyorsInput, { target: { value: 'Bo Lead' } });
    fireEvent.keyDown(surveyorsInput, { key: 'Enter' });

    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    act(() => ui().placementMode!.onCancel!());

    view2.unmount();
    render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('import-line-dialog-close'));
    expect(screen.getByTestId('dirty-dialog-discard')).toBeInTheDocument();
  });

  it('switches from Data to Survey for picking and returns cleanly to Data with the chosen start', async () => {
    const view = open({ mode: 'data', form: { drafts: [draft(1, {})], nextKey: 2 } });
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(ui().appMode).toBe('survey');
    expect(ui().placementMode).toMatchObject({ purpose: 'pick-start' });

    await pickResult({ snappedToStation: { line_id: 1, station_index: 3 }, position: { x: 20, y: 8, z: 0 } });
    expect(ui().appMode).toBe('data');
    expect(ui().activeDialog).toBe('import');

    view.unmount();
    const reopened = render(<ImportDialog />);
    expect(input()).toHaveValue('Main / 3');

    // Escape from Data also returns cleanly to Data with Main / 3 restored.
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(ui().appMode).toBe('survey');
    act(() => ui().placementMode!.onCancel!());
    expect(ui().appMode).toBe('data');
    expect(ui().activeDialog).toBe('import');
    reopened.unmount();
    render(<ImportDialog />);
    expect(input()).toHaveValue('Main / 3');
  });

  it('joins the exact physical node clicked on a loop-closure end rather than its kept end', async () => {
    // 3:3 is a loop-closure end displaying Main / 4 (#14) at physical node #33 (depth 4.5 m),
    // distinct from 1:4 (#14 at depth 2.0 m).
    const view = open({ mode: 'survey', depthIn: 4.5 });
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    await pickResult({ snappedToStation: { line_id: 3, station_index: 3 }, position: { x: 47, y: 0, z: 0 } });

    view.unmount();
    render(<ImportDialog />);
    expect(input()).toHaveValue('Main / 4 (loop end on Downstream sump 1A)');
    expect(screen.getByTestId('line-start-field')).toHaveTextContent('#14');
    expect(screen.getByTestId('line-start-depths')).toHaveTextContent('Depths agree: 4.5 m and 4.5 m.');

    fireEvent.click(create());
    await waitFor(() => expect(ui().activeDialog).toBeNull());
    expect(createLineAndMerge).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Traverse 51' }),
      0,
      { line_id: 3, station_index: 3 },
      'Move',
      null,
    );
  });

  it('does not silently downgrade an unresolvable snapped station to a free point', async () => {
    useUIStore.setState({ toasts: [] });
    const view = open({
      mode: 'survey',
      form: { start: { kind: 'station', stationId: 13 } },
    });
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    await pickResult({ snappedToStation: { line_id: 999, station_index: 0 }, position: { x: 15, y: 25, z: 0 } });

    expect(ui().activeDialog).toBe('import');
    expect(ui().toasts.map((toast) => toast.message)).toContain(
      'That station is no longer available. Pick another start.',
    );
    view.unmount();
    render(<ImportDialog />);
    // Restores the prior station rather than silently turning the snap into a detached point.
    expect(input()).toHaveValue('Main / 3');
    expect(screen.getByTestId('import-line-blocker')).toHaveTextContent(
      'That station is no longer available. Pick another start.',
    );
  });

  it('counts a newly picked station or point as dirty, while a clean cancelled pick stays clean', async () => {
    // Clean form -> pick on map -> Escape -> still clean (closes with no prompt).
    useUIStore.setState({ appMode: 'survey', activeDialog: 'import', dialogData: {} });
    const cleanView = render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    act(() => ui().placementMode!.onCancel!());
    cleanView.unmount();
    const afterCancel = render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('import-line-dialog-close'));
    expect(screen.queryByTestId('dirty-dialog-discard')).toBeNull();
    expect(ui().activeDialog).toBeNull();
    afterCancel.unmount();

    // Clean form -> pick a map point -> closing asks Unsaved Changes.
    useUIStore.setState({ appMode: 'survey', activeDialog: 'import', dialogData: {} });
    const pointView = render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    await pickResult({ position: { x: 12, y: -4, z: 0 }, snappedToStation: null });
    pointView.unmount();
    const afterPoint = render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('import-line-dialog-close'));
    expect(screen.getByTestId('dirty-dialog-discard')).toBeInTheDocument();
    afterPoint.unmount();

    // Clean form -> pick a station -> closing asks Unsaved Changes.
    useUIStore.setState({ appMode: 'survey', activeDialog: 'import', dialogData: {} });
    const stationView = render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    await pickResult({ snappedToStation: { line_id: 1, station_index: 3 }, position: { x: 20, y: 8, z: 0 } });
    stationView.unmount();
    render(<ImportDialog />);
    fireEvent.click(screen.getByTestId('import-line-dialog-close'));
    expect(screen.getByTestId('dirty-dialog-discard')).toBeInTheDocument();
  });
});

describe('the Section it was started from', () => {
  const sections = [{ id: 4, name: 'Upstream' }, { id: 5, name: 'Entrance' }];
  beforeEach(() => useProjectStore.setState({ project: project(LINES, sections) }));

  it('is filled in, shown, and sent', async () => {
    useUIStore.setState({ appMode: 'data', activeDialog: 'import', dialogData: { caveSectionId: 5 } });
    render(<ImportDialog />);
    expect(screen.getByTestId('import-line-section-select')).toHaveTextContent('Entrance');
  });

  it('survives the map step, and is never guessed', async () => {
    open({ form: { start: { kind: 'map' }, caveSectionId: 5 } });
    expect(screen.getByTestId('import-line-section-select')).toHaveTextContent('Entrance');
    fireEvent.click(create());
    await act(async () => {
      await ui().placementMode!.onComplete!({ position: { x: 1, y: 2, z: 0 }, snappedToStation: null });
    });
    expect(createLine).toHaveBeenCalledWith(expect.anything(), 5, expect.anything());
  });

  it('is none for a plain Add line', () => {
    open();
    expect(screen.getByTestId('import-line-section-select')).toHaveTextContent('No section');
  });
});

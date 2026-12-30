/**
 * "Skip (place later)" on the wizard's segment screen: whichever segment it
 * lands on, one placement method is selected and its action is on offer.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { DmpFile } from '../../../types/commands';
import type { CrossLineSuggestion } from '../../../types/ipc/CrossLineSuggestion';

// maplibre-gl needs WebGL at module load, which jsdom has not got.
vi.mock('../LinePreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../LinePreview')>()),
  default: () => null,
}));
vi.mock('maplibre-gl', () => ({ default: {} }));
vi.mock('../WizardMapPanel', () => ({
  WizardMapPanel: () => null,
  MAP_PANEL_DEFAULT_WIDTH: 400,
  MAP_PANEL_MAX_WIDTH: 800,
}));
vi.mock('../../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
  setSource: vi.fn(),
}));
const invokeIpcMock = vi.fn();
vi.mock('../../../utils/ipc', () => ({
  invokeIpc: (...args: unknown[]) => invokeIpcMock(...args),
  getErrorMessage: (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback),
}));

import DmpNewImportDialog, { type SavedManualPlacingState } from '../DmpNewImportDialog';
import { useUIStore } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';

const section = (name: string) => ({
  version: 1,
  name,
  direction: 'in',
  date: '2026-01-01',
  content_hash: `hash_${name}`,
  shots: Array.from({ length: 2 }, () => ({
    shot_type: 'Standard',
    heading_in: 10, heading_out: 10, length: 5,
    depth_in: 0, depth_out: 0, pitch_in: 0, pitch_out: 0,
    left: 0, right: 0, up: 0, down: 0,
    temperature: 20, hour: 12, minute: 0, second: 0, marker_index: 0,
  })),
});
const NAMES = ['A', 'B', 'C'];
const dmpFile = { version: 1, lines: NAMES.map(section) } as unknown as DmpFile;

/** A skipped suggestion joining line `from` to line `to` of the same file, 0-based. */
const suggestion = (from: number, to: number): [number, CrossLineSuggestion] => [from, {
  importLineIndex: from,
  importLineName: NAMES[from]!,
  importStationIndex: 1,
  existingStationIndex: 1,
  existingLineId: null,
  existingLineName: NAMES[to]!,
  targetType: 'importing',
  targetImportIndex: to,
  score: 0.9,
  matchedShots: 2,
  existingMatchedShots: 2,
  preferredMergeOffset: 0,
  direction: 'forward',
  isPartial: false,
  confidence: 'high',
}];

/** A line already in the project, for a segment to attach to. */
const existingLine = {
  id: 1, name: 'Existing', color: '#fff', shots: [{ id: 1 }, { id: 2 }], stations: [], visible: true,
};

function renderSegments(
  { suggestions = [], lines = [], refusal, reopened }: {
    suggestions?: Array<[number, CrossLineSuggestion]>;
    lines?: unknown[];
    /** Why the placement that reopened the wizard was refused. */
    refusal?: string;
    /** State a map placement handed on, instead of the three waiting segments. */
    reopened?: SavedManualPlacingState;
  } = {},
) {
  const project = { created_at: 'p1', file_path: '/cave.stalx', lines, station_merges: [] };
  useProjectStore.setState({ project, isDirty: false, projectOpenGeneration: 1 } as never);
  useUIStore.setState({ activeDialog: 'dmp-import-new', dialogData: { filePath: '/dive.dmp', refusalNotice: refusal } });
  const saved: SavedManualPlacingState = reopened ?? {
    connections: [],
    skippedIndices: suggestions.map(([index]) => index),
    segmentQueue: [[0], [1], [2]],
    segmentAnchor: { lineIndex: 0, stationIndex: 0 },
    directPlacements: [],
    skippedSuggestions: suggestions,
    lineEdits: [],
  };
  return render(
    <DmpNewImportDialog
      dmpFile={dmpFile}
      selectionConfig={{
        selectedIndices: new Set([0, 1, 2]),
        defaultSurveyors: [],
        defaultExplorers: [],
        defaultDate: null,
        fileHash: 'file-hash',
        lineHashes: NAMES.map((name) => `hash_${name}`),
      }}
      project={project as never}
      stations={[]}
      onCancel={vi.fn()}
      onBack={vi.fn()}
      onComplete={onComplete}
      savedManualPlacingState={saved}
      autoStartManualPlacement={false}
    />,
  );
}

const onComplete = vi.fn();
const next = () => fireEvent.click(screen.getByTestId('segment-place-button'));
const pick = (select: string, value: number) => {
  fireEvent.click(screen.getByTestId(select));
  fireEvent.click(screen.getByTestId(`${select}-option-${value}`));
};
const attachToExisting = () => {
  fireEvent.click(screen.getByTestId('segment-mode-from-existing-input'));
  pick('from-existing-line-select', 1);
  next();
};
/** Drop the segment on the map, once the wizard has handed it over and closed. */
const dropOnMap = async (view: { unmount: () => void }) => {
  await waitFor(() => expect(useUIStore.getState().placementMode).not.toBeNull());
  view.unmount();
  useUIStore.getState().updatePlacementCursor({ x: 1, y: 2, z: 0 });
  await act(() => useUIStore.getState().confirmPlacement());
};
/** The names in every import sent so far, one list per call. */
const imported = () => invokeIpcMock.mock.calls
  .filter(([cmd]) => cmd === 'import_lines')
  .map(([, args]) => (args as { lines: Array<{ name: string }> }).lines.map((l) => l.name));
const skip = () => fireEvent.click(screen.getByTestId('segment-skip-button'));
const discard = () => {
  fireEvent.click(screen.getByTestId('segment-mode-discard-input'));
  next();
};
const selectedModes = () =>
  screen.getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked).map((r) => r.dataset.testid);
const openLine = () => screen.getByText(/^Lines: /).textContent;

const expectManual = (line: string) => {
  expect(openLine()).toBe(`Lines: ${line}`);
  expect(selectedModes()).toEqual(['segment-mode-manual-input']);
  expect(screen.getByTestId('segment-place-on-map-button')).toBeEnabled();
  expect(screen.getByTestId('segment-place-button')).toBeDisabled();
};
const expectSuggestion = (line: string) => {
  expect(openLine()).toBe(`Lines: ${line}`);
  expect(selectedModes()).toEqual(['segment-mode-suggestion-input']);
  expect(screen.getByTestId('segment-place-button')).toBeEnabled();
  expect(screen.queryByTestId('segment-place-on-map-button')).toBeNull();
};

describe('DMP wizard: Skip (place later)', () => {
  beforeEach(() => {
    // jsdom does not implement scrollIntoView; the Select calls it on open.
    Element.prototype.scrollIntoView = vi.fn();
    onComplete.mockReset();
    let nextId = 7;
    invokeIpcMock.mockReset();
    invokeIpcMock.mockImplementation((cmd: string) => Promise.resolve(
      cmd === 'import_lines'
        ? { success: true, line_ids: [nextId++], import_receipt: null, warnings: [] }
        : null,
    ));
    useUIStore.setState({ placementMode: null, toasts: [], appMode: 'survey', geometryMode: 'measured' });
  });
  afterEach(() => {
    useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null, toasts: [] });
    useProjectStore.setState({ project: null, isDirty: false } as never);
  });

  it.each([
    ['an empty project', []],
    ['a project with a line to attach to', [existingLine]],
  ])('starts every segment without a suggestion on manual placement, all the way round, in %s', (_, lines) => {
    renderSegments({ lines });
    expectManual('A');
    for (const line of ['B', 'C', 'A', 'B']) {
      skip();
      expectManual(line);
    }
  });

  it('starts a segment on its suggestion, and the one after it on manual placement', () => {
    renderSegments({ suggestions: [suggestion(1, 0)] });
    skip();
    expectSuggestion('B');
    skip();
    expectManual('C');
  });

  it('starts a segment the same way whether it is reached by Skip or by Next', () => {
    renderSegments({ suggestions: [suggestion(1, 2)] });
    discard();
    expectSuggestion('B');
    discard();
    expectManual('C');
    // Nothing is left to skip to.
    expect(screen.queryByTestId('segment-skip-button')).toBeNull();
  });

  it('carries no station or line over from the segment it leaves', () => {
    renderSegments({ lines: [existingLine] });
    fireEvent.click(screen.getByTestId('segment-mode-from-existing-input'));
    pick('from-existing-import-station-select', 1);
    pick('from-existing-line-select', 1);
    pick('from-existing-station-select', 2);
    expect(screen.getByTestId('from-existing-import-station-select')).toHaveTextContent('Station 1');
    expect(screen.getByTestId('from-existing-station-select')).toHaveTextContent('Station 2');
    expect(screen.getByTestId('segment-place-button')).toBeEnabled();

    skip();
    expectManual('B');
    fireEvent.click(screen.getByTestId('segment-mode-from-existing-input'));
    expect(screen.getByTestId('from-existing-import-station-select')).toHaveTextContent('Station 0');
    expect(screen.getByTestId('from-existing-line-select')).toHaveTextContent(/^-$/);
    expect(screen.queryByTestId('from-existing-station-select')).toBeNull();
    expect(screen.getByTestId('segment-place-button')).toBeDisabled();
    pick('from-existing-line-select', 1);
    expect(screen.getByTestId('from-existing-station-select')).toHaveTextContent('Station 0');
  });

  it.each([['Skip', skip], ['Next', discard]])('takes the last refusal off the screen on %s', (_, leave) => {
    renderSegments({ refusal: 'no such station' });
    expect(screen.getByTestId('wizard-refused-before')).toHaveTextContent('no such station');
    leave();
    expectManual('B');
    expect(screen.queryByText('no such station')).toBeNull();
  });

  it('drops a suggestion onto a line that is not being imported', async () => {
    renderSegments({ suggestions: [suggestion(1, 0)], lines: [existingLine] });
    discard();
    expectManual('B');
    expect(screen.queryByTestId('segment-mode-suggestion-input')).toBeNull();

    attachToExisting();
    discard();
    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    expect(imported()).toEqual([['B']]);
  });

  it('never imports a discarded line through one that was joined to it', async () => {
    const first = renderSegments({ suggestions: [suggestion(1, 0)], lines: [existingLine] });
    skip();
    expectSuggestion('B');
    next();
    expect(openLine()).toBe('Lines: C');
    attachToExisting();
    expect(openLine()).toBe('Lines: A');
    discard();

    // B lost the line it was to join, so it is placed again, on the map.
    await dropOnMap(first);
    expect(imported()).toEqual([['C'], ['B']]);

    const { savedManualPlacingState } = useUIStore.getState().dialogData as {
      savedManualPlacingState: SavedManualPlacingState;
    };
    renderSegments({ lines: [existingLine], reopened: savedManualPlacingState });
    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    expect(imported()).toEqual([['C'], ['B']]);
  });

  it('hands the segment it lands on to the map, and imports that one', async () => {
    const view = renderSegments();
    skip();
    fireEvent.click(screen.getByTestId('segment-place-on-map-button'));
    await dropOnMap(view);
    expect(imported()).toEqual([['B']]);
    // The next segment in the skipped order is on the map now.
    expect(useUIStore.getState().placementMode).not.toBeNull();
  });
});

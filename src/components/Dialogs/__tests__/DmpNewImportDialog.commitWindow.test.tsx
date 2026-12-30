/**
 * The DMP wizard's suggestion screen around the import that ends it.
 *
 * Every edit made there is serialized once, when the last suggestion is
 * confirmed or skipped. From that moment nothing typed can reach the project, so
 * the screen must not offer anything to type into: not while the import is on the
 * wire, and not while the host is still finishing after it. When the import
 * fails, the screen comes back exactly as it was before the click, and what the
 * user changes then is what the retry sends.
 *
 * The oracle is the payload `import_lines` was given, compared with what the user
 * last saw in the wizard.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { CrossLineSuggestion, DmpFile, ImportLineConfig } from '../../../types/commands';
import type { ImportReceipt } from '../../../types/ipc/ImportReceipt';
import type { DmpSelectionConfig } from '../DmpSelectionDialog';

// LinePreview pulls maplibre-gl (WebGL) at module load, which jsdom cannot run.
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
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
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
import type { ZeroDatumConfigResult } from '../ZeroDatumConfigDialog';
import { convertToEditableShots } from '../../../hooks/useImportState';
import { defaultConfig, type OverlapMode } from '../../../types/config';
import type { Project } from '../../../types/project';
import { useUIStore } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';

const receipt: ImportReceipt = {
  source_format: 'MNemo DMP',
  file_name: 'dive.dmp',
  lines_found: 2,
  lines_imported: 1,
  shot_count: 3,
  closures_requested: 0,
  closures_created: 0,
  unit_conversion: null,
  warnings: [],
  info: [],
  zero_datum_created: null,
};

// Fully synthetic. Three shots each, so a two-shot overlap leaves one behind.
const dmpSection = (name: string, minuteOffset = 0) => ({
  version: 1,
  name,
  direction: 'in',
  date: '2026-01-01',
  content_hash: `hash_${name}`,
  shots: Array.from({ length: 3 }, (_, i) => ({
    shot_type: 'Standard',
    heading_in: 10 * (i + 1),
    heading_out: 10 * (i + 1),
    length: 5 + i,
    depth_in: 0,
    depth_out: 0,
    pitch_in: 0,
    pitch_out: 0,
    left: 0,
    right: 0,
    up: 0,
    down: 0,
    temperature: 20,
    hour: 12,
    minute: minuteOffset + i,
    second: 0,
    marker_index: 0,
  })),
});
const dmpFile = { version: 1, lines: ['A', 'B', 'C'].map((n) => dmpSection(n)) } as unknown as DmpFile;

/** Lines A and B, unless a test asks for more. */
const selectionConfig: DmpSelectionConfig = {
  selectedIndices: new Set([0, 1]),
  defaultSurveyors: [{ name: 'S' }],
  defaultExplorers: [],
  defaultDate: null,
  fileHash: null,
  lineHashes: [],
};

/** Import line `index` joins station `station` of project line 3. */
const suggestion = (
  index: number,
  station: number,
  overrides: Partial<CrossLineSuggestion> = {},
): CrossLineSuggestion => ({
  existingStationIndex: station,
  importStationIndex: 0,
  score: 100 - index,
  matchedShots: 0,
  existingMatchedShots: 0,
  preferredMergeOffset: 0,
  direction: 'forward',
  isPartial: false,
  confidence: 'high',
  existingLineName: 'Main',
  importLineIndex: index,
  importLineName: dmpFile.lines[index]!.name,
  targetType: 'existing',
  existingLineId: 3,
  targetImportIndex: null,
  ...overrides,
});

let pool: CrossLineSuggestion[] = [];
/** The `lines` argument of every `import_lines`, copied when it was sent. */
let sent: ImportLineConfig[][] = [];
/** The changes to project lines sent along with each of them. */
let sentUpdates: unknown[] = [];
let importReply: () => Promise<unknown> = async () => null;
const noDistances = { station_refs: [], distances: [] };
let distancesReply: () => Promise<unknown> = async () => noDistances;
let batchReply: () => Promise<unknown> = async () => ({ success: true, warnings: [] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const imported = (count: number) => ({
  success: true,
  line_ids: Array.from({ length: count }, (_, i) => 70 + i),
  import_receipt: receipt,
  warnings: [],
});

const renderWizard = (onComplete: () => void = vi.fn(), selected = [0, 1], file: DmpFile = dmpFile) =>
  render(
    <DmpNewImportDialog
      dmpFile={file}
      selectionConfig={{ ...selectionConfig, selectedIndices: new Set(selected) }}
      project={null}
      stations={[]}
      onCancel={vi.fn()}
      onBack={vi.fn()}
      onComplete={onComplete}
    />,
  );

const configWithOverlap = (overlap_mode: OverlapMode) => ({
  ...defaultConfig,
  import: { ...defaultConfig.import, overlap_mode },
});

/** Line A is the zero datum, so the wizard has imported something from the start. */
const anchorOnLineA = (): ZeroDatumConfigResult => ({
  lineIndex: 0,
  stationIndex: 0,
  gps: { latitude: 20, longitude: -87, depth_reference: 0 },
  metadata: {
    name: 'A',
    surveyors: [{ name: 'S' }],
    explorers: [],
    date: '2026-01-01',
    color: '#ffffff',
    direction: 'in',
    quality: 1,
    reverse: false,
  },
  shots: convertToEditableShots(dmpFile.lines[0]!.shots),
});

/** The panel arrives with the line's edit state, an effect after the suggestion. */
const openLineSettings = async () => {
  const header = await screen.findByTestId('wizard-suggestion-section-settings-header');
  if (!screen.queryByTestId('line-name-input')) fireEvent.click(header);
};
const click = (id: string) => act(async () => { fireEvent.click(screen.getByTestId(id)); });

/** Everything on the suggestion screen that takes an edit or a decision. */
const editableSurface = () =>
  ['wizard-suggestion', 'wizard-shot-table-section', 'line-name-input'].filter(
    (id) => screen.queryByTestId(id) !== null,
  );

beforeEach(() => {
  // jsdom has no layout, so an opening dropdown finds no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  pool = [suggestion(0, 1), suggestion(1, 2)];
  sent = [];
  sentUpdates = [];
  importReply = async () => imported(sent[sent.length - 1]!.length);
  distancesReply = async () => noDistances;
  batchReply = async () => ({ success: true, warnings: [] });
  invokeIpcMock.mockReset();
  invokeIpcMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === 'suggest_all_import_placements') return pool;
    if (cmd === 'get_segment_geometry') return { lines: [] };
    if (cmd === 'get_station_distances_from') return distancesReply();
    if (cmd === 'import_lines') {
      sent.push(structuredClone(args!.lines) as ImportLineConfig[]);
      sentUpdates.push(structuredClone(args!.existingShotUpdates));
      return importReply();
    }
    if (cmd === 'execute_batch') return batchReply();
    return null;
  });
  useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null, importContext: null });
  useProjectStore.setState({ project: null, config: null, updateConfig: vi.fn() });
});
afterEach(async () => { await act(async () => {}); });

describe('DMP wizard: the suggestion screen while its import runs', () => {
  it('offers nothing to edit once the last suggestion is confirmed', async () => {
    const parked = deferred<unknown>();
    importReply = () => parked.promise;
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await openLineSettings();
    expect(editableSurface()).toHaveLength(3);
    await click('confirm-button');
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(1));
    expect(editableSurface()).toEqual([]);
    expect(screen.getByTestId('wizard-early-importing')).toBeInTheDocument();
    await act(async () => { parked.resolve(imported(2)); });
  });

  it('stays closed while the host finishes after the import, and imports once', async () => {
    const onComplete = vi.fn();
    renderWizard(onComplete);
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');

    // The host saves and looks for orphans before it closes the dialog.
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(editableSurface()).toEqual([]);
    expect(screen.getByTestId('wizard-early-importing')).toBeInTheDocument();
    const confirm = screen.queryByTestId('confirm-button');
    if (confirm) await act(async () => { fireEvent.click(confirm); });
    expect(sent).toHaveLength(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('keeps the suggestion on screen while a removal runs, and says nothing about placing', async () => {
    const batch = deferred<unknown>();
    batchReply = () => batch.promise;
    importReply = async () => (sent.length === 1 ? imported(1) : null);
    const onCancel = vi.fn();
    render(
      <DmpNewImportDialog
        dmpFile={dmpFile}
        selectionConfig={selectionConfig}
        project={null}
        stations={[]}
        zeroDatumConfig={anchorOnLineA()}
        onCancel={onCancel}
        onBack={vi.fn()}
        onComplete={vi.fn()}
      />,
    );
    await screen.findByTestId('wizard-suggestion');
    await click('cancel-button');
    await click('cancel-remove-button');

    expect(screen.getByTestId('wizard-suggestion')).toBeInTheDocument();
    expect(screen.queryByTestId('wizard-early-importing')).not.toBeInTheDocument();
    await act(async () => { batch.resolve({ success: true, warnings: [] }); });
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
  });
});

describe('DMP wizard: between two suggestions', () => {
  it('locks the answered suggestion until the next one is on screen', async () => {
    // Sequential non-overlapping timestamps produce temporal pairs, so choosing
    // a new merge anchor asks the backend for its distance field before showing
    // the next suggestion.
    const timedFile = {
      version: 1,
      lines: ['A', 'B', 'C'].map((n, idx) => dmpSection(n, idx * 10)),
    } as unknown as DmpFile;
    pool = [
      suggestion(0, 1, { matchedShots: 2, existingMatchedShots: 2, preferredMergeOffset: 2 }),
      suggestion(0, 4, { score: 50 }),
      suggestion(1, 2),
    ];
    renderWizard(vi.fn(), [0, 1], timedFile);
    await screen.findByTestId('wizard-suggestion');
    const parked = deferred<unknown>();
    distancesReply = () => parked.promise;
    await click('merge-station-select');
    await click('merge-station-select-option-0');
    await click('confirm-button');

    expect(screen.getByTestId('wizard-body-scroll')).toHaveAttribute('inert');
    await act(async () => { parked.resolve(noDistances); });
    await waitFor(() => expect(screen.getByTestId('wizard-body-scroll')).not.toHaveAttribute('inert'));
    expect(screen.getByTestId('wizard-connection-from')).toHaveTextContent('B');
  });

  it('skips distance field fetches when the import has no temporal pairs', async () => {
    pool = [suggestion(0, 1), suggestion(1, 2)];
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    const distanceCalls = invokeIpcMock.mock.calls.filter(([cmd]) => cmd === 'get_station_distances_from');
    expect(distanceCalls).toHaveLength(0);
  });
});

describe('DMP wizard: after an early import that failed', () => {
  const failOnce = () => {
    importReply = async () =>
      sent.length === 1
        ? { success: false, error: 'Disk is full', line_ids: [], warnings: [] }
        : imported(sent[sent.length - 1]!.length);
  };

  it('puts the screen back with the edits, and sends what is changed next', async () => {
    failOnce();
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await openLineSettings();
    fireEvent.change(screen.getByTestId('line-name-input'), { target: { value: 'First try' } });
    await click('confirm-button');

    expect(await screen.findByTestId('wizard-error')).toHaveTextContent('Disk is full');
    expect(screen.queryByTestId('wizard-early-importing')).not.toBeInTheDocument();
    await openLineSettings();
    expect(screen.getByTestId('line-name-input')).toHaveValue('First try');
    fireEvent.change(screen.getByTestId('line-name-input'), { target: { value: 'Second try' } });
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((lines) => lines.map((l) => l.name))).toEqual([
      ['A', 'First try'],
      ['A', 'Second try'],
    ]);
  });

  /** B repeats the first two shots of project line 3. */
  const repeatOfProjectLine = () => {
    pool = [
      suggestion(0, 3),
      suggestion(1, 0, { matchedShots: 2, existingMatchedShots: 2, preferredMergeOffset: 2 }),
    ];
    const shots = convertToEditableShots(dmpFile.lines[1]!.shots).map((shot, i) => ({
      ...shot, id: 30 + i, length: 50 + i,
    }));
    const line = { id: 3, name: 'Main', color: '#fff', shots };
    useProjectStore.setState({
      project: {
        created_at: 'p', lines: [line], station_merges: [], loop_closures: [], zero_datums: [], cave_sections: [],
      } as unknown as Project,
    });
  };

  it('sends the same import when nothing was changed', async () => {
    failOnce();
    repeatOfProjectLine();
    useProjectStore.setState({ config: configWithOverlap('import_data') });
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');
    await screen.findByTestId('wizard-error');
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sentUpdates[0]).toHaveLength(2);
    expect(sentUpdates[1]).toEqual(sentUpdates[0]);
    expect(sent[1]).toEqual(sent[0]);
  });

  it('uses the overlap handling picked for the second try', async () => {
    failOnce();
    repeatOfProjectLine();
    useProjectStore.setState({ config: configWithOverlap('import_data') });
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');
    await screen.findByTestId('wizard-error');
    await click('overlap-mode-select');
    await click('overlap-mode-select-option-keep_both');
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    const kinds = sent.map((lines) => lines[1]!.shots.map((shot) => shot.kind));
    expect(kinds).toEqual([['Normal'], ['Reference', 'Reference', 'Normal']]);
  });

  it('uses the merge station picked for the second try', async () => {
    failOnce();
    pool = [
      suggestion(0, 1),
      suggestion(1, 0, {
        targetType: 'importing', targetImportIndex: 0, existingLineId: null, existingLineName: 'A',
        matchedShots: 2, existingMatchedShots: 2, preferredMergeOffset: 2,
      }),
    ];
    useProjectStore.setState({ config: configWithOverlap('keep_both') });
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');
    await screen.findByTestId('wizard-error');
    await click('merge-station-select');
    await click('merge-station-select-option-1');
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    const joins = sent.map((lines) => {
      const placement = lines[1]!.placement as { import_station: number; target_station_index: number };
      return [placement.import_station, placement.target_station_index];
    });
    expect(joins).toEqual([[2, 2], [1, 1]]);
  });

  it('takes a failed skip back when the user confirms instead', async () => {
    failOnce();
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('skip-button');
    await screen.findByTestId('wizard-error');
    expect(screen.queryByTestId('wizard-skipped')).not.toBeInTheDocument();
    await click('confirm-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((lines) => lines.map((l) => l.name))).toEqual([['A'], ['A', 'B']]);
  });

  it('offers again what the failed answer had ruled out', async () => {
    failOnce();
    // A joined to B rules out joining B to A, which is all there is for B.
    const between = (index: number, target: number) => suggestion(index, 0, {
      targetType: 'importing', targetImportIndex: target, existingLineId: null,
      existingLineName: dmpFile.lines[target]!.name,
    });
    pool = [suggestion(2, 1, { score: 200 }), between(0, 1), between(1, 0)];
    renderWizard(vi.fn(), [0, 1, 2]);
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    expect(screen.getByTestId('wizard-connection-from')).toHaveTextContent('A');
    await click('confirm-button');
    await screen.findByTestId('wizard-error');
    await click('skip-button');

    expect(screen.getByTestId('wizard-connection-from')).toHaveTextContent('B');
    expect(screen.queryByTestId('wizard-error')).not.toBeInTheDocument();
    expect(sent).toHaveLength(1);
  });

  it('carries the answered wizard, not the reopened one, across a lost write lock', async () => {
    repeatOfProjectLine();
    useProjectStore.setState({ config: configWithOverlap('import_data') });
    importReply = async () =>
      sent.length === 1
        ? { success: false, error: 'EDIT_REVERIFY_DIVERGED: lock lost', line_ids: [], warnings: [] }
        : imported(sent[sent.length - 1]!.length);
    const first = renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');
    await waitFor(() => expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence'));
    const { returnTo } = useUIStore.getState().dialogData as {
      returnTo: { data: { savedManualPlacingState: SavedManualPlacingState } };
    };
    first.unmount();
    useSpeleoStore.setState({ divergence: null });

    const onComplete = vi.fn();
    render(
      <DmpNewImportDialog
        dmpFile={dmpFile}
        selectionConfig={selectionConfig}
        project={null}
        stations={[]}
        savedManualPlacingState={returnTo.data.savedManualPlacingState}
        onCancel={vi.fn()}
        onBack={vi.fn()}
        onComplete={onComplete}
      />,
    );
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(sent[1]).toEqual(sent[0]);
    expect(sentUpdates[1]).toEqual(sentUpdates[0]);
  });

  it('takes the failed confirm back when the user skips instead', async () => {
    failOnce();
    renderWizard();
    await screen.findByTestId('wizard-suggestion');
    await click('confirm-button');
    await click('confirm-button');
    await screen.findByTestId('wizard-error');
    // B is on screen again, waiting for its answer: only A counts as placed.
    expect(screen.getByTestId('wizard-progress')).toHaveTextContent('"placed":1');
    await click('skip-button');

    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.map((l) => l.name)).toEqual(['A']);
    await waitFor(() => expect(screen.getByTestId('wizard-manual-placing')).toBeVisible());
    await act(async () => { fireEvent.click(screen.getByTestId('segment-mode-discard-input')); });
    await click('segment-place-button');
    // "Do not place" means B never reaches the project.
    await act(async () => {});
    expect(sent.flat().filter((l) => l.name === 'B')).toHaveLength(1);
  });
});

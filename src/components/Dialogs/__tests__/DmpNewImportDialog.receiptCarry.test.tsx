/**
 * #487: the DMP wizard's manual-placement path surfaced no import receipt.
 *
 * Manual map placement CLOSES the wizard (`handleStartSegmentPlacement` ->
 * `closeDialog`) and reopens a fresh instance through `openDialog` with a
 * `SavedManualPlacingState`. Every `import_receipt` banked before that handoff
 * lives in a component ref, so it died with the old instance; the reopened one
 * completed the wizard with an empty list, `aggregateImportReceipts` returned
 * `undefined`, and App.tsx's `if (receipt)` skipped the presentation entirely.
 *
 * The two halves of the carry get one test each: what the handoff SAVES, and
 * what the reopened instance COMPLETES with.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { DmpFile } from '../../../types/commands';
import type { ImportReceipt } from '../../../types/ipc/ImportReceipt';
import type { DmpSelectionConfig } from '../DmpSelectionDialog';

// LinePreview and the map panel pull maplibre-gl (WebGL) at module load,
// which jsdom cannot execute. This test exercises the receipt plumbing, not
// anything drawn.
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
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
  setSource: vi.fn(),
}));

const invokeIpcMock = vi.fn();
vi.mock('../../../utils/ipc', () => ({
  invokeIpc: (...args: unknown[]) => invokeIpcMock(...args),
}));

import DmpNewImportDialog, { type SavedManualPlacingState } from '../DmpNewImportDialog';
import type { ZeroDatumConfigResult } from '../ZeroDatumConfigDialog';
import { convertToEditableShots } from '../../../hooks/useImportState';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';

const receipt = (overrides: Partial<ImportReceipt> = {}): ImportReceipt => ({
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
  ...overrides,
});

/** The receipt banked by the early import, before the map-placement handoff. */
const EARLY_RECEIPT = receipt({ lines_imported: 1, shot_count: 3 });
/** What the backend returns for the segment the user drops on the map. */
const SEGMENT_RECEIPT = receipt({ lines_imported: 1, shot_count: 4 });

// Fully synthetic, in the real `DmpShot` shape: `shot_type: 'Standard'` and a
// length other than 1 are what `isImportableDmpShot` keeps, and a line whose
// shots are all filtered out emits no import config at all.
const dmpSection = (name: string) => ({
  version: 1,
  name,
  direction: 'in',
  date: '2026-01-01',
  content_hash: `hash_${name}`,
  shots: Array.from({ length: 2 }, () => ({
    shot_type: 'Standard',
    heading_in: 10,
    heading_out: 10,
    length: 5,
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
    minute: 0,
    second: 0,
    marker_index: 0,
  })),
});

const dmpFile = { version: 1, lines: [dmpSection('A'), dmpSection('B')] } as unknown as DmpFile;

const selectionConfig = (selected: number[]): DmpSelectionConfig => ({
  selectedIndices: new Set(selected),
  defaultSurveyors: [{ name: 'S' }],
  defaultExplorers: [],
  defaultDate: null,
  fileHash: null,
  lineHashes: [],
});

const savedState = (overrides: Partial<SavedManualPlacingState>): SavedManualPlacingState => ({
  connections: [],
  skippedIndices: [],
  segmentQueue: [],
  segmentAnchor: { lineIndex: 0, stationIndex: 0 },
  directPlacements: [],
  skippedSuggestions: [],
  segmentSkipCounts: [],
  lineEdits: [],
  ...overrides,
});

const renderWizard = (
  saved: SavedManualPlacingState | undefined,
  props: {
    onComplete: (ids?: number[], r?: ImportReceipt) => void;
    autoStartManualPlacement?: boolean;
    selected?: number[];
    zeroDatumConfig?: ZeroDatumConfigResult;
  },
) =>
  render(
    <DmpNewImportDialog
      dmpFile={dmpFile}
      selectionConfig={selectionConfig(props.selected ?? [0])}
      project={null}
      stations={[]}
      onCancel={vi.fn()}
      onBack={vi.fn()}
      onComplete={props.onComplete}
      savedManualPlacingState={saved}
      zeroDatumConfig={props.zeroDatumConfig}
      autoStartManualPlacement={props.autoStartManualPlacement ?? false}
    />,
  );

/** The single-line case: the zero datum IS the whole import. */
const zeroDatumOnly = (): ZeroDatumConfigResult => ({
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

describe('DMP wizard receipt carry across manual placement', () => {
  beforeEach(() => {
    invokeIpcMock.mockReset();
    invokeIpcMock.mockImplementation(async (cmd: string) => {
      if (cmd === 'import_lines') {
        return { success: true, line_ids: [7], import_receipt: SEGMENT_RECEIPT, warnings: [] };
      }
      return null;
    });
    useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null });
  });

  it('saves the receipts banked so far when handing the segment to map placement', async () => {
    renderWizard(
      savedState({
        segmentQueue: [[1]],
        segmentAnchor: { lineIndex: 1, stationIndex: 0 },
        importedReceipts: [EARLY_RECEIPT],
      }),
      { onComplete: vi.fn(), autoStartManualPlacement: true, selected: [0, 1] },
    );

    // The auto-start handoff is a setTimeout(0) that closes the dialog and puts
    // the app in placement mode.
    await waitFor(() => expect(useUIStore.getState().placementMode).not.toBeNull());

    // The user drops the line on the map: this imports the segment (banking
    // a second receipt) and reopens the wizard with a fresh saved state.
    await act(async () => {
      useUIStore.getState().placementMode!.onComplete!({
        position: { x: 1, y: 2, z: 0 },
        snappedToStation: null,
      });
    });

    await waitFor(() => expect(useUIStore.getState().activeDialog).toBe('dmp-import-new'));
    const reopened = useUIStore.getState().dialogData as {
      savedManualPlacingState?: SavedManualPlacingState;
    };
    // The segment really was imported on this leg (not an early return that
    // would make the receipt assertion vacuous), and the queue is drained.
    expect(invokeIpcMock.mock.calls.map((c) => c[0])).toContain('import_lines');
    expect(reopened.savedManualPlacingState?.segmentQueue).toEqual([]);
    expect(reopened.savedManualPlacingState?.importedReceipts).toEqual([
      EARLY_RECEIPT,
      SEGMENT_RECEIPT,
    ]);
  });

  it('completes with the whole run aggregated when reopened after placement', async () => {
    const onComplete = vi.fn();

    // The state the reopened wizard gets after the last segment landed: queue
    // drained, the placed line already imported (so the late import has
    // nothing to send), and both receipts carried over.
    renderWizard(
      savedState({
        segmentQueue: [],
        directPlacements: [
          {
            anchorLineIndex: 0,
            anchorStationIndex: 0,
            placement: { type: 'manual', align_station_index: 0, offset: { x: 0, y: 0, z: 0 } },
          },
        ],
        earlyImported: [[0, 101]],
        importedReceipts: [EARLY_RECEIPT, SEGMENT_RECEIPT],
      }),
      { onComplete, selected: [0] },
    );

    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    const delivered = onComplete.mock.calls[0]![1] as ImportReceipt | undefined;
    expect(delivered).toBeDefined();
    expect(delivered).toMatchObject({
      source_format: 'MNemo DMP',
      file_name: 'dive.dmp',
      lines_found: 2,
      lines_imported: 2,
      shot_count: 7,
    });
    // Nothing left to import, so the aggregate is exactly what was carried.
    expect(invokeIpcMock).not.toHaveBeenCalledWith(
      'import_lines',
      expect.anything(),
      expect.anything(),
    );
  });

  // #840 S9: this wizard calls `import_lines` itself, so it has to hand a lost
  // write lock to the prompt itself, and never print the coded string.
  it('raises the divergence prompt when an import finds the write lock gone', async () => {
    invokeIpcMock.mockResolvedValue({
      success: false, error: 'EDIT_REVERIFY_DIVERGED: lock lost', warnings: [], line_ids: [],
    });
    const onComplete = vi.fn();
    renderWizard(
      savedState({
        directPlacements: [
          {
            anchorLineIndex: 0,
            anchorStationIndex: 0,
            placement: { type: 'manual', align_station_index: 0, offset: { x: 0, y: 0, z: 0 } },
          },
        ],
      }),
      { onComplete, selected: [0] },
    );
    await waitFor(() => expect(useUIStore.getState().activeDialog).toBe('speleodb-divergence'));
    expect(useSpeleoStore.getState().divergence).toBe('reverify');
    useSpeleoStore.setState({ divergence: null });
    // The wizard comes back as it stood, and the reopened one imports the line.
    const { returnTo } = useUIStore.getState().dialogData as {
      returnTo: { dialog: string; data: { savedManualPlacingState: SavedManualPlacingState } };
    };
    expect(returnTo.dialog).toBe('dmp-import-new');
    const carried = returnTo.data.savedManualPlacingState;
    expect(carried.directPlacements).toHaveLength(1);
    cleanup();
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue({ success: true, warnings: [], line_ids: [101], import_receipt: SEGMENT_RECEIPT });
    renderWizard(carried, { onComplete, selected: [0] });
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith([101], expect.anything()));
    onComplete.mockClear();
    expect(document.body.textContent).not.toContain('EDIT_REVERIFY_DIVERGED');
    expect(onComplete).not.toHaveBeenCalled();
  });

  /**
   * The fourth completion site, the 'done' phase, was the one that passed no
   * receipt at all. It is reached with one already banked - a file whose only
   * selected line IS the zero datum, or a selection with nothing left to
   * suggest - so that import went silent too, without any manual placement.
   */
  it('completes with a receipt when the zero datum is the whole import', async () => {
    const onComplete = vi.fn();

    renderWizard(undefined, {
      onComplete,
      selected: [0],
      zeroDatumConfig: zeroDatumOnly(),
    });

    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    expect(invokeIpcMock.mock.calls.map((c) => c[0])).toContain('import_lines');
    expect(onComplete.mock.calls[0]![1]).toMatchObject({
      source_format: 'MNemo DMP',
      lines_imported: SEGMENT_RECEIPT.lines_imported,
      shot_count: SEGMENT_RECEIPT.shot_count,
    });
  });
});

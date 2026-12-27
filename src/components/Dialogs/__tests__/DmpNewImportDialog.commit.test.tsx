/**
 * What the DMP wizard does around the `import_lines` of a segment dropped on the
 * map: the wizard is closed then, so the store has to hold the screen for it, and
 * the project it imports into has to be the one it started on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import type { DmpFile } from '../../../types/commands';
import type { DmpSelectionConfig } from '../DmpSelectionDialog';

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

const invokeIpcMock = vi.fn();
vi.mock('../../../utils/ipc', () => ({
  invokeIpc: (...args: unknown[]) => invokeIpcMock(...args),
  getErrorMessage: (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback),
}));

import i18n from '../../../i18n';
import DmpNewImportDialog, { type SavedManualPlacingState } from '../DmpNewImportDialog';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { isDmpImportUnderWay, useUIStore } from '../../../store/uiStore';
import { TOAST_KEYS } from '../../../utils/toastKeys';

const dmpSection = (name: string) => ({
  version: 1,
  name,
  direction: 'in',
  date: '2026-01-01',
  content_hash: `hash_${name}`,
  shots: Array.from({ length: 2 }, () => ({
    shot_type: 'Standard', heading_in: 10, heading_out: 10, length: 5, depth_in: 0, depth_out: 0,
    pitch_in: 0, pitch_out: 0, left: 0, right: 0, up: 0, down: 0, temperature: 20,
    hour: 12, minute: 0, second: 0, marker_index: 0,
  })),
});
const dmpFile = { version: 1, lines: [dmpSection('A'), dmpSection('B')] } as unknown as DmpFile;
const selectionConfig: DmpSelectionConfig = {
  selectedIndices: new Set([0, 1]),
  defaultSurveyors: [],
  defaultExplorers: [],
  defaultDate: null,
  fileHash: 'file-hash',
  lineHashes: ['hash_A', 'hash_B'],
};
const twoToPlace: SavedManualPlacingState = {
  connections: [],
  skippedIndices: [],
  segmentQueue: [[0], [1]],
  segmentAnchor: { lineIndex: 0, stationIndex: 0 },
  directPlacements: [],
  skippedSuggestions: [],
  segmentSkipCounts: [],
  lineEdits: [],
};

const ui = () => useUIStore.getState();
const toastKeys = () => ui().toasts.map((t) => t.key);
const imports = () => invokeIpcMock.mock.calls.filter(([cmd]) => cmd === 'import_lines');
const reopenedWith = () => ui().dialogData as { refusalNotice?: string; savedManualPlacingState?: SavedManualPlacingState };

/** Mount the wizard as it hands its first segment to the map. */
async function placing() {
  useUIStore.setState({ activeDialog: 'dmp-import-new', dialogData: { filePath: '/dive.dmp' } });
  const view = render(
    <DmpNewImportDialog
      dmpFile={dmpFile}
      selectionConfig={selectionConfig}
      project={null}
      stations={[]}
      onCancel={vi.fn()}
      onBack={vi.fn()}
      onComplete={vi.fn()}
      savedManualPlacingState={twoToPlace}
      autoStartManualPlacement
    />,
  );
  await waitFor(() => expect(ui().placementMode).not.toBeNull());
  // App unmounts the wizard with its dialog; its callback lives on.
  view.unmount();
}
const drop = () => {
  ui().updatePlacementCursor({ x: 1, y: 2, z: 0 });
  return ui().confirmPlacement();
};

let nextId = 0;
let reply: () => Promise<unknown>;
const imported = () => Promise.resolve({ success: true, line_ids: [nextId++], import_receipt: null, warnings: [] });

beforeEach(() => {
  nextId = 7;
  reply = imported;
  invokeIpcMock.mockReset();
  invokeIpcMock.mockImplementation((cmd: string) => (cmd === 'import_lines' ? reply() : Promise.resolve(null)));
  useUIStore.setState({
    activeDialog: null, dialogData: {}, placementMode: null, toasts: [],
    appMode: 'survey', geometryMode: 'measured',
  });
  useProjectStore.setState({
    project: { created_at: 'p1', file_path: '/cave.stalx', lines: [], station_merges: [] },
    isDirty: false,
    projectOpenGeneration: 1,
  } as never);
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local', divergence: null });
});

afterEach(() => {
  useUIStore.setState({ activeDialog: null, dialogData: {}, placementMode: null, toasts: [] });
  useProjectStore.setState({ project: null, isDirty: false } as never);
});

describe('DMP wizard: importing a segment dropped on the map', () => {
  it('never lets go of the screen between the drop and the next segment', async () => {
    await placing();
    const gaps: string[] = [];
    const stop = useUIStore.subscribe((s) => {
      if (!isDmpImportUnderWay(s)) gaps.push(`dialog=${String(s.activeDialog)}`);
    });
    await act(drop);
    expect(imports()).toHaveLength(1);
    expect(ui().placementMode?.committing).toBeUndefined();
    await act(drop);
    stop();
    expect(imports()).toHaveLength(2);
    expect(ui().activeDialog).toBe('dmp-import-new');
    expect(ui().placementMode).toBeNull();
    expect(gaps).toEqual([]);
  });

  it('imports through the store, so the project counts as changed', async () => {
    const markForwardEdit = vi.fn();
    useSpeleoStore.setState({ markForwardEdit });
    await placing();
    await act(drop);
    expect(useProjectStore.getState().isDirty).toBe(true);
    // The linked copy too: it has work SpeleoDB has not seen.
    expect(markForwardEdit).toHaveBeenCalled();
    expect(imports()[0]![1]).toMatchObject({
      fileHash: 'file-hash',
      lineHashes: ['hash_A', 'hash_B'],
      existingShotUpdates: null,
      virtualShotMode: 'AllReferences',
      sourceFileName: 'dive.dmp',
    });
    await act(drop);
    expect(reopenedWith().savedManualPlacingState).toMatchObject({
      earlyImported: [[0, 7], [1, 8]],
      importedLineIds: [7, 8],
    });
  });

  it('drops the import when the survey under it was replaced', async () => {
    await placing();
    useProjectStore.setState({ projectOpenGeneration: 2 } as never);
    await act(drop);
    expect(imports()).toHaveLength(0);
    expect(ui().activeDialog).toBeNull();
    expect(ui().placementMode).toBeNull();
    expect(toastKeys()).toContain(TOAST_KEYS.SPELEODB_WORK_DROPPED);
  });

  it('imports nothing while the map shows a read-only view, and says why', async () => {
    await placing();
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    await act(drop);
    expect(imports()).toHaveLength(0);
    expect(ui().activeDialog).toBe('dmp-import-new');
    expect(reopenedWith().refusalNotice).toBe(i18n.t('editGate.readOnlyViewNotice'));
    // The segment is still there to place.
    expect(reopenedWith().savedManualPlacingState?.segmentQueue).toEqual([[0], [1]]);
  });

  it('reports a failed import once: in the wizard it reopens, not in a toast too', async () => {
    reply = () => Promise.resolve({ success: false, error: 'no such station', warnings: [], line_ids: [] });
    await placing();
    await act(drop);
    expect(ui().activeDialog).toBe('dmp-import-new');
    expect(reopenedWith().refusalNotice).toBe('no such station');
    expect(toastKeys()).not.toContain(TOAST_KEYS.COMMAND_FAILED);
  });
});

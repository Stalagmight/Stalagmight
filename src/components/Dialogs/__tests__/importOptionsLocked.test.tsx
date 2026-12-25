/**
 * An import reads its options once, when it starts. A checkbox or a dropdown
 * that still moves after that shows a choice the import never got, so while one
 * runs no import screen may hold a live input. Asked of the whole dialog rather
 * than of named controls, so an option added later is covered as well.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';

vi.mock('../../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
  setSource: vi.fn(),
}));
// LinePreview pulls maplibre-gl (WebGL) at module load, which jsdom cannot run.
vi.mock('../LinePreview', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../LinePreview')>()),
  default: () => null,
}));
vi.mock('maplibre-gl', () => ({ default: {} }));
vi.mock('../WizardMapPanel', () => ({ WizardMapPanel: () => null }));
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

import CompassImportDialog from '../CompassImportDialog';
import GpxPlacementDialog from '../GpxPlacementDialog';
import GpxSelectionDialog from '../GpxSelectionDialog';
import OrphanPlacementDialog from '../OrphanPlacementDialog';
import TmlImportDialog from '../TmlImportDialog';
import WallsImportDialog from '../WallsImportDialog';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import type {
  CompassFile, GpxFile, OrphanPlacementSuggestion, TmlFile, TmlShot, WallsFile,
} from '../../../types/commands';
import type { Project } from '../../../types/project';

const counts = {
  non_excluded_corrected: 0, non_excluded_uncorrected: 0, excluded_corrected: 0, excluded_uncorrected: 0,
};
const compassFile: CompassFile = {
  cave_name: 'Cave', survey_count: 0, shot_count: 0, excluded_shot_count: 0,
  invalid_shot_counts: counts, skipped_shot_counts: counts, has_backsights: false,
  datum: null, utm_zone: null, has_georeference: false, declination_mode: 'File',
  length_unit: null, surveys: [], warnings: [],
};

const wallsFile: WallsFile = {
  project_name: 'Cave', book_count: 1, survey_count: 1, resolved_survey_count: 1,
  shot_count: 3, splay_count: 1, has_georeference: false, datum: null, utm_zone: null,
  fixed_station_count: 0, missing_file_count: 0, skipped_attachment_count: 0,
  any_feet_units: false, warnings: [],
  surveys: [{
    name: 'A', title: 'A', date: '', segment: '', shot_count: 3, splay_count: 1,
    fixed_station_count: 0, resolved: true,
  }],
};

const tmlShot = (overrides: Partial<TmlShot>): TmlShot => ({
  id: 1n, from_id: 0n, shot_type: 'Real', azimuth: 0, length: 10, depth: 2, depth_in: 1,
  inclination: 0, left: 1, right: 1, up: 1, down: 1, comment: null, explorer: null,
  date: null, color: '#3b82f6', excluded: false, latitude: 0, longitude: 0,
  closure_to_id: 0n, line: 'S', ...overrides,
}) as TmlShot;
/** One shot of each kind that brings its option on screen. */
const tmlFile: TmlFile = {
  cave_name: 'Cave', unit: 'Metric', use_magnetic_azimuth: false,
  first_start_absolute_elevation: 0, geo_coding: null, closures: [],
  lines: [{
    name: 'S', surveyor: null, date: null, color: '#3b82f6', is_branch_split: false,
    start_ariane_id: 0n, end_ariane_id: 0n, start_depth: 0,
    shots: [
      tmlShot({ comment: 'note' }),
      tmlShot({ id: 2n, from_id: 1n, shot_type: 'Virtual' }),
      tmlShot({ id: 3n, from_id: 2n, excluded: true }),
    ],
  }],
};

const point = { latitude: 1, longitude: 2, elevation: null, time: null };
const gpxFile: GpxFile = {
  name: 'Cave',
  waypoints: [{ latitude: 1, longitude: 2, elevation: null, name: 'w', comment: null, time: null }],
  tracks: [{ name: 'T', comment: null, segments: [{ points: [point, point] }] }],
  routes: [{ name: 'R', comment: null, points: [point, point] } as GpxFile['routes'][number]],
};

const orphan = (target: number): OrphanPlacementSuggestion => ({
  orphanLineId: 1, orphanLineName: 'Orphan', orphanStationIndex: 0, targetLineId: target,
  targetLineName: 'Mainline', targetStationIndex: 1, score: 0.9, matchedShots: 2,
  existingMatchedShots: 2, preferredMergeOffset: 2, direction: 'forward', isPartial: false,
  confidence: 'high',
});

const line = (id: number, shotCount: number) => ({
  id, name: `Line ${id}`, color: '#fff',
  shots: Array.from({ length: shotCount }, (_, i) => ({
    id: id * 10 + i, azimuth_in: 90, azimuth_out: 90, length: 10, depth_in: 0, depth_out: 0,
    pitch_in: null, pitch_out: null, left: 0, right: 0, up: 0, down: 0, comment: null, kind: 'Normal',
  })),
});
const project = {
  created_at: 'p', lines: [line(1, 3), line(2, 5), line(3, 5)],
  station_merges: [], loop_closures: [], zero_datums: [], cave_sections: [],
} as unknown as Project;

/** An import that never answers, so the dialog stays in its running state. */
const pending = vi.fn(() => new Promise<never>(() => {}));

beforeEach(() => {
  pending.mockClear();
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  useProjectStore.setState({
    project,
    executeTmlImport: pending, executeCompassImport: pending,
    executeWallsImport: pending, executeGpxImport: pending, mergeStations: pending,
    calculateFileHash: vi.fn(async () => 'hash'),
    checkDuplicateImport: vi.fn(async () => false),
    startLoading: vi.fn(() => 0), setLoadingProgress: vi.fn(), resetLoading: vi.fn(),
  });
  useUIStore.setState({
    appMode: 'survey', geometryMode: 'measured',
    dialogData: {
      gpxFile, filePath: '/tmp/c.gpx', fileHash: 'hash',
      importWaypoints: true, importTracks: true, importRoutes: true,
    },
  });
});

/** Every input and dropdown in the dialog the user could still change. */
function liveControls(): string[] {
  const controls = document.querySelectorAll<HTMLInputElement | HTMLButtonElement>(
    '[role="dialog"] :is(input, textarea, [role="combobox"])',
  );
  return [...controls]
    .filter((el) => !el.disabled && el.closest('[inert]') === null)
    .map((el) => el.dataset.testid ?? el.outerHTML);
}

const cases: Array<[name: string, dialog: ReactElement, start: string, before?: string[]]> = [
  ['TML', <TmlImportDialog tmlFile={tmlFile} filePath="/tmp/c.tml" />, 'tml-import-confirm'],
  ['Compass', <CompassImportDialog compassFile={compassFile} filePath="/tmp/c.dat" />, 'compass-import-confirm'],
  ['Walls', <WallsImportDialog wallsFile={wallsFile} filePath="/tmp/c.wpj" />, 'walls-import-confirm'],
  // Only a waypoints-only selection imports from this step.
  ['GPX selection', <GpxSelectionDialog gpxFile={gpxFile} filePath="/tmp/c.gpx" />, 'gpx-import-confirm',
    ['gpx-import-tracks', 'gpx-import-routes']],
  ['GPX placement', <GpxPlacementDialog />, 'gpx-import-confirm'],
  ['orphan placement', <OrphanPlacementDialog suggestions={[orphan(2), orphan(3)]} />, 'orphan-accept'],
];

describe('import options while the import runs', () => {
  it.each(cases)('%s takes no more changes', async (_name, dialog, start, before = []) => {
    render(dialog);
    for (const id of before) {
      const box = screen.getByTestId(id) as HTMLInputElement;
      if (box.checked) await userEvent.click(box);
    }
    const button = await screen.findByTestId(start);
    await waitFor(() => expect(button).toBeEnabled());
    expect(liveControls()).not.toEqual([]);

    await userEvent.click(button);
    await waitFor(() => expect(pending).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(liveControls()).toEqual([]);
  });
});

/**
 * Component test (#110/#391) - GPX waypoints-only import must apply the same
 * deferred-save gate as the TML/Compass/Walls dialogs: a "SYSTEM" save-failure
 * warning means the import is unsaved, so it must lead the receipt's warning
 * rows (docs/notifications.md - one event, one surface).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
  setSource: vi.fn(),
}));

import GpxSelectionDialog from './GpxSelectionDialog';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { CommandResult, GpxFile, ValidationWarning } from '../../types/commands';
import type { ImportReceipt } from '../../types/ipc/ImportReceipt';

const SAVE_WARNING: ValidationWarning = {
  code: 'SYSTEM',
  message:
    'Imported, but could not save the new project to disk: disk full. ' +
    'Your changes are unsaved - please save manually.',
  severity: 'warning',
};

// A real waypoints-only GPX import lands one line per waypoint and zero
// shots (parsers/gpx.rs) - it is NOT the #442 zero-count case (that needs
// lines_imported: 0, which this shape never produces).
const RECEIPT: ImportReceipt = {
  source_format: 'GPX',
  file_name: 'waypoints.gpx',
  lines_found: 1,
  lines_imported: 1,
  shot_count: 0,
  closures_requested: 0,
  closures_created: 0,
  unit_conversion: null,
  warnings: [],
  info: [],
  zero_datum_created: null,
};

// Synthetic: nothing landed at all. Not a shape a waypoints-only GPX import
// produces on its own (that always yields >=1 line per waypoint) - this
// stands in for whatever upstream path can report a fully empty receipt,
// exercising the #442 guard in isolation from the waypoints-only fixture.
const EMPTY_RECEIPT: ImportReceipt = {
  ...RECEIPT,
  lines_found: 0,
  lines_imported: 0,
};

const waypointsOnlyGpx: GpxFile = {
  name: 'waypoints.gpx',
  waypoints: [{ latitude: 1, longitude: 2, elevation: null, name: 'wpt-1', comment: null, time: null }],
  tracks: [],
  routes: [],
};

const ok = (warnings: ValidationWarning[], import_receipt?: ImportReceipt): CommandResult =>
  ({ success: true, error: null, warnings, line_ids: [], import_receipt } as CommandResult);

let executeGpxImport: ReturnType<typeof vi.fn>;
let calculateFileHash: ReturnType<typeof vi.fn>;
let checkDuplicateImport: ReturnType<typeof vi.fn>;
let openDialog: ReturnType<typeof vi.fn>;
let closeDialog: ReturnType<typeof vi.fn>;
let showToast: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openDialog = vi.fn();
  closeDialog = vi.fn();
  showToast = vi.fn();
  executeGpxImport = vi.fn();
  calculateFileHash = vi.fn().mockResolvedValue('hash');
  checkDuplicateImport = vi.fn().mockResolvedValue(false);
  useProjectStore.setState({ executeGpxImport, calculateFileHash, checkDuplicateImport });
  useUIStore.setState({
    openDialog,
    closeDialog,
    setView: vi.fn(),
    triggerFitToBounds: vi.fn(),
    showToast,
  });
});

describe('GpxSelectionDialog waypoints-only import (#110/#391)', () => {
  it('threads the save warning into the receipt as its leading row on a deferred-save partial success', async () => {
    executeGpxImport.mockResolvedValue(ok([SAVE_WARNING], RECEIPT));

    render(<GpxSelectionDialog gpxFile={waypointsOnlyGpx} filePath="/tmp/waypoints.gpx" />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() =>
      expect(openDialog).toHaveBeenCalledWith(
        'import-receipt',
        expect.objectContaining({
          receipt: expect.objectContaining({
            warnings: [SAVE_WARNING.message, ...RECEIPT.warnings],
          }),
        }),
      ),
    );
    expect(openDialog).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('opens the modal for a zero-count receipt even with no warnings (#442)', async () => {
    executeGpxImport.mockResolvedValue(ok([], EMPTY_RECEIPT));

    render(<GpxSelectionDialog gpxFile={waypointsOnlyGpx} filePath="/tmp/waypoints.gpx" />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() =>
      expect(openDialog).toHaveBeenCalledWith('import-receipt', { receipt: EMPTY_RECEIPT }),
    );
    expect(showToast).not.toHaveBeenCalled();
  });

  it('toasts a warning-free receipt for a realistic waypoints-only import (#411/#420)', async () => {
    executeGpxImport.mockResolvedValue(ok([], RECEIPT));

    render(<GpxSelectionDialog gpxFile={waypointsOnlyGpx} filePath="/tmp/waypoints.gpx" />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(openDialog).not.toHaveBeenCalledWith('import-receipt', expect.anything());
  });

  it('keeps the modal for a unit-converted receipt even with no warnings', async () => {
    const converted: ImportReceipt = { ...RECEIPT, unit_conversion: 'Lengths converted from feet to meters' };
    executeGpxImport.mockResolvedValue(ok([], converted));

    render(<GpxSelectionDialog gpxFile={waypointsOnlyGpx} filePath="/tmp/waypoints.gpx" />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(openDialog).toHaveBeenCalledWith('import-receipt', { receipt: converted }));
    expect(showToast).not.toHaveBeenCalled();
  });

  it('sanitizes hostile and invisible-only waypoint, track, and route names in Step 1 previews', async () => {
    const pt = { latitude: 20.1, longitude: -87.2, elevation: null, time: null };
    const hostileGpx: GpxFile = {
      name: 'Demo\u202EFile',
      waypoints: [{ ...pt, name: '\uFEFF  ', comment: null }],
      tracks: [
        { name: '\u200B', comment: null, segments: [{ points: [pt, pt] }] },
        { name: 'Main\u202E\nPath', comment: null, segments: [{ points: [pt, pt] }] },
      ],
      routes: [
        { name: '   ', comment: null, points: [{ ...pt, name: null }, { ...pt, name: null }] },
      ],
    };

    render(<GpxSelectionDialog gpxFile={hostileGpx} filePath="/tmp/hostile.gpx" />);
    expect(screen.getByText('DemoFile')).toBeInTheDocument();

    await userEvent.click(screen.getByTestId('gpx-waypoints-toggle'));
    await userEvent.click(screen.getByTestId('gpx-tracks-toggle'));
    await userEvent.click(screen.getByTestId('gpx-routes-toggle'));

    // BOM-only waypoint falls back to '-', zero-width track to Track 1, bidi/newline
    // track to 'Main Path', and whitespace-only route to Route 1.
    expect(screen.getAllByText('-').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Track 1')).toBeInTheDocument();
    expect(screen.getByText('Main Path')).toBeInTheDocument();
    expect(screen.getByText('Route 1')).toBeInTheDocument();
  });
});

/**
 * Component test (#110) - GPX import warning surfacing.
 *
 * Must surface the deferred-save partial-success warning ("imported but
 * unsaved"), but must NOT modal the routine per-shot validation warnings that
 * ride along on a fully-saved import. The helper's filtering logic is unit-tested
 * in utils/__tests__/saveFeedback.test.ts; this guards the dialog wiring.
 * (GPX has no orphan-placement step, so there's no ordering concern here.)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
  setSource: vi.fn(),
}));

import '../../i18n';
import GpxPlacementDialog from './GpxPlacementDialog';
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
const VALIDATION_WARNING: ValidationWarning = {
  code: 'LONG_SHOT',
  message: 'Shot Main: 4 \u2192 5 length 142.0m above maximum threshold 120.0m',
  severity: 'warning',
};

const emptyGpx: GpxFile = { name: 'cave.gpx', waypoints: [], tracks: [], routes: [] };

const RECEIPT: ImportReceipt = {
  source_format: 'GPX',
  file_name: 'cave.gpx',
  lines_found: 2,
  lines_imported: 2,
  shot_count: 0,
  closures_requested: 0,
  closures_created: 0,
  unit_conversion: null,
  warnings: [],
  info: [],
  zero_datum_created: null,
};

const ok = (warnings: ValidationWarning[], import_receipt?: ImportReceipt): CommandResult =>
  ({ success: true, error: null, warnings, line_ids: [], import_receipt } as CommandResult);

let executeGpxImport: ReturnType<typeof vi.fn>;
let openDialog: ReturnType<typeof vi.fn>;
let closeDialog: ReturnType<typeof vi.fn>;
let showToast: ReturnType<typeof vi.fn>;

beforeEach(() => {
  openDialog = vi.fn();
  closeDialog = vi.fn();
  showToast = vi.fn();
  executeGpxImport = vi.fn();
  useProjectStore.setState({ executeGpxImport });
  useUIStore.setState({
    openDialog,
    closeDialog,
    setView: vi.fn(),
    triggerFitToBounds: vi.fn(),
    showToast,
    dialogData: {
      gpxFile: emptyGpx,
      filePath: '/tmp/cave.gpx',
      fileHash: 'hash',
      importWaypoints: false,
      importTracks: true,
      importRoutes: true,
    },
  });
});

describe('GpxPlacementDialog warning surfacing (#110)', () => {
  it('surfaces the deferred-save warning on an otherwise-successful import', async () => {
    executeGpxImport.mockResolvedValue(ok([SAVE_WARNING]));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() =>
      expect(openDialog).toHaveBeenCalledWith('error', expect.objectContaining({ title: 'Import Warning' })),
    );
  });

  it('does NOT modal a routine validation warning on a saved import', async () => {
    executeGpxImport.mockResolvedValue(ok([VALIDATION_WARNING]));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('opens no dialog when the import fully succeeds with no warnings', async () => {
    executeGpxImport.mockResolvedValue(ok([]));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(openDialog).not.toHaveBeenCalled();
  });

  it('threads the save warning into the receipt as its leading row on a deferred-save partial success (#92)', async () => {
    executeGpxImport.mockResolvedValue(ok([SAVE_WARNING], RECEIPT));

    render(<GpxPlacementDialog />);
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

  it('toasts (does not modal) a warning-free receipt with something to show (#411/#420)', async () => {
    // Was "shows the receipt dialog" pre-#411: a receipt with counts but no
    // warnings has no decision in it, so it is now a toast, not a modal.
    executeGpxImport.mockResolvedValue(ok([], RECEIPT));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(showToast).toHaveBeenCalledTimes(1));
    expect(openDialog).not.toHaveBeenCalledWith('import-receipt', expect.anything());
  });

  it('opens the modal for a zero-count receipt even with no warnings (#442)', async () => {
    const empty: ImportReceipt = { ...RECEIPT, lines_imported: 0 };
    executeGpxImport.mockResolvedValue(ok([], empty));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(openDialog).toHaveBeenCalledWith('import-receipt', { receipt: empty }));
    expect(showToast).not.toHaveBeenCalled();
  });

  it('keeps the modal for a unit-converted receipt even with no warnings', async () => {
    const converted: ImportReceipt = { ...RECEIPT, unit_conversion: 'Lengths converted from feet to meters' };
    executeGpxImport.mockResolvedValue(ok([], converted));

    render(<GpxPlacementDialog />);
    await userEvent.click(await screen.findByTestId('gpx-import-confirm'));

    await waitFor(() => expect(openDialog).toHaveBeenCalledWith('import-receipt', { receipt: converted }));
    expect(showToast).not.toHaveBeenCalled();
  });
});

describe('GpxPlacementDialog zero-datum station picker', () => {
  it('names each station by its seeded name, through i18n', () => {
    Element.prototype.scrollIntoView = vi.fn();
    const point = { latitude: 20, longitude: -87, elevation: null, time: null };
    useUIStore.setState({
      dialogData: {
        gpxFile: { ...emptyGpx, tracks: [{ name: 'Walk', comment: null, segments: [{ points: [point, point, point] }] }] },
        filePath: '/tmp/cave.gpx',
        fileHash: 'hash',
        importWaypoints: false,
        importTracks: true,
        importRoutes: false,
      },
    });
    render(<GpxPlacementDialog />);
    fireEvent.click(screen.getByTestId('gpx-placement-zero-datum-0'));
    expect(screen.getByTestId('gpx-placement-zero-datum-0-option-0')).toHaveTextContent('Station 0 (first)');
    expect(screen.getByTestId('gpx-placement-zero-datum-0-option-1')).toHaveTextContent(/^Station 1$/);
    expect(screen.getByTestId('gpx-placement-zero-datum-0-option-2')).toHaveTextContent('Station 2 (last)');
  });
});

describe('GpxPlacementDialog inline line naming', () => {
  const ptA = { latitude: 20.1, longitude: -87.2, elevation: null, time: null };
  const ptB = { latitude: 20.2, longitude: -87.3, elevation: null, time: null };

  it('pre-fills source names, aligns multi-segment defaults, and leaves unnamed inputs blank with Auto-generated placeholder', () => {
    const gpx: GpxFile = {
      name: 'mix.gpx',
      waypoints: [],
      tracks: [
        { name: 'Surface Path', comment: null, segments: [{ points: [ptA, ptB] }] },
        { name: null, comment: null, segments: [{ points: [ptA, ptB] }] },
        { name: 'Long Trail', comment: null, segments: [{ points: [ptA, ptB] }, { points: [ptA, ptB] }] },
      ],
      routes: [
        { name: 'Planned Route', comment: null, points: [{ ...ptA, name: null }, { ...ptB, name: null }] },
        { name: null, comment: null, points: [{ ...ptA, name: null }, { ...ptB, name: null }] },
      ],
    };

    useUIStore.setState({
      dialogData: {
        gpxFile: gpx,
        filePath: '/tmp/mix.gpx',
        fileHash: 'hash',
        importWaypoints: false,
        importTracks: true,
        importRoutes: true,
      },
    });

    render(<GpxPlacementDialog />);

    expect(screen.getByTestId('gpx-placement-name-0')).toHaveValue('Surface Path');
    expect(screen.getByTestId('gpx-placement-name-1')).toHaveValue('');
    expect(screen.getByTestId('gpx-placement-name-1')).toHaveAttribute('placeholder', 'Auto-generated');
    expect(screen.getByTestId('gpx-placement-name-2')).toHaveValue('Long Trail seg 1');
    expect(screen.getByTestId('gpx-placement-name-3')).toHaveValue('Long Trail seg 2');
    expect(screen.getByTestId('gpx-placement-name-4')).toHaveValue('Planned Route');
    expect(screen.getByTestId('gpx-placement-name-5')).toHaveValue('');
    expect(screen.getByTestId('gpx-placement-name-5')).toHaveAttribute('placeholder', 'Auto-generated');
  });

  it('sends null for untouched or cleared names and trimmed overrides for edited track and route names', async () => {
    executeGpxImport.mockResolvedValue(ok([]));
    const gpx: GpxFile = {
      name: 'override.gpx',
      waypoints: [],
      tracks: [
        { name: 'Surface Path', comment: null, segments: [{ points: [ptA, ptB] }] },
        { name: 'Clear Me', comment: null, segments: [{ points: [ptA, ptB] }] },
        { name: null, comment: null, segments: [{ points: [ptA, ptB] }] },
      ],
      routes: [
        { name: 'Original Route', comment: null, points: [{ ...ptA, name: null }, { ...ptB, name: null }] },
      ],
    };

    useUIStore.setState({
      dialogData: {
        gpxFile: gpx,
        filePath: '/tmp/override.gpx',
        fileHash: 'hash',
        importWaypoints: false,
        importTracks: true,
        importRoutes: true,
      },
    });

    render(<GpxPlacementDialog />);

    // Row 0: leave untouched ("Surface Path") -> sends null so backend keeps source name
    // Row 1: clear ("Clear Me" -> "") -> sends null so backend falls back to "Clear Me"
    await userEvent.clear(screen.getByTestId('gpx-placement-name-1'));
    // Row 2: name an unnamed track with surrounding spaces -> sends trimmed override
    await userEvent.type(screen.getByTestId('gpx-placement-name-2'), '  Entry Spur  ');
    // Row 3: rename a route -> sends "North"
    const routeInput = screen.getByTestId('gpx-placement-name-3');
    await userEvent.clear(routeInput);
    await userEvent.type(routeInput, 'North');

    await userEvent.click(screen.getByTestId('gpx-import-confirm'));

    await waitFor(() => expect(executeGpxImport).toHaveBeenCalledTimes(1));
    const placements = executeGpxImport.mock.calls[0]?.[5] as Array<{ line_index: number; name: string | null }>;
    expect(placements.map((p) => ({ line_index: p.line_index, name: p.name }))).toEqual([
      { line_index: 0, name: null },
      { line_index: 1, name: null },
      { line_index: 2, name: 'Entry Spur' },
      { line_index: 3, name: 'North' },
    ]);
  });

  it('sanitizes hostile GPX source names and blocks forbidden characters typed inline', async () => {
    const gpx: GpxFile = {
      name: 'hostile.gpx',
      waypoints: [],
      tracks: [
        { name: '\uFEFF   ', comment: null, segments: [{ points: [ptA, ptB] }] },
        { name: 'Main\u202E\nPath', comment: null, segments: [{ points: [ptA, ptB] }] },
      ],
      routes: [],
    };

    useUIStore.setState({
      dialogData: {
        gpxFile: gpx,
        filePath: '/tmp/hostile.gpx',
        fileHash: 'hash',
        importWaypoints: false,
        importTracks: true,
        importRoutes: false,
      },
    });

    render(<GpxPlacementDialog />);

    // BOM-only source name normalizes to empty with Auto-generated placeholder.
    expect(screen.getByTestId('gpx-placement-name-0')).toHaveValue('');
    expect(screen.getByTestId('gpx-placement-name-0')).toHaveAttribute('placeholder', 'Auto-generated');
    // Bidi override stripped and newline converted to space (matches Rust clamp_section_name).
    expect(screen.getByTestId('gpx-placement-name-1')).toHaveValue('Main Path');

    // Typing a forbidden zero-width char flags the field and disables Import.
    fireEvent.change(screen.getByTestId('gpx-placement-name-0'), { target: { value: 'Bad\u200BName' } });
    expect(screen.getByTestId('gpx-placement-name-error-0')).toBeInTheDocument();
    expect(screen.getByTestId('gpx-import-confirm')).toBeDisabled();

    // Clearing the forbidden char restores Import.
    fireEvent.change(screen.getByTestId('gpx-placement-name-0'), { target: { value: 'Clean Name' } });
    expect(screen.queryByTestId('gpx-placement-name-error-0')).not.toBeInTheDocument();
    expect(screen.getByTestId('gpx-import-confirm')).toBeEnabled();
  });

  it('omits single-point segments and routes while preserving backend line indices for valid lines', async () => {
    executeGpxImport.mockResolvedValue(ok([]));
    const gpx: GpxFile = {
      name: 'sparse.gpx',
      waypoints: [{ ...ptA, name: 'Entry', comment: null }],
      tracks: [
        { name: 'Short Seg', comment: null, segments: [{ points: [ptA] }] },
        { name: 'Surface Path', comment: null, segments: [{ points: [ptA, ptB] }] },
      ],
      routes: [
        { name: 'Short Route', comment: null, points: [{ ...ptA, name: null }] },
        { name: 'Old Route', comment: null, points: [{ ...ptA, name: null }, { ...ptB, name: null }] },
      ],
    };

    useUIStore.setState({
      dialogData: {
        gpxFile: gpx,
        filePath: '/tmp/sparse.gpx',
        fileHash: 'hash',
        importWaypoints: true,
        importTracks: true,
        importRoutes: true,
      },
    });

    render(<GpxPlacementDialog />);

    // Only the two valid lines (Surface Path and Old Route) render.
    expect(screen.getByTestId('gpx-placement-name-0')).toHaveValue('Surface Path');
    expect(screen.getByTestId('gpx-placement-name-1')).toHaveValue('Old Route');
    expect(screen.queryByTestId('gpx-placement-name-2')).not.toBeInTheDocument();

    const routeInput = screen.getByTestId('gpx-placement-name-1');
    await userEvent.clear(routeInput);
    await userEvent.type(routeInput, 'North');
    await userEvent.click(screen.getByTestId('gpx-import-confirm'));

    await waitFor(() => expect(executeGpxImport).toHaveBeenCalledTimes(1));
    // backend indices: 0 = Entry waypoint, 1 = skipped Short Seg, 2 = Surface Path,
    // 3 = skipped Short Route, 4 = Old Route.
    const placements = executeGpxImport.mock.calls[0]?.[5] as Array<{ line_index: number; name: string | null }>;
    expect(placements.map((p) => ({ line_index: p.line_index, name: p.name }))).toEqual([
      { line_index: 2, name: null },
      { line_index: 4, name: 'North' },
    ]);
  });
});

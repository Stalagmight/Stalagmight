/**
 * Issue #842 U1: Detach on a three-way (or larger) junction must wait for
 * previews before showing options or enabling confirmation, and must fail
 * closed with an explicit error and Retry when a preview fails.
 *
 * Failure injections:
 * - Gating `previewsLoading` on `slots.length === 2` again fails the pending
 *   and staggered three-way tests (options appear prematurely, West is checked
 *   then jumps to North, and Detach is enabled while replies are pending).
 * - Removing `!targetPreview` from `canConfirm` / `handleConfirm` fails the
 *   explicit preview-failure tests (Detach becomes enabled on failed lines).
 * - Dropping `live` cancellation or `scopeKey` preservation fails the stale-
 *   response and Retry-preserves-selection tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import type { DetachLinePreview } from '../../../types/ipc.generated';
import UnmergeStationsDialog from '../UnmergeStationsDialog';
import { said } from './proseSentence';

const WEST = 1;
const NORTH = 2;
const EAST = 3;

const slot = (line_id: number, station_index: number) => ({ line_id, station_index });

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const WEST_KEEPS: DetachLinePreview = {
  name: 'N0',
  station_id: 20,
  restored: true,
  kept: true,
  lines: [
    { line_id: WEST, name: 'W1', station_id: 10, comes_off: false, joined_with: [] },
    { line_id: NORTH, name: 'N0', station_id: 20, comes_off: true, joined_with: [EAST] },
    { line_id: EAST, name: 'E0', station_id: 20, comes_off: true, joined_with: [NORTH] },
  ],
  together: [],
  rest_choices: [],
  collisions: [],
  shown_elsewhere: [],
  comments_hidden: [],
};

const NORTH_RESTORES: DetachLinePreview = {
  name: 'N0',
  station_id: 20,
  restored: true,
  kept: false,
  lines: [
    { line_id: NORTH, name: 'N0', station_id: 20, comes_off: true, joined_with: [] },
    { line_id: WEST, name: 'W1', station_id: 10, comes_off: false, joined_with: [EAST] },
    { line_id: EAST, name: 'E0', station_id: 10, comes_off: false, joined_with: [WEST] },
  ],
  together: [],
  rest_choices: [],
  collisions: [],
  shown_elsewhere: [],
  comments_hidden: [],
};

const EAST_RESTORES: DetachLinePreview = {
  name: 'E0',
  station_id: 30,
  restored: true,
  kept: false,
  lines: [
    { line_id: EAST, name: 'E0', station_id: 30, comes_off: true, joined_with: [] },
    { line_id: WEST, name: 'W1', station_id: 10, comes_off: false, joined_with: [NORTH] },
    { line_id: NORTH, name: 'N0', station_id: 10, comes_off: false, joined_with: [WEST] },
  ],
  together: [],
  rest_choices: [],
  collisions: [],
  shown_elsewhere: [],
  comments_hidden: [],
};

const COLLISION_ON_NORTH: DetachLinePreview = {
  ...NORTH_RESTORES,
  name: 'N0a',
  collisions: [
    {
      line_id: NORTH,
      name: 'N0',
      letter: { station: { id: 20, name: 'N0', home_line: NORTH }, to: 'N0a' },
      alternative: { station: { id: 29, name: 'N0', home_line: NORTH }, to: 'N0a' },
    },
  ],
};

const unmergeStations = vi.fn();
const unmergeStationPair = vi.fn();
const closeDialog = vi.fn();

function setupThreeWay(chosenLine?: number) {
  useProjectStore.setState({
    project: {
      lines: [
        { id: WEST, name: 'West', shots: [] },
        { id: NORTH, name: 'North', shots: [] },
        { id: EAST, name: 'East', shots: [] },
      ],
    },
    surveyData: null,
    stations: [
      { station_ref: slot(WEST, 1), id: 10, name: 'W1', merged_with: [slot(NORTH, 0), slot(EAST, 0)] },
      { station_ref: slot(NORTH, 0), id: 10, name: 'N0', merged_with: [slot(WEST, 1), slot(EAST, 0)] },
      { station_ref: slot(EAST, 0), id: 10, name: 'E0', merged_with: [slot(WEST, 1), slot(NORTH, 0)] },
    ],
    unmergeStations,
    unmergeStationPair,
  } as never);
  useUIStore.setState({
    closeDialog,
    dialogData: {
      stationRef: slot(WEST, 1),
      mergedStations: [slot(NORTH, 0), slot(EAST, 0)],
      ...(chosenLine !== undefined ? { chosenLine } : {}),
    },
  } as never);
}

beforeEach(() => {
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  vi.clearAllMocks();
  unmergeStations.mockResolvedValue({ success: true });
  unmergeStationPair.mockResolvedValue({ success: true });
  setupThreeWay();
});

describe('Detach preview gating on three-way junctions (U1)', () => {
  it('waits with options hidden and Detach disabled while all three previews are pending, then selects North directly', async () => {
    const replies = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => replies.get(args.lineId)!.promise);

    render(<UnmergeStationsDialog />);

    // Pending state: no premature options (West is never briefly selected),
    // loading status visible, Detach disabled, early clicks send nothing.
    expect(said(screen.getByTestId('unmerge-stations-lead'))).toContain('W1 is where 3 lines meet.');
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`unmerge-station-option-${WEST}-1`)).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-${NORTH}-0`)).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-${EAST}-0`)).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    expect(unmergeStations).not.toHaveBeenCalled();
    expect(unmergeStationPair).not.toHaveBeenCalled();

    // Release all three replies together: North becomes selected directly and outcome appears.
    await act(async () => {
      replies.get(WEST)!.resolve(WEST_KEEPS);
      replies.get(NORTH)!.resolve(NORTH_RESTORES);
      replies.get(EAST)!.resolve(EAST_RESTORES);
      await Promise.all(Array.from(replies.values(), (d) => d.promise));
    });

    expect(screen.queryByTestId('unmerge-stations-loading')).toBeNull();
    expect(screen.getByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.getByTestId(`unmerge-station-option-${WEST}-1`)).not.toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back N0 (Station ID 20).');
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('stays waiting across staggered replies until the last line settles', async () => {
    const replies = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => replies.get(args.lineId)!.promise);

    render(<UnmergeStationsDialog />);

    // 1st reply (West) arrives: still waiting.
    await act(async () => {
      replies.get(WEST)!.resolve(WEST_KEEPS);
      await replies.get(WEST)!.promise;
    });
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`unmerge-station-option-${WEST}-1`)).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    // 2nd reply (East) arrives: still waiting for North.
    await act(async () => {
      replies.get(EAST)!.resolve(EAST_RESTORES);
      await replies.get(EAST)!.promise;
    });
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();
    expect(screen.queryByTestId(`unmerge-station-option-${EAST}-0`)).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    // 3rd reply (North) arrives: North is preselected and Detach enables.
    await act(async () => {
      replies.get(NORTH)!.resolve(NORTH_RESTORES);
      await replies.get(NORTH)!.promise;
    });
    expect(screen.queryByTestId('unmerge-stations-loading')).toBeNull();
    expect(screen.getByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('waits for collision answers before allowing Detach on a three-way junction, then sends chosen renames', async () => {
    const replies = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => replies.get(args.lineId)!.promise);

    render(<UnmergeStationsDialog />);

    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    expect(unmergeStations).not.toHaveBeenCalled();
    expect(unmergeStationPair).not.toHaveBeenCalled();

    await act(async () => {
      replies.get(WEST)!.resolve(WEST_KEEPS);
      replies.get(NORTH)!.resolve(COLLISION_ON_NORTH);
      replies.get(EAST)!.resolve(EAST_RESTORES);
      await Promise.all(Array.from(replies.values(), (d) => d.promise));
    });

    expect(screen.getByTestId('unmerge-stations-collision-0')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('unmerge-stations-collision-0-alternative'));
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));

    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(unmergeStationPair).toHaveBeenCalledWith(slot(WEST, 1), slot(NORTH, 0), {
      renames: [{ station_id: 29, name: 'N0a' }],
    });
  });

  it('respects chosenLine after previews settle while still waiting during pending delivery', async () => {
    setupThreeWay(EAST);
    const replies = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => replies.get(args.lineId)!.promise);

    render(<UnmergeStationsDialog />);
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    await act(async () => {
      replies.get(WEST)!.resolve(WEST_KEEPS);
      replies.get(NORTH)!.resolve(NORTH_RESTORES);
      replies.get(EAST)!.resolve(EAST_RESTORES);
      await Promise.all(Array.from(replies.values(), (d) => d.promise));
    });

    expect(screen.getByTestId(`unmerge-station-option-${EAST}-0`)).toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back E0 (Station ID 30).');
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('handles partial preview failure: disables Detach on the failed line, allows switching to a working line, and preserves selection across Retry', async () => {
    let failNorth = true;
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) => {
      if (args.lineId === NORTH && failNorth) {
        throw new Error('Preview calculation timed out');
      }
      if (args.lineId === WEST) return WEST_KEEPS;
      if (args.lineId === NORTH) return NORTH_RESTORES;
      return EAST_RESTORES;
    });

    render(<UnmergeStationsDialog />);

    // East succeeds and comes off alone, so East is preselected and enabled.
    expect(await screen.findByTestId(`unmerge-station-option-${EAST}-0`)).toBeChecked();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
    expect(screen.getByTestId(`unmerge-station-option-failed-${NORTH}-0`)).toBeInTheDocument();
    expect(screen.queryByTestId(`unmerge-station-option-failed-${EAST}-0`)).toBeNull();

    // Switching to the failed line (North) shows the explicit error + Retry and disables Detach.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${NORTH}-0`));
    expect(said(screen.getByTestId('unmerge-stations-preview-error'))).toContain('Preview calculation timed out');
    expect(screen.queryByTestId('unmerge-stations-explain')).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    // Switching back to West (succeeded) clears the error and enables Detach.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${WEST}-1`));
    expect(screen.queryByTestId('unmerge-stations-preview-error')).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();

    // Switch back to North and click Retry: North stays selected and recovers.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${NORTH}-0`));
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    failNorth = false;
    fireEvent.click(screen.getByTestId('unmerge-stations-preview-retry'));

    expect(await screen.findByTestId('unmerge-stations-comes-back')).toBeInTheDocument();
    expect(screen.getByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.queryByTestId('unmerge-stations-preview-error')).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-failed-${NORTH}-0`)).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('handles total preview failure: shows explicit error, keeps Detach disabled, and Retry applies default selection on recovery', async () => {
    let shouldFail = true;
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) => {
      if (shouldFail) throw new Error('Survey lock busy');
      if (args.lineId === WEST) return WEST_KEEPS;
      if (args.lineId === NORTH) return NORTH_RESTORES;
      return EAST_RESTORES;
    });

    render(<UnmergeStationsDialog />);

    expect(await screen.findByTestId('unmerge-stations-preview-error')).toBeInTheDocument();
    expect(said(screen.getByTestId('unmerge-stations-preview-error'))).toContain('Survey lock busy');
    expect(screen.getByTestId(`unmerge-station-option-${WEST}-1`)).toBeChecked();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    // Early/disabled click sends nothing.
    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    expect(unmergeStations).not.toHaveBeenCalled();
    expect(unmergeStationPair).not.toHaveBeenCalled();

    // Retry without picking a line recovers and applies defaultDetachSlot (North).
    shouldFail = false;
    fireEvent.click(screen.getByTestId('unmerge-stations-preview-retry'));

    expect(await screen.findByTestId('unmerge-stations-comes-back')).toBeInTheDocument();
    expect(screen.getByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
  });

  it('treats an empty/undefined preview payload as a preview failure rather than crashing or enabling Detach', async () => {
    invokeIpc.mockResolvedValue(undefined);

    render(<UnmergeStationsDialog />);

    expect(await screen.findByTestId('unmerge-stations-preview-error')).toBeInTheDocument();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();
  });

  it('ignores stale preview replies after a junction change', async () => {
    const firstBatch = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    let batch = 1;
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => {
      if (batch === 1) return firstBatch.get(args.lineId)!.promise;
      if (args.lineId === WEST) return Promise.resolve(WEST_KEEPS);
      if (args.lineId === NORTH) return Promise.resolve(NORTH_RESTORES);
      return Promise.resolve(EAST_RESTORES);
    });

    render(<UnmergeStationsDialog />);
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();

    // Switch dialog target to East as chosenLine before firstBatch resolves.
    batch = 2;
    act(() => {
      setupThreeWay(EAST);
    });

    expect(await screen.findByTestId(`unmerge-station-option-${EAST}-0`)).toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back E0 (Station ID 30).');

    // Now resolve the stale firstBatch with conflicting previews: must be ignored.
    await act(async () => {
      firstBatch.get(WEST)!.resolve(WEST_KEEPS);
      firstBatch.get(NORTH)!.resolve(COLLISION_ON_NORTH);
      firstBatch.get(EAST)!.resolve({ ...EAST_RESTORES, name: 'STALE', station_id: 999 });
      await Promise.all(Array.from(firstBatch.values(), (d) => d.promise));
    });

    expect(screen.getByTestId(`unmerge-station-option-${EAST}-0`)).toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back E0 (Station ID 30).');
    expect(screen.queryByText(/STALE/)).toBeNull();
  });
});

/**
 * Detach on a three-way (or larger) junction must wait for previews before
 * showing options or enabling confirmation, and must fail closed with an
 * explicit error and Retry when a preview fails.
 *
 * Failure injections:
 * - Gating `previewsLoading` on `slots.length === 2` fails the pending and
 *   staggered three-way tests (options appear prematurely, West is checked
 *   then jumps to North, and Detach is enabled while replies are pending).
 * - Removing `targetPreview !== null` from `canConfirm` / `handleConfirm`
 *   fails the explicit preview-failure tests.
 * - Deleting `if (scopeChanged)` fails the partial-failure Retry test on
 *   EAST (defaultDetachSlot would snap back to NORTH).
 * - Dropping `projectKey` from `requestKey` or `live` cancellation fails
 *   the stale-project and junction-change tests.
 * - Re-running the preview effect or clearing `error` on `stations` array
 *   churn fails the mid-submit backend refusal test; omitting submit guards
 *   on the `restKeep` effect/preview fails the mid-submit `restKeep` test.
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

describe('Detach preview gating on three-way junctions', () => {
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

  it('handles partial preview failure: disables Detach on the failed line, allows switching to a working line, and preserves non-default selection across Retry', async () => {
    let failEast = true;
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) => {
      if (args.lineId === EAST && failEast) {
        throw new Error('Preview calculation timed out');
      }
      if (args.lineId === WEST) return WEST_KEEPS;
      if (args.lineId === NORTH) return NORTH_RESTORES;
      return EAST_RESTORES;
    });

    render(<UnmergeStationsDialog />);

    // North succeeds and is the first comes-off-alone line, so North is preselected and enabled.
    expect(await screen.findByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();
    expect(screen.getByTestId(`unmerge-station-option-failed-${EAST}-0`)).toBeInTheDocument();
    expect(screen.queryByTestId(`unmerge-station-option-failed-${NORTH}-0`)).toBeNull();

    // Switching to the failed line (East) shows the explicit error + Retry and disables Detach.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${EAST}-0`));
    expect(said(screen.getByTestId('unmerge-stations-preview-error'))).toContain('Preview calculation timed out');
    expect(screen.queryByTestId('unmerge-stations-explain')).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    // Switching back to West (succeeded) clears the error and enables Detach.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${WEST}-1`));
    expect(screen.queryByTestId('unmerge-stations-preview-error')).toBeNull();
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeEnabled();

    // Switch back to East (non-default!) and click Retry: East must stay selected
    // when it recovers instead of defaultDetachSlot snapping back to North.
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${EAST}-0`));
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();

    failEast = false;
    fireEvent.click(screen.getByTestId('unmerge-stations-preview-retry'));

    expect(await screen.findByTestId('unmerge-stations-comes-back')).toBeInTheDocument();
    expect(screen.getByTestId(`unmerge-station-option-${EAST}-0`)).toBeChecked();
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back E0 (Station ID 30).');
    expect(screen.queryByTestId('unmerge-stations-preview-error')).toBeNull();
    expect(screen.queryByTestId(`unmerge-station-option-failed-${EAST}-0`)).toBeNull();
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

  it('drops in-flight preview replies when project identity changes mid-flight', async () => {
    const staleReplies = new Map<number, Deferred<DetachLinePreview>>([
      [WEST, deferred()],
      [NORTH, deferred()],
      [EAST, deferred()],
    ]);
    let batch = 1;
    invokeIpc.mockImplementation((_cmd: string, args: { lineId: number }) => {
      if (batch === 1) return staleReplies.get(args.lineId)!.promise;
      if (args.lineId === WEST) return Promise.resolve(WEST_KEEPS);
      if (args.lineId === NORTH) return Promise.resolve(NORTH_RESTORES);
      return Promise.resolve(EAST_RESTORES);
    });

    render(<UnmergeStationsDialog />);
    expect(screen.getByTestId('unmerge-stations-loading')).toBeInTheDocument();

    batch = 2;
    act(() => {
      useProjectStore.setState((state) => ({
        ...state,
        project: { ...state.project!, modified_at: '2026-12-21T10:00:00Z' },
      }));
    });

    expect(await screen.findByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();

    await act(async () => {
      staleReplies.get(WEST)!.resolve(WEST_KEEPS);
      staleReplies.get(NORTH)!.resolve({ ...NORTH_RESTORES, name: 'OLD_PROJECT', station_id: 777 });
      staleReplies.get(EAST)!.resolve(EAST_RESTORES);
      await Promise.all(Array.from(staleReplies.values(), (d) => d.promise));
    });

    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('It gets back N0 (Station ID 20).');
    expect(screen.queryByText(/OLD_PROJECT/)).toBeNull();
  });

  it('keeps backend refusal error visible and avoids refetching when stations refreshes during submit', async () => {
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number }) => {
      if (args.lineId === WEST) return WEST_KEEPS;
      if (args.lineId === NORTH) return NORTH_RESTORES;
      return EAST_RESTORES;
    });
    unmergeStationPair.mockImplementation(async () => {
      // Simulate executeCommandInner calling refreshProjectState() before returning refusal.
      useProjectStore.setState((state) => ({ ...state, stations: [...state.stations] }));
      return { success: false, error: 'Junction changed before detach' };
    });

    render(<UnmergeStationsDialog />);
    expect(await screen.findByTestId(`unmerge-station-option-${NORTH}-0`)).toBeChecked();
    const callsAfterMount = invokeIpc.mock.calls.length;

    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));

    expect(await screen.findByText('Junction changed before detach')).toBeInTheDocument();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(invokeIpc.mock.calls.length).toBe(callsAfterMount);
  });

  it('renders fallback preview-failure message without a trailing colon for whitespace or control-only errors', async () => {
    invokeIpc.mockRejectedValue(new Error('  \x01  '));

    render(<UnmergeStationsDialog />);

    const alert = await screen.findByTestId('unmerge-stations-preview-error');
    const text = said(alert);
    expect(text).toContain('Could not check what detaching West would change.');
    expect(text).not.toContain('change:');
    expect(screen.getByTestId('unmerge-stations-confirm')).toBeDisabled();
  });

  it('does not refetch or flash default restKeep preview when project modified_at updates mid-submit', async () => {
    const westWithRest: DetachLinePreview = {
      ...WEST_KEEPS,
      rest_default: 20,
      rest_choices: [
        { id: 20, name: 'N0', home_line: NORTH },
        { id: 30, name: 'E0', home_line: EAST },
      ],
    };
    const westPickedEast: DetachLinePreview = {
      ...westWithRest,
      name: 'E0',
      station_id: 30,
    };
    invokeIpc.mockImplementation(async (_cmd: string, args: { lineId: number; restKeep?: number }) => {
      if (args.lineId === WEST && args.restKeep === 30) return westPickedEast;
      if (args.lineId === WEST) return westWithRest;
      if (args.lineId === NORTH) return NORTH_RESTORES;
      return EAST_RESTORES;
    });

    const finishSubmit = deferred<{ success: boolean }>();
    unmergeStations.mockImplementation(async () => {
      // Simulate executeCommandInner refreshing project.modified_at before returning.
      useProjectStore.setState((state) => ({
        ...state,
        project: { ...state.project!, modified_at: '2026-12-21T12:00:00Z' },
      }));
      return finishSubmit.promise;
    });

    render(<UnmergeStationsDialog />);
    await screen.findByTestId(`unmerge-station-option-${NORTH}-0`);
    fireEvent.click(screen.getByTestId(`unmerge-station-option-${WEST}-1`));
    await screen.findByTestId('unmerge-stations-rest');
    fireEvent.click(screen.getByTestId('unmerge-stations-rest-30'));
    await waitFor(() =>
      expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('They get back E0 (Station ID 30).'),
    );
    const callsBeforeSubmit = invokeIpc.mock.calls.length;

    fireEvent.click(screen.getByTestId('unmerge-stations-confirm'));
    await waitFor(() => expect(unmergeStations).toHaveBeenCalledTimes(1));

    // While submit is still awaiting completion after modified_at bumped:
    // no extra preview_detach_line calls and no flash back to N0.
    expect(invokeIpc.mock.calls.length).toBe(callsBeforeSubmit);
    expect(said(screen.getByTestId('unmerge-stations-comes-back'))).toContain('They get back E0 (Station ID 30).');

    await act(async () => {
      finishSubmit.resolve({ success: true });
      await finishSubmit.promise;
    });
    expect(closeDialog).toHaveBeenCalledTimes(1);
    expect(invokeIpc.mock.calls.length).toBe(callsBeforeSubmit);
  });
});

/**
 * Issue #842 (U9): DeleteShotChoiceDialog must gate Shift Geometry on a
 * successful preview for the current shot, ignore stale replies after a rapid
 * target switch, and handle preview failures explicitly with Retry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeleteShotImpact } from '../../../types/commands';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import DeleteShotChoiceDialog from '../DeleteShotChoiceDialog';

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

const MAIN = 3;
const SIDE = 8;
const ref = (line_id: number, station_index: number) => ({ line_id, station_index });
const makeImpact = (overrides: Partial<DeleteShotImpact> = {}): DeleteShotImpact => ({
  removed_station: ref(MAIN, 2),
  removed_merges: [],
  removed_closures: [],
  closure_to_merge: [],
  shift_blocked: false,
  shift_blocked_reasons: [],
  split_closure_to_merge: [],
  split_max_move_m: 0,
  ...overrides,
});

const deleteShot = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  deleteShot.mockResolvedValue({ success: true });
  useProjectStore.setState({
    project: {
      lines: [
        { id: MAIN, name: 'Main Line', shots: [{ id: 30 }, { id: 31 }, { id: 32 }, { id: 33 }] },
        { id: SIDE, name: 'Side', shots: [{ id: 80 }] },
      ],
      station_merges: [],
    },
    surveyData: null,
    stations: [],
    isShotFrozen: () => false,
    deleteShot,
  } as never);
  useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 31, lineName: 'Main Line' } } as never);
});

describe('DeleteShotChoiceDialog preview gating (#842 U9)', () => {
  it('keeps Shift Geometry disabled while preview is pending and enables it once the current preview arrives', async () => {
    const pending = deferred<DeleteShotImpact>();
    invokeIpc.mockReturnValueOnce(pending.promise);

    render(<DeleteShotChoiceDialog />);

    const shiftBtn = screen.getByTestId('delete-shot-choice-shift');
    const splitBtn = screen.getByTestId('delete-shot-choice-split');
    expect(shiftBtn).toBeDisabled();
    expect(shiftBtn).toHaveAttribute('title', 'Checking shot deletion impact...');
    expect(splitBtn).toBeEnabled();
    expect(screen.getByTestId('delete-shot-choice-loading')).toHaveTextContent('Checking shot deletion impact...');

    fireEvent.click(shiftBtn);
    expect(deleteShot).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve(
        makeImpact({
          removed_merges: [{ station_a: ref(MAIN, 2), station_b: ref(SIDE, 0) }],
        }),
      );
    });

    await waitFor(() => expect(shiftBtn).toBeEnabled());
    expect(screen.queryByTestId('delete-shot-choice-loading')).toBeNull();
    expect(screen.getByText('If you choose Shift Geometry, these relationships will update:')).toBeInTheDocument();
  });

  it('ignores stale preview replies and resets Shift Geometry immediately when the selected shot changes', async () => {
    const first = deferred<DeleteShotImpact>();
    const second = deferred<DeleteShotImpact>();
    invokeIpc.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    render(<DeleteShotChoiceDialog />);
    expect(invokeIpc).toHaveBeenCalledWith('preview_delete_shot', { lineId: MAIN, shotId: 31 }, expect.anything());
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();

    // Switch target to shot 32 while shot 31's preview is still in flight.
    act(() => {
      useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 32, lineName: 'Main Line' } } as never);
    });
    expect(invokeIpc).toHaveBeenCalledWith('preview_delete_shot', { lineId: MAIN, shotId: 32 }, expect.anything());
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();

    // Old shot 31 reply arrives late as unblocked - must be completely ignored.
    await act(async () => {
      first.resolve(
        makeImpact({
          removed_merges: [{ station_a: ref(MAIN, 2), station_b: ref(SIDE, 0) }],
          shift_blocked: false,
        }),
      );
    });

    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();
    expect(screen.queryByText('If you choose Shift Geometry, these relationships will update:')).toBeNull();

    // Current shot 32 reply arrives as blocked - dialog explains why and keeps Shift disabled.
    await act(async () => {
      second.resolve(
        makeImpact({
          shift_blocked: true,
          shift_blocked_reasons: ['A datum holds shot 32.'],
        }),
      );
    });

    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift-blocked')).toBeInTheDocument());
    expect(screen.getByText('A datum holds shot 32.')).toBeInTheDocument();
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();
  });

  it('ignores a late stale error after switching to a new shot and disables Shift immediately when leaving a loaded shot', async () => {
    const first = deferred<DeleteShotImpact>();
    const second = deferred<DeleteShotImpact>();
    const third = deferred<DeleteShotImpact>();
    invokeIpc
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);

    render(<DeleteShotChoiceDialog />);

    // Shot 31 loads as unblocked -> Shift becomes enabled.
    await act(async () => {
      first.resolve(makeImpact({ shift_blocked: false }));
    });
    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift')).toBeEnabled());

    // Switch to shot 32 -> Shift must immediately disable before shot 32 resolves.
    act(() => {
      useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 32, lineName: 'Main Line' } } as never);
    });
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();

    // Switch again to shot 33 before shot 32 finishes.
    act(() => {
      useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 33, lineName: 'Main Line' } } as never);
    });

    // Shot 32 rejects late -> must not poison shot 33 with an error banner.
    await act(async () => {
      second.reject(new Error('stale shot 32 failure'));
    });
    expect(screen.queryByTestId('delete-shot-choice-impact-error')).toBeNull();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();

    // Shot 33 resolves cleanly.
    await act(async () => {
      third.resolve(makeImpact({ shift_blocked: false }));
    });
    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift')).toBeEnabled());
  });

  it('keeps Shift Geometry disabled on preview error and allows recovering via Retry', async () => {
    invokeIpc
      .mockRejectedValueOnce(new Error('Backend preview timeout'))
      .mockResolvedValueOnce(makeImpact({ shift_blocked: false }));

    render(<DeleteShotChoiceDialog />);

    const errorBanner = await screen.findByTestId('delete-shot-choice-impact-error');
    expect(errorBanner).toHaveTextContent('Shift Geometry is unavailable until the shot deletion impact loads.');
    expect(errorBanner).toHaveTextContent('Backend preview timeout');

    const shiftBtn = screen.getByTestId('delete-shot-choice-shift');
    expect(shiftBtn).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-split')).toBeEnabled();
    fireEvent.click(shiftBtn);
    expect(deleteShot).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('delete-shot-choice-retry-preview'));

    await waitFor(() => expect(shiftBtn).toBeEnabled());
    expect(screen.queryByTestId('delete-shot-choice-impact-error')).toBeNull();
    expect(invokeIpc).toHaveBeenCalledTimes(2);
  });
});

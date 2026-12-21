/**
 * DeleteShotChoiceDialog must gate Shift Geometry on a successful preview for
 * the current project and shot, ignore stale replies after a rapid target
 * switch or project mutation, handle preview failures explicitly with Retry,
 * and reactively disable mutations when editing is blocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DeleteShotImpact } from '../../../types/commands';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));

import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore, type SpeleoLinkState } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import DeleteShotChoiceDialog from '../DeleteShotChoiceDialog';

function makeSpeleoLink(editState: SpeleoLinkState['editState']): SpeleoLinkState {
  return {
    permission: 'READ_AND_WRITE',
    editState,
    lockHolder: editState === 'editing' ? 'diver@example.com' : null,
    lockedByOther: false,
    hasUnpushedEdits: false,
    unwound: false,
    undoMode: 'full',
    remoteState: 'up_to_date',
    noAccess: false,
    serverError: null,
  };
}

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
const openDialog = vi.fn();
const closeDialog = vi.fn();
const clearSelection = vi.fn();
const initialUI = useUIStore.getState();
const initialSpeleo = useSpeleoStore.getState();
const initialProject = useProjectStore.getState();

function makeProject(createdAt = '2026-01-01T00:00:00Z', modifiedAt = '2026-01-01T00:00:00Z') {
  return {
    created_at: createdAt,
    modified_at: modifiedAt,
    lines: [
      { id: MAIN, name: 'Main Line', shots: [{ id: 30 }, { id: 31 }, { id: 32 }, { id: 33 }] },
      { id: SIDE, name: 'Side', shots: [{ id: 80 }] },
    ],
    station_merges: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  deleteShot.mockResolvedValue({ success: true });
  useSpeleoStore.setState({ projectLinkKind: 'local', link: null } as never);
  useProjectStore.setState({
    project: makeProject(),
    fileReadOnlyReason: null,
    surveyData: null,
    stations: [],
    isShotFrozen: () => false,
    deleteShot,
  } as never);
  useUIStore.setState({
    appMode: 'survey',
    geometryMode: 'measured',
    openDialog,
    closeDialog,
    clearSelection,
    dialogData: { lineId: MAIN, shotId: 31, lineName: 'Main Line' },
  } as never);
});

afterEach(() => {
  useUIStore.setState(initialUI, true);
  useSpeleoStore.setState(initialSpeleo, true);
  useProjectStore.setState(initialProject, true);
});

describe('DeleteShotChoiceDialog preview gating', () => {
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

  it('invalidates cached previews and drops in-flight replies when project identity changes', async () => {
    const first = deferred<DeleteShotImpact>();
    const second = deferred<DeleteShotImpact>();
    const third = deferred<DeleteShotImpact>();
    invokeIpc
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);

    render(<DeleteShotChoiceDialog />);

    // Initial preview resolves unblocked.
    await act(async () => {
      first.resolve(makeImpact({ shift_blocked: false }));
    });
    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift')).toBeEnabled());

    // Project mutates (modified_at advances) with the same lineId/shotId: cached preview must invalidate immediately.
    act(() => {
      useProjectStore.setState({ project: makeProject('2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z') } as never);
    });
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();

    // Another project loads (created_at changes) while second preview is still in flight.
    act(() => {
      useProjectStore.setState({ project: makeProject('2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z') } as never);
    });

    // Late reply from the previous project version must be dropped.
    await act(async () => {
      second.resolve(makeImpact({ shift_blocked: false }));
    });
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();

    // Current project preview resolves as blocked.
    await act(async () => {
      third.resolve(makeImpact({ shift_blocked: true, shift_blocked_reasons: ['Loop holds shot 31.'] }));
    });
    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift-blocked')).toBeInTheDocument());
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

  it('disables Shift Geometry and Split Line reactively when the view or project becomes read-only while open', async () => {
    invokeIpc.mockResolvedValueOnce(makeImpact({ shift_blocked: false }));
    render(<DeleteShotChoiceDialog />);

    const shiftBtn = screen.getByTestId('delete-shot-choice-shift');
    const splitBtn = screen.getByTestId('delete-shot-choice-split');
    await waitFor(() => expect(shiftBtn).toBeEnabled());
    expect(splitBtn).toBeEnabled();

    // Closures Computed View disables both Shift and Split.
    act(() => {
      useUIStore.setState({ geometryMode: 'closureAdjusted' });
    });

    expect(shiftBtn).toBeDisabled();
    expect(splitBtn).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-readonly-notice')).toHaveTextContent(
      'Editing is disabled in the current view.',
    );
    fireEvent.click(shiftBtn);
    fireEvent.click(splitBtn);
    expect(deleteShot).not.toHaveBeenCalled();
    expect(openDialog).not.toHaveBeenCalled();

    // Returning to Raw Data View re-enables both.
    act(() => {
      useUIStore.setState({ geometryMode: 'measured' });
    });
    expect(shiftBtn).toBeEnabled();
    expect(splitBtn).toBeEnabled();
    expect(screen.queryByTestId('delete-shot-choice-readonly-notice')).toBeNull();

    // Plan mode also disables both with the view message.
    act(() => {
      useUIStore.setState({ appMode: 'plan' });
    });
    expect(shiftBtn).toBeDisabled();
    expect(splitBtn).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-readonly-notice')).toHaveTextContent(
      'Editing is disabled in the current view.',
    );

    // Project read-only (SpeleoDB read-only or newer file) shows the project message.
    act(() => {
      useUIStore.setState({ appMode: 'survey' });
      useSpeleoStore.setState({ projectLinkKind: 'remote', link: makeSpeleoLink('read-only') });
    });
    expect(shiftBtn).toBeDisabled();
    expect(splitBtn).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-readonly-notice')).toHaveTextContent(
      'This project is open read-only, so shots cannot be deleted.',
    );

    act(() => {
      useSpeleoStore.setState({ projectLinkKind: 'local', link: null });
      useProjectStore.setState({ fileReadOnlyReason: 'Newer schema feature' });
    });
    expect(shiftBtn).toBeDisabled();
    expect(splitBtn).toBeDisabled();
    expect(screen.getByTestId('delete-shot-choice-readonly-notice')).toHaveTextContent(
      'This project is open read-only, so shots cannot be deleted.',
    );
  });

  it('does not re-fetch preview_delete_shot or flash loading/error while a Shift Geometry delete updates modified_at', async () => {
    const deleteDeferred = deferred<{ success: boolean }>();
    invokeIpc.mockResolvedValueOnce(makeImpact({ shift_blocked: false }));
    deleteShot.mockImplementationOnce(() => {
      // Simulate refreshProjectState committing updated modified_at before deleteShot resolves.
      useProjectStore.setState({ project: makeProject('2026-01-01T00:00:00Z', '2026-01-01T00:10:00Z') } as never);
      return deleteDeferred.promise;
    });

    render(<DeleteShotChoiceDialog />);
    const shiftBtn = screen.getByTestId('delete-shot-choice-shift');
    await waitFor(() => expect(shiftBtn).toBeEnabled());
    expect(invokeIpc).toHaveBeenCalledTimes(1);

    fireEvent.click(shiftBtn);

    // While deleteShot is in flight with the bumped modified_at, no extra preview runs and no loading/error flashes.
    expect(invokeIpc).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('delete-shot-choice-loading')).toBeNull();
    expect(screen.queryByTestId('delete-shot-choice-impact-error')).toBeNull();

    await act(async () => {
      deleteDeferred.resolve({ success: true });
    });

    await waitFor(() => expect(closeDialog).toHaveBeenCalledTimes(1));
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(invokeIpc).toHaveBeenCalledTimes(1);
  });

  it('clears a prior preview error when switching A -> B -> A before B settles', async () => {
    const secondB = deferred<DeleteShotImpact>();
    const retryA = deferred<DeleteShotImpact>();
    invokeIpc
      .mockRejectedValueOnce(new Error('Initial failure on shot 31'))
      .mockReturnValueOnce(secondB.promise)
      .mockReturnValueOnce(retryA.promise);

    render(<DeleteShotChoiceDialog />);
    await screen.findByTestId('delete-shot-choice-impact-error');

    // Switch to shot 32 (pending), then back to shot 31 before shot 32 settles.
    act(() => {
      useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 32, lineName: 'Main Line' } } as never);
    });
    act(() => {
      useUIStore.setState({ dialogData: { lineId: MAIN, shotId: 31, lineName: 'Main Line' } } as never);
    });

    // Shot 31's old error must be cleared while its fresh preview is in flight.
    expect(screen.queryByTestId('delete-shot-choice-impact-error')).toBeNull();
    expect(screen.getByTestId('delete-shot-choice-loading')).toBeInTheDocument();
    expect(screen.getByTestId('delete-shot-choice-shift')).toBeDisabled();

    await act(async () => {
      retryA.resolve(makeImpact({ shift_blocked: false }));
    });
    await waitFor(() => expect(screen.getByTestId('delete-shot-choice-shift')).toBeEnabled());
  });
});

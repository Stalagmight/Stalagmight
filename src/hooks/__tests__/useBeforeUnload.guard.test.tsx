/**
 * [#270 - bug 1] The OS window X must go through the app's OWN exit guard.
 *
 * The window X never reaches `quitApp`: it arrives as a `tauri://close-requested`
 * event, and this hook was the only listener. Its `shouldBlock` argument covered
 * an in-flight import and a dirty dive plan and nothing else, so closing via X
 * destroyed the window - discarding unsaved-to-disk work and unpushed SpeleoDB
 * edits with no prompt at all, while the menu Quit prompted for both.
 *
 * These lock the wiring: the guard runs on every close request, an opened dialog
 * aborts the close, and the quit that dialog then issues is not re-guarded (which
 * would loop forever, since a discard deliberately leaves the store dirty).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

const listeners = vi.hoisted(() => [] as Array<() => Promise<void> | void>);
const unlisten = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (_name: string, cb: () => Promise<void>) => {
    listeners.push(cb);
    return unlisten;
  }),
}));

const destroyMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ destroy: destroyMock, close: vi.fn(async () => {}) }),
}));

// The tier-1 question is the in-app exit confirm now, not the native one.
const confirmMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../utils/exitConfirm', () => ({ askExitConfirm: confirmMock }));

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

const showToastMock = vi.hoisted(() => vi.fn());
vi.mock('../../store/uiStore', () => ({
  useUIStore: { getState: () => ({ showToast: showToastMock }) },
}));

import { useBeforeUnload } from '../useBeforeUnload';
import {
  performQuit,
  resetQuitConfirmationForTests,
  requestUpdateRestart,
  resetUpdateRestartForTests,
} from '../../utils/quit';
import { useUpdateStore } from '../../store/updateStore';
import { registerWorkspaceDraft } from '../../utils/workspaceDrafts';

function Harness({
  shouldBlock,
  guard,
  onConfirm,
}: {
  shouldBlock: boolean;
  guard: () => boolean | Promise<boolean>;
  onConfirm?: () => Promise<void>;
}) {
  useBeforeUnload(shouldBlock, 'discard?', onConfirm, guard);
  return null;
}

/** Fire the close-requested event the OS window X produces. */
async function pressWindowX(): Promise<void> {
  for (const cb of [...listeners]) await cb();
}

beforeEach(() => {
  listeners.length = 0;
  destroyMock.mockClear();
  destroyMock.mockResolvedValue(undefined);
  unlisten.mockClear();
  confirmMock.mockClear();
  confirmMock.mockResolvedValue(true);
  resetQuitConfirmationForTests();
  resetUpdateRestartForTests();
  invokeIpcMock.mockReset();
  invokeIpcMock.mockResolvedValue(undefined);
  showToastMock.mockClear();
  useUpdateStore.getState().reset();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

/** IPC calls other than the close acknowledgement every close request sends. */
const callsBesidesAck = () => invokeIpcMock.mock.calls.filter(([command]) => command !== 'ack_close_request');

/** Rejects the next install; every other call (the close acknowledgement) resolves. */
function rejectNextInstall(error: unknown): void {
  let pending = true;
  invokeIpcMock.mockImplementation((command: string) => {
    if (pending && command === 'install_app_update_and_restart') {
      pending = false;
      return Promise.reject(error);
    }
    return Promise.resolve(undefined);
  });
}

describe('useBeforeUnload - the in-app exit guard', () => {
  // The backend exits on its own when a quit's close request goes unanswered,
  // so every request is acknowledged at once, before any question, including
  // one that joins an attempt already asking.
  it('acknowledges every close request before asking anything', async () => {
    let answer: (tookOver: boolean) => void = () => {};
    const guard = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    const first = pressWindowX();
    await flush();
    expect(invokeIpcMock).toHaveBeenCalledWith('ack_close_request', undefined, expect.any(Object));
    expect(invokeIpcMock.mock.calls[0]?.[0]).toBe('ack_close_request');

    await pressWindowX();
    expect(invokeIpcMock.mock.calls.filter(([command]) => command === 'ack_close_request')).toHaveLength(2);

    answer(true);
    await first;
  });

  it('destroys the window when nothing needs guarding', async () => {
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await pressWindowX();

    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the close when the guard opens a dialog', async () => {
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await pressWindowX();

    expect(destroyMock).not.toHaveBeenCalled();
  });

  /**
   * `guardQuit` asks the backend's unsaved-changes flag before it decides
   * (pre-PR review finding 2), so the guard is awaited: its answer still
   * decides the close, and a second X during the ask joins this attempt
   * instead of running the guard (and the destroy) a second time.
   */
  it('awaits an async guard, and a close request during its ask joins the attempt', async () => {
    let answer: (tookOver: boolean) => void = () => {};
    const guard = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    const first = pressWindowX();
    await flush();
    expect(guard).toHaveBeenCalledTimes(1);
    await pressWindowX();
    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();

    answer(false);
    await first;
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('aborts the close when an async guard took it over', async () => {
    const guard = vi.fn(async () => true);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await pressWindowX();

    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('skips the guard for a quit the user already confirmed in-app', async () => {
    // The guard still reports "dirty" - a discard leaves it that way on purpose.
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    performQuit(); // what the dialog's Quit button does
    await pressWindowX();

    expect(guard).not.toHaveBeenCalled();
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('re-guards the next close request - the confirmation is one-shot', async () => {
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    performQuit();
    await pressWindowX();
    destroyMock.mockClear();

    // A second X (in a hypothetical still-running window) is guarded again.
    listeners.length = 0;
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();
    await pressWindowX();

    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('runs the import/dive-plan confirm FIRST, then the guard', async () => {
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    await pressWindowX();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('never reaches the guard when the import/dive-plan confirm is declined', async () => {
    confirmMock.mockResolvedValue(false);
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    await pressWindowX();

    expect(guard).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('still prompts for a dirty dive plan on a confirmed in-app quit', async () => {
    // `preConfirmed` covers the PROJECT decision only; the dive plan is separate
    // in-memory work the same close would drop. (Skipped only when THIS attempt
    // already asked - see the ordering suite below.)
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    performQuit();
    await pressWindowX();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * [#270] Nothing that can still CANCEL the quit may run after something
 * irreversible.
 *
 * A tier-2 dialog aborts the close and re-issues it once the user acts - and
 * `SpeleoQuitDialog`'s "Push, release & quit" pushes and RELEASES the server lock
 * before doing so. The tier-1 native prompt used to be asked on that second pass,
 * after the release: cancelling it left the user in the app with the lock
 * irreversibly surrendered and the project silently read-only. Tier 1 is asked on
 * the FIRST pass instead, and its answer carries across the dialog.
 */
describe('useBeforeUnload - every cancellable prompt precedes the irreversible act', () => {
  it('asks tier 1 before the tier-2 dialog, and not again after it', async () => {
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    // Pass 1: the quit attempt (menu Quit now arrives here too, un-confirmed).
    await pressWindowX();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(destroyMock).not.toHaveBeenCalled();

    // Pass 2: the dialog has done its irreversible work and re-issued the close.
    performQuit();
    await pressWindowX();

    expect(confirmMock).toHaveBeenCalledTimes(1); // asked once, and asked FIRST
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('declining tier 1 aborts before the tier-2 dialog can act at all', async () => {
    confirmMock.mockResolvedValue(false);
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    await pressWindowX();

    // The dialog that would push and release never even opens.
    expect(guard).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('re-asks on a later attempt when the first was abandoned at the dialog', async () => {
    // The user answered tier 1, then cancelled the tier-2 dialog. That answer was
    // for an attempt that never happened, so a fresh Quit must ask again.
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    await pressWindowX();
    expect(confirmMock).toHaveBeenCalledTimes(1);

    // ...dialog cancelled (no signal reaches us) ... user quits again:
    await pressWindowX();
    expect(confirmMock).toHaveBeenCalledTimes(2);
  });

  it('still runs the tier-1 cleanup on the pass that skips the prompt', async () => {
    // The cleanup is keyed on `shouldBlock`, not on "we prompted this pass" - it
    // must run exactly once, when the window actually goes away.
    const onConfirm = vi.fn(async () => {});
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} onConfirm={onConfirm} />);
    await flush();

    await pressWindowX();
    expect(onConfirm).not.toHaveBeenCalled();

    performQuit();
    await pressWindowX();

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * [#270] The tier-1 cleanup is destructive by contract ("e.g. delete placed
 * lines"), so it may only run once the close is actually going ahead. It used to
 * run inside the tier-1 confirmation, ABOVE the tier-2 guard - so a close the guard
 * then aborted had already performed the deletions: the user gets their prompt,
 * cancels, keeps working, and the lines are gone anyway.
 */
describe('useBeforeUnload - the tier-1 cleanup waits for the tier-2 guard', () => {
  it('does NOT run the cleanup when the guard aborts the close', async () => {
    const onConfirm = vi.fn(async () => {});
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock guard={guard} onConfirm={onConfirm} />);
    await flush();

    await pressWindowX();

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('runs the cleanup once the close survives every guard', async () => {
    const onConfirm = vi.fn(async () => {});
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock guard={guard} onConfirm={onConfirm} />);
    await flush();

    await pressWindowX();

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  it('does not run the cleanup when the tier-1 confirm itself is declined', async () => {
    confirmMock.mockResolvedValue(false);
    const onConfirm = vi.fn(async () => {});
    render(<Harness shouldBlock guard={() => false} onConfirm={onConfirm} />);
    await flush();

    await pressWindowX();

    expect(onConfirm).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
  });

  // A failed destroy leaves the window on screen, so it must leave the app quittable
  // too. Latching `isClosing` and unregistering the listener BEFORE the destroy made
  // one rejection permanent: the early return swallowed every later close request,
  // and there was no listener left for the OS X to reach anyway.
  it('a rejecting destroy still lets a second X try', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    destroyMock.mockRejectedValueOnce(new Error('capability denied'));
    render(<Harness shouldBlock={false} guard={() => false} />);
    await flush();

    await pressWindowX();
    expect(destroyMock).toHaveBeenCalledTimes(1);
    // The listener is still registered - it was never torn down.
    expect(unlisten).not.toHaveBeenCalled();

    await pressWindowX();

    expect(destroyMock).toHaveBeenCalledTimes(2);
    err.mockRestore();
  });

  it('a throwing cleanup still lets the window close', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const onConfirm = vi.fn(async () => {
      throw new Error('cleanup boom');
    });
    render(<Harness shouldBlock guard={() => false} onConfirm={onConfirm} />);
    await flush();

    await pressWindowX();

    expect(destroyMock).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});

/**
 * [#579] An update restart armed by `requestUpdateRestart` runs the SAME guard
 * chain as a plain close, but the final branch installs instead of destroying.
 */
describe('useBeforeUnload - the armed update restart (#579)', () => {
  /** Arm, then forget the arm's own IPC call so assertions read cleanly. */
  async function armRestart(): Promise<void> {
    await requestUpdateRestart();
    invokeIpcMock.mockClear();
  }

  it('installs instead of destroying once every guard has passed', async () => {
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await armRestart();
    await pressWindowX();

    expect(invokeIpcMock).toHaveBeenCalledWith(
      'install_app_update_and_restart',
      undefined,
      expect.any(Object),
    );
    expect(destroyMock).not.toHaveBeenCalled();
  });

  it('a guard that opens a dialog leaves the flag armed - not consumed - and installs nothing', async () => {
    const guard = vi.fn(() => true);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await armRestart();
    await pressWindowX();

    expect(callsBesidesAck()).toEqual([]);
    expect(destroyMock).not.toHaveBeenCalled();

    // The dialog's own action re-issues the close, pre-confirmed - the still-armed
    // flag is what makes it install rather than destroy.
    performQuit();
    await pressWindowX();

    expect(invokeIpcMock).toHaveBeenCalledWith(
      'install_app_update_and_restart',
      undefined,
      expect.any(Object),
    );
    expect(destroyMock).not.toHaveBeenCalled();
  });

  /**
   * [review, HIGH] The arm used to carry a 10-second TTL borrowed from the quit
   * confirmation. It does not span an IPC round trip, it spans a HUMAN reading
   * the unsaved-changes dialog and saving their work - so past ten seconds the
   * restart silently degraded into a plain quit and the downloaded update was
   * lost with nothing said. Only an explicit abandon may clear it.
   */
  it('survives a guard dialog the user sat on for far longer than any TTL', async () => {
    vi.useFakeTimers();
    try {
      const guard = vi.fn(() => true);
      render(<Harness shouldBlock={false} guard={guard} />);
      await vi.advanceTimersByTimeAsync(0);

      await armRestart();
      await pressWindowX();
      expect(destroyMock).not.toHaveBeenCalled();

      // The user reads the dialog, saves, thinks about it.
      await vi.advanceTimersByTimeAsync(11_000);

      performQuit();
      await pressWindowX();

      expect(invokeIpcMock).toHaveBeenCalledWith(
        'install_app_update_and_restart',
        undefined,
        expect.any(Object),
      );
      expect(destroyMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Declining tier 1 abandons the exit outright, so the restart goes with it -
   * on both sides. Without this the arm survives and the NEXT ordinary quit
   * installs the update instead of quitting.
   */
  it('abandons the restart when the tier-1 confirm is declined', async () => {
    confirmMock.mockResolvedValue(false);
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock guard={guard} />);
    await flush();

    await armRestart();
    await pressWindowX();

    expect(invokeIpcMock).toHaveBeenCalledWith(
      'unarm_app_update_restart',
      undefined,
      expect.any(Object),
    );
    expect(destroyMock).not.toHaveBeenCalled();

    // ...and the next, ordinary close is a plain quit again.
    confirmMock.mockResolvedValue(true);
    invokeIpcMock.mockClear();
    await pressWindowX();
    expect(invokeIpcMock).not.toHaveBeenCalledWith(
      'install_app_update_and_restart',
      undefined,
      expect.any(Object),
    );
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  /**
   * Unsent SpeleoDB input is asked about before every other tier. Declining keeps
   * the window, runs no guard, and abandons a restart riding on the exit.
   */
  it('asks about unsent SpeleoDB input first, and declining abandons the quit and the restart', async () => {
    const unregister = registerWorkspaceDraft({ label: () => 'the synthetic form', dirty: () => true, discard: vi.fn() });
    confirmMock.mockResolvedValue(false);
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    await armRestart();
    await pressWindowX();
    unregister();

    expect(confirmMock).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('the synthetic form'),
    }));
    expect(guard).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
    expect(invokeIpcMock).toHaveBeenCalledWith('unarm_app_update_restart', undefined, expect.any(Object));
  });

  it('toasts on a rejected install, drops the banner back, and does NOT close the window', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const guard = vi.fn(() => false);
    render(<Harness shouldBlock={false} guard={guard} />);
    await flush();

    // A banner sitting on "ready" is what a rejected install has to walk back.
    const seq = useUpdateStore.getState().beginCheck();
    useUpdateStore.getState().setAvailable(seq, { version: '9.9.9', notesUrl: 'https://x', installsOnQuit: true });
    useUpdateStore.getState().startDownloading('9.9.9');
    useUpdateStore.getState().setReady('9.9.9');

    await armRestart();
    rejectNextInstall(new Error('disk full'));
    await pressWindowX();

    expect(destroyMock).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledTimes(1);
    // The install-failed toast, NOT the download-failed one: the banner is on
    // "Restart to update", where "retry from the banner" names no button.
    expect(showToastMock.mock.calls[0]?.[1]).toBe('app-update-install-failed');
    // Back to `available`, so Download is offerable again - the bytes are the
    // likeliest reason the install failed.
    expect(useUpdateStore.getState().status).toBe('available');
    err.mockRestore();

    // The arm was spent by the attempt, so a later ordinary close destroys.
    await pressWindowX();
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });

  // lock#6: the backend refuses a restart while a SpeleoDB transfer the user
  // started is still running (Tauri cannot hold a restart's exit). The download is
  // kept, so the banner stays on Restart, and the toast says why it did not restart.
  it('a restart the backend refused over a running transfer keeps the banner on Restart and says why', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Harness shouldBlock={false} guard={() => false} />);
    await flush();
    const seq = useUpdateStore.getState().beginCheck();
    useUpdateStore.getState().setAvailable(seq, { version: '9.9.9', notesUrl: 'https://x', installsOnQuit: true });
    useUpdateStore.getState().startDownloading('9.9.9');
    useUpdateStore.getState().setReady('9.9.9');

    await armRestart();
    rejectNextInstall({ kind: 'transfer_in_flight', message: 'a SpeleoDB transfer is still running' });
    await pressWindowX();
    err.mockRestore();

    expect(destroyMock).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledTimes(1);
    expect(showToastMock.mock.calls[0]?.[0]).toContain('SpeleoDB transfer is still running');
    expect(showToastMock.mock.calls[0]?.[1]).toBe('app-update-restart-waits-for-transfer');
    expect(showToastMock.mock.calls[0]?.[2]).toBe('info');
    expect(useUpdateStore.getState().status).toBe('ready');

    // Nothing is left armed or latched: the next close is an ordinary quit.
    await pressWindowX();
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });
});

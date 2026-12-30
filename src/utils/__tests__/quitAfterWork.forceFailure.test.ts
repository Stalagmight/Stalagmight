import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { performQuitMock, invokeIpcMock } = vi.hoisted(() => ({
  performQuitMock: vi.fn(),
  invokeIpcMock: vi.fn().mockResolvedValue(false),
}));

vi.mock('../ipc', () => ({
  invokeIpc: invokeIpcMock,
}));

vi.mock('../quit', () => ({
  abandonUpdateRestart: vi.fn(),
  performQuit: performQuitMock,
  quitApp: vi.fn(),
}));

import {
  deferQuitUntilWorkDone,
  forceQuitNow,
  holdQuitDuring,
  resetQuitWaitForTests,
  useQuitWait,
} from '../quitAfterWork';

describe('forceQuitNow close-refusal recovery (#671)', () => {
  beforeEach(() => {
    resetQuitWaitForTests();
    performQuitMock.mockReset();
    invokeIpcMock.mockResolvedValue(false);
  });

  afterEach(() => {
    resetQuitWaitForTests();
  });

  it('keeps dialog in forcing until close accepts it, and restores force step with error if refused', async () => {
    let releaseWork!: () => void;
    const held = holdQuitDuring(
      () => new Promise<void>((resolve) => {
        releaseWork = resolve;
      }),
    );

    expect(deferQuitUntilWorkDone()).toBe(true);
    expect(useQuitWait.getState()).toMatchObject({ waiting: true, step: 'wait', error: null });

    let onRefused: (() => void) | undefined;
    performQuitMock.mockImplementation((cb?: () => void) => {
      onRefused = cb;
    });

    await forceQuitNow();
    expect(useQuitWait.getState()).toMatchObject({ waiting: true, step: 'forcing', error: null });
    expect(onRefused).toBeTypeOf('function');

    // Simulate OS / WebView refusing the quit request.
    onRefused?.();
    expect(useQuitWait.getState().waiting).toBe(true);
    expect(useQuitWait.getState().step).toBe('force');
    expect(useQuitWait.getState().error).toBeTruthy();

    releaseWork();
    await held;
  });

  it('clears the forcing dialog once the close listener passes deferQuitUntilWorkDone', async () => {
    useQuitWait.setState({ waiting: true, step: 'force', error: null });
    performQuitMock.mockImplementation(() => {});

    await forceQuitNow();
    expect(useQuitWait.getState()).toMatchObject({ waiting: true, step: 'forcing', error: null });

    // Window close listener fires with forcedQuitArmed === true -> accepts close and clears wait.
    expect(deferQuitUntilWorkDone()).toBe(false);
    expect(useQuitWait.getState()).toMatchObject({ waiting: false, step: 'wait', error: null });
  });
});

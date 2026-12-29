import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
  getErrorMessage: (e: unknown) => String(e),
}));

import { MemoryProbe } from '../MemoryProbe';
import { useUIStore } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';
import { stopLongTaskObserver } from '../../../utils/memoryProbe';

describe('MemoryProbe rAF observer lifecycle', () => {
  let rafSpy: MockInstance<(callback: FrameRequestCallback) => number>;
  let cancelRafSpy: MockInstance<(handle: number) => void>;
  let nextRafId = 1;
  let pendingRafs = new Map<number, FrameRequestCallback>();

  beforeEach(() => {
    stopLongTaskObserver();
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue({
      backend: { pid: 1, name: 'stalagmight', role: 'backend', rss_kb: 100n, vm_size_kb: 100n, vm_peak_kb: 100n, vm_rss_anon_kb: 100n },
      webkit_processes: [],
      total_rss_kb: 100n,
    });
    nextRafId = 1;
    pendingRafs = new Map();
    rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = nextRafId++;
      pendingRafs.set(id, cb);
      return id;
    });
    cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      pendingRafs.delete(id);
    });
    useUIStore.setState({ showMemoryStats: false });
    useProjectStore.setState({ config: null } as never);
  });

  afterEach(() => {
    cleanup();
    stopLongTaskObserver();
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
  });

  it('does not schedule requestAnimationFrame while hidden', () => {
    render(<MemoryProbe />);
    expect(rafSpy).not.toHaveBeenCalled();
    expect(pendingRafs.size).toBe(0);
  });

  it('starts the rAF loop when shown and cancels it when hidden again', () => {
    render(<MemoryProbe />);
    expect(rafSpy).not.toHaveBeenCalled();

    act(() => {
      useUIStore.setState({ showMemoryStats: true });
    });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(pendingRafs.size).toBe(1);
    const activeId = [...pendingRafs.keys()][0]!;

    act(() => {
      useUIStore.setState({ showMemoryStats: false });
    });
    expect(cancelRafSpy).toHaveBeenCalledWith(activeId);
    expect(pendingRafs.size).toBe(0);
  });

  it('cancels the rAF loop on unmount when visible', () => {
    useUIStore.setState({ showMemoryStats: true });
    const { unmount } = render(<MemoryProbe />);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    const activeId = [...pendingRafs.keys()][0]!;

    unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(activeId);
    expect(pendingRafs.size).toBe(0);
  });

  it('ref-counts overlapping mounts so unmounting one keeps the loop alive until the last unmounts', () => {
    useUIStore.setState({ showMemoryStats: true });
    const first = render(<MemoryProbe />);
    const second = render(<MemoryProbe />);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(pendingRafs.size).toBe(1);
    const activeId = [...pendingRafs.keys()][0]!;

    first.unmount();
    expect(cancelRafSpy).not.toHaveBeenCalled();
    expect(pendingRafs.size).toBe(1);

    second.unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(activeId);
    expect(pendingRafs.size).toBe(0);
  });

  it('ignores a delayed rAF callback from an earlier epoch after stop and restart', () => {
    useUIStore.setState({ showMemoryStats: true });
    const first = render(<MemoryProbe />);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    const [staleId, staleCb] = [...pendingRafs.entries()][0]!;

    first.unmount();
    expect(cancelRafSpy).toHaveBeenCalledWith(staleId);

    const second = render(<MemoryProbe />);
    expect(rafSpy).toHaveBeenCalledTimes(2);
    expect(pendingRafs.size).toBe(1);

    // Simulate a late rAF callback from the cancelled first epoch firing after
    // the second mount restarted the loop: it must not schedule a duplicate loop.
    staleCb(performance.now());
    expect(rafSpy).toHaveBeenCalledTimes(2);
    expect(pendingRafs.size).toBe(1);

    second.unmount();
    expect(pendingRafs.size).toBe(0);
  });

  it('does not retain a broken PerformanceObserver when observe() throws', () => {
    const disconnect = vi.fn();
    const observe = vi.fn(() => {
      throw new Error('unsupported');
    });
    const origPO = globalThis.PerformanceObserver;
    class FakePO {
      static supportedEntryTypes = ['longtask'];
      observe = observe;
      disconnect = disconnect;
    }
    globalThis.PerformanceObserver = FakePO as unknown as typeof PerformanceObserver;
    try {
      useUIStore.setState({ showMemoryStats: true });
      const { unmount } = render(<MemoryProbe />);
      expect(observe).toHaveBeenCalledTimes(1);
      expect(rafSpy).toHaveBeenCalledTimes(1);

      unmount();
      expect(disconnect).not.toHaveBeenCalled();
      expect(pendingRafs.size).toBe(0);
    } finally {
      globalThis.PerformanceObserver = origPO;
    }
  });
});

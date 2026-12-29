import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { useNetworkStatus } from '../useNetworkStatus';
import { useNetworkStore, parseTileTransportCause } from '../../store/networkStore';

type EventHandler = (event: { payload: unknown }) => void;

const listeners = new Map<string, EventHandler>();
const mockInvokeIpc = vi.fn<(...args: unknown[]) => Promise<boolean>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn((name: string, handler: EventHandler) => {
    listeners.set(name, handler);
    return Promise.resolve(() => {
      listeners.delete(name);
    });
  }),
}));

vi.mock('../../utils/ipc', () => ({
  invokeIpc: (...args: unknown[]) => mockInvokeIpc(...args),
}));

function Harness() {
  useNetworkStatus();
  return null;
}

describe('parseTileTransportCause', () => {
  it('accepts every known typed cause and falls back to unknown on missing or hostile payloads', () => {
    for (const cause of ['timeout', 'tls', 'dns', 'refused', 'dropped', 'unknown']) {
      expect(parseTileTransportCause({ cause })).toBe(cause);
    }
    expect(parseTileTransportCause(undefined)).toBe('unknown');
    expect(parseTileTransportCause(null)).toBe('unknown');
    expect(parseTileTransportCause({})).toBe('unknown');
    expect(parseTileTransportCause({ cause: 'something-else' })).toBe('unknown');
    expect(parseTileTransportCause('tls')).toBe('unknown');
  });
});

describe('useNetworkStatus', () => {
  let originalOnLine: PropertyDescriptor | undefined;

  function setBrowserOnline(online: boolean) {
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => online,
    });
  }

  beforeEach(() => {
    listeners.clear();
    mockInvokeIpc.mockReset();
    mockInvokeIpc.mockResolvedValue(false);
    originalOnLine = Object.getOwnPropertyDescriptor(window.navigator, 'onLine');
    setBrowserOnline(true);
    useNetworkStore.setState({ isOnline: true, offlineReason: null, tileReloadGeneration: 0 });
  });

  afterEach(() => {
    cleanup();
    if (originalOnLine) {
      Object.defineProperty(window.navigator, 'onLine', originalOnLine);
    }
  });

  it('records typed tile-transport-error cause when the browser is online', () => {
    render(<Harness />);

    act(() => {
      listeners.get('tile-transport-error')?.({ payload: { cause: 'tls' } });
    });

    const state = useNetworkStore.getState();
    expect(state.isOnline).toBe(false);
    expect(state.offlineReason).toBe('tls');
  });

  it('keeps browser-offline reason when tile-transport-error fires while navigator.onLine is false', () => {
    setBrowserOnline(false);
    render(<Harness />);

    act(() => {
      listeners.get('tile-transport-error')?.({ payload: { cause: 'timeout' } });
    });

    const state = useNetworkStore.getState();
    expect(state.isOnline).toBe(false);
    expect(state.offlineReason).toBe('browser-offline');
  });

  it('handles legacy empty tile-transport-error payloads gracefully', () => {
    render(<Harness />);

    act(() => {
      listeners.get('tile-transport-error')?.({ payload: undefined });
    });

    const state = useNetworkStore.getState();
    expect(state.isOnline).toBe(false);
    expect(state.offlineReason).toBe('unknown');
  });

  it('clears offlineReason and triggers tile reload on tile-transport-success', () => {
    render(<Harness />);

    act(() => {
      listeners.get('tile-transport-error')?.({ payload: { cause: 'timeout' } });
    });
    expect(useNetworkStore.getState().isOnline).toBe(false);

    act(() => {
      listeners.get('tile-transport-success')?.({ payload: undefined });
    });

    const state = useNetworkStore.getState();
    expect(state.isOnline).toBe(true);
    expect(state.offlineReason).toBeNull();
    expect(state.tileReloadGeneration).toBe(1);
  });

  it('upgrades browser-offline to blocked-imagery when browser reconnects but backend probe fails', async () => {
    setBrowserOnline(false);
    render(<Harness />);

    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(useNetworkStore.getState().offlineReason).toBe('browser-offline');

    setBrowserOnline(true);
    mockInvokeIpc.mockResolvedValueOnce(false);
    await act(async () => {
      window.dispatchEvent(new Event('online'));
      await Promise.resolve();
    });

    expect(useNetworkStore.getState().isOnline).toBe(false);
    expect(useNetworkStore.getState().offlineReason).toBe('unknown');
  });

  it('upgrades browser-offline to blocked-imagery during polling when browser is online but probe fails', async () => {
    // Simulate OS already online while store still holds browser-offline (e.g.
    // reconnected without a window 'online' event).
    setBrowserOnline(true);
    useNetworkStore.setState({
      isOnline: false,
      offlineReason: 'browser-offline',
      tileReloadGeneration: 0,
    });
    mockInvokeIpc.mockResolvedValueOnce(false);

    await act(async () => {
      render(<Harness />);
      await Promise.resolve();
    });

    expect(useNetworkStore.getState().isOnline).toBe(false);
    expect(useNetworkStore.getState().offlineReason).toBe('unknown');
  });
});

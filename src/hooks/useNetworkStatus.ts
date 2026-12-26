import { useEffect, useRef, useCallback } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invokeIpc } from '../utils/ipc';
import i18n from '../i18n';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { TOAST_KEYS } from '../utils/toastKeys';
import { useNetworkStore } from '../store/networkStore';

/**
 * Event-driven network status orchestrator.
 *
 * Uses tile fetch outcomes as the primary connectivity signal:
 * - Tauri `tile-transport-error` event → offline
 * - Tauri `tile-transport-success` event → online
 *
 * Only probes the selected imagery provider's host when offline (to detect
 * recovery).
 * On offline→online transition, triggers tile reload for stale tiles.
 *
 * Mount once at app root. Consumers read from `useNetworkStore`.
 */
export function useNetworkStatus() {
  const isOnline = useNetworkStore((s) => s.isOnline);
  const setOnline = useNetworkStore((s) => s.setOnline);
  const triggerTileReload = useNetworkStore((s) => s.triggerTileReload);

  // Ref to avoid stale closures in event handlers
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;

  const goOnline = useCallback(() => {
    if (!isOnlineRef.current) {
      setOnline(true);
      triggerTileReload();
      console.info('[useNetworkStatus] Online - tiles reloading');
    }
  }, [setOnline, triggerTileReload]);

  const goOffline = useCallback(() => {
    if (isOnlineRef.current) {
      setOnline(false);
      console.info('[useNetworkStatus] Offline');
    }
  }, [setOnline]);

  // Listen for Tauri tile transport events + browser online/offline
  useEffect(() => {
    const unlisteners: Promise<UnlistenFn>[] = [];

    unlisteners.push(listen('tile-transport-error', () => goOffline()));
    unlisteners.push(listen('tile-transport-success', () => goOnline()));

    // A viewport requests many tiles at once. Warn once per selection, and
    // ignore responses still arriving from the previous imagery provider.
    let warned = false;
    const unsubscribe = useProjectStore.subscribe((state, previous) => {
      const current = state.config?.map;
      const prior = previous.config?.map;
      if (current?.satellite_provider !== prior?.satellite_provider ||
          current?.custom_providers !== prior?.custom_providers) warned = false;
    });
    unlisteners.push(listen<string>('tile-access-refused', ({ payload }) => {
      if (warned || payload !== useProjectStore.getState().config?.map.satellite_provider) return;
      warned = true;
      useUIStore.getState().showToast(i18n.t('map.attribution.unavailable.refused'), TOAST_KEYS.IMAGERY_REFUSED, 'warning');
    }));

    const handleBrowserOnline = () => {
      // Browser reports online - verify with backend
      invokeIpc<boolean>('get_network_status', undefined, { purpose: 'check network status' })
        .then((online) => { if (online) goOnline(); })
        .catch(() => { /* ignore - tile events will confirm */ });
    };
    const handleBrowserOffline = () => goOffline();

    window.addEventListener('online', handleBrowserOnline);
    window.addEventListener('offline', handleBrowserOffline);

    return () => {
      unsubscribe();
      unlisteners.forEach((p) => p.then((fn) => fn()));
      window.removeEventListener('online', handleBrowserOnline);
      window.removeEventListener('offline', handleBrowserOffline);
    };
  }, [goOnline, goOffline]);

  // Poll get_network_status only when offline (to detect recovery)
  useEffect(() => {
    if (isOnline) return;

    const poll = async () => {
      try {
        const online = await invokeIpc<boolean>('get_network_status', undefined, { purpose: 'check network status' });
        if (online) goOnline();
      } catch {
        // Still offline
      }
    };

    poll();
    const intervalId = setInterval(poll, 10000);

    return () => clearInterval(intervalId);
  }, [isOnline, goOnline]);
}

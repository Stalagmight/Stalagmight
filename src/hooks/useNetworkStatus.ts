import { useEffect, useRef, useCallback } from 'react';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invokeIpc } from '../utils/ipc';
import i18n from '../i18n';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { TOAST_KEYS } from '../utils/toastKeys';
import {
  parseTileTransportCause,
  useNetworkStore,
  type OfflineReason,
} from '../store/networkStore';

/**
 * Event-driven network status orchestrator.
 *
 * Uses tile fetch outcomes as the primary connectivity signal:
 * - Tauri `tile-transport-error` event -> offline (with typed cause when
 *   the browser itself is online, so blocked imagery surfaces firewall/AV/TLS
 *   hints instead of a generic "Offline" pill, #833)
 * - Tauri `tile-transport-success` event -> online
 *
 * Only probes the selected imagery provider's host when offline (to detect
 * recovery).
 * On offline -> online transition, triggers tile reload for stale tiles.
 *
 * Mount once at app root. Consumers read from `useNetworkStore`.
 */
export function useNetworkStatus() {
  const isOnline = useNetworkStore((s) => s.isOnline);
  const offlineReason = useNetworkStore((s) => s.offlineReason);
  const setOnline = useNetworkStore((s) => s.setOnline);
  const triggerTileReload = useNetworkStore((s) => s.triggerTileReload);

  // Refs to avoid stale closures in event handlers
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const offlineReasonRef = useRef(offlineReason);
  offlineReasonRef.current = offlineReason;

  const goOnline = useCallback(() => {
    if (!isOnlineRef.current) {
      setOnline(true);
      triggerTileReload();
      console.info('[useNetworkStatus] Online - tiles reloading');
    }
  }, [setOnline, triggerTileReload]);

  const goOffline = useCallback((reason: OfflineReason) => {
    if (isOnlineRef.current || offlineReasonRef.current !== reason) {
      setOnline(false, reason);
      console.info(`[useNetworkStatus] Offline (${reason})`);
    }
  }, [setOnline]);

  // Listen for Tauri tile transport events + browser online/offline
  useEffect(() => {
    const unlisteners: Promise<UnlistenFn>[] = [];

    unlisteners.push(
      listen<unknown>('tile-transport-error', ({ payload }) => {
        // When the OS/browser itself reports offline (airplane mode, Wi-Fi off),
        // keep the generic offline reason instead of blaming a firewall/AV.
        const browserOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
        const reason: OfflineReason = browserOnline
          ? parseTileTransportCause(payload)
          : 'browser-offline';
        goOffline(reason);
      })
    );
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
      // Browser reports online - verify with backend. If the browser came back
      // online while the tile host is still unreachable, upgrade the reason
      // from browser-offline so the user sees the blocked-imagery hint.
      invokeIpc<boolean>('get_network_status', undefined, { purpose: 'check network status' })
        .then((online) => {
          if (online) {
            goOnline();
          } else if (offlineReasonRef.current === 'browser-offline') {
            goOffline('unknown');
          }
        })
        .catch(() => { /* ignore - tile events will confirm */ });
    };
    const handleBrowserOffline = () => goOffline('browser-offline');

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
        if (online) {
          goOnline();
        } else if (
          (typeof navigator === 'undefined' || navigator.onLine) &&
          offlineReasonRef.current === 'browser-offline'
        ) {
          // Mirror handleBrowserOnline: if the OS is online (e.g. reconnected
          // without a window 'online' event) while the backend probe still fails,
          // upgrade from generic "Offline" to the blocked-imagery hint.
          goOffline('unknown');
        }
      } catch {
        // Still offline
      }
    };

    poll();
    const intervalId = setInterval(poll, 10000);

    return () => clearInterval(intervalId);
  }, [isOnline, goOnline, goOffline]);
}

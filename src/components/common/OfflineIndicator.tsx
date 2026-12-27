import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNetworkStore, type OfflineReason } from '../../store/networkStore';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { Tooltip } from './Tooltip';

interface OfflineIndicatorProps {
  /** Custom className for positioning */
  className?: string;
}

function copyKeysForReason(reason: OfflineReason | null): {
  labelKey: string;
  detailKey: string;
} {
  switch (reason) {
    case 'tls':
      return {
        labelKey: 'map.imageryStatus.tlsLabel',
        detailKey: 'map.imageryStatus.tlsDetail',
      };
    case 'dns':
      return {
        labelKey: 'map.imageryStatus.dnsLabel',
        detailKey: 'map.imageryStatus.dnsDetail',
      };
    case 'timeout':
    case 'refused':
    case 'dropped':
    case 'unknown':
      return {
        labelKey: 'map.imageryStatus.unreachableLabel',
        detailKey: 'map.imageryStatus.unreachableDetail',
      };
    case 'browser-offline':
    case null:
      return {
        labelKey: 'common.offline',
        detailKey: 'map.imageryStatus.offlineDetail',
      };
  }
}

/**
 * Persistent status pill displayed over maps when offline or when map imagery
 * fetches fail (#833).
 *
 * Distinguishes true browser-offline ("Offline") from transport failures while
 * the machine is online (e.g. firewall, antivirus HTTPS scanning, or proxy),
 * with hover/click/focus detail so users see what to check without crowding
 * the map or spamming toasts (docs/notifications.md).
 */
export function OfflineIndicator({ className = '' }: OfflineIndicatorProps) {
  const { t } = useTranslation();
  const isOnline = useNetworkStore((s) => s.isOnline);
  const offlineReason = useNetworkStore((s) => s.offlineReason);
  const [pinned, setPinned] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useDismissableLayer({
    open: pinned,
    onDismiss: () => setPinned(false),
    contains: [wrapperRef],
  });

  useEffect(() => {
    if (!pinned) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinned(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pinned]);

  useEffect(() => {
    if (isOnline) setPinned(false);
  }, [isOnline]);

  // Only show when offline or imagery transport is failing
  if (isOnline) {
    return null;
  }

  const { labelKey, detailKey } = copyKeysForReason(offlineReason);
  const label = t(labelKey);
  const detail = t(detailKey);
  const isBlocked = offlineReason !== null && offlineReason !== 'browser-offline';

  return (
    <div
      ref={wrapperRef}
      data-testid="offline-indicator"
      data-offline-reason={offlineReason ?? 'browser-offline'}
      className={className}
      role="status"
      aria-live="polite"
    >
      <Tooltip
        content={detail}
        placement="below"
        opaque
        open={pinned ? true : undefined}
        tooltipTestId="offline-indicator-tooltip"
      >
        <button
          type="button"
          data-testid="offline-indicator-trigger"
          onClick={() => setPinned((v) => !v)}
          aria-expanded={pinned}
          aria-label={isBlocked ? `${label} - ${t('map.imageryStatus.detailsAria')}` : label}
          className="flex items-center gap-2 px-3 py-1.5 bg-panel-90 border border-warning rounded text-warning-text text-sm shadow-sm hover:bg-panel focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span className="inline-block w-2 h-2 shrink-0 rounded-full bg-warning animate-pulse" aria-hidden="true" />
          <span className="whitespace-nowrap">{label}</span>
          {isBlocked && (
            <span
              className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-warning text-[10px] font-semibold leading-none"
              aria-hidden="true"
            >
              ?
            </span>
          )}
        </button>
      </Tooltip>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invokeIpc } from '../utils/ipc';
import type { RunLocation } from '../types/ipc/RunLocation';

/** The banner's two sentences, by where the app is running from. */
const TEXT = {
  read_only_volume: {
    lead: 'banners.runLocation.diskImageLead',
    detail: 'banners.runLocation.diskImageDetail',
  },
  translocated: {
    lead: 'banners.runLocation.temporaryCopyLead',
    detail: 'banners.runLocation.temporaryCopyDetail',
  },
} as const;

/**
 * Says that this Mac is running the app from its disk image, or from a
 * temporary copy macOS made of it, and how to install it instead. It comes
 * before any project is open, because quitting to move the app costs nothing
 * then. Dismissing it lasts until the next launch.
 */
export function RunLocationBanner() {
  const { t } = useTranslation();
  const [location, setLocation] = useState<RunLocation>('installed');
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    let mounted = true;
    invokeIpc<RunLocation>('get_run_location', undefined, {
      purpose: 'say when the app runs from its disk image',
    })
      .then((answer) => {
        if (mounted) setLocation(answer);
      })
      .catch((e: unknown) => {
        console.warn('[RunLocationBanner] could not ask where the app runs from:', e);
      });
    return () => {
      mounted = false;
    };
  }, []);

  if (location === 'installed' || dismissed) return null;
  const text = TEXT[location];
  return (
    <div
      className="bg-warning-10 border-b border-warning-20 px-4 py-2 flex items-center gap-3 text-sm"
      role="status"
      data-testid="run-location-banner"
    >
      <span className="text-warning font-medium flex-1 min-w-0">
        {t(text.lead)}{' '}
        <span className="text-text-secondary font-normal">{t(text.detail)}</span>
      </span>
      <button
        onClick={() => setDismissed(true)}
        className="px-2 py-1 text-text-secondary hover:text-text text-xs"
        data-testid="run-location-dismiss-button"
      >
        {t('banners.runLocation.dismiss')}
      </button>
    </div>
  );
}

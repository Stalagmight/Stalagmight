import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { FORMAT_UPGRADE_DIALOG } from '../store/projectFileStatusActions';
import { TOAST_KEYS } from '../utils/toastKeys';

/** How often a project waiting for SpeleoDB asks again whether it may upgrade. */
export const SPELEODB_RECHECK_MS = 30_000;

/**
 * The banner of an older-format project (docs/plans/2026-12-30_upgrade-gate.md).
 * While it is read-only, it says so and keeps an Upgrade button, since "Keep
 * read-only" is not remembered; a project linked to SpeleoDB says why it waits
 * and asks again every {@link SPELEODB_RECHECK_MS} (the backend asks the
 * server, when signed in to it); once the server accepts the new format the
 * prompt opens again and the banner offers Upgrade. Once upgraded and saved,
 * it names the kept original with a Show button until dismissed.
 */
export function FormatUpgradeBanner() {
  const { t } = useTranslation();
  const upgrade = useProjectStore((s) => s.formatUpgrade);
  const kept = useProjectStore((s) => s.formatUpgradeKept);
  const refresh = useProjectStore((s) => s.refreshReadOnlyReason);
  const dismissKept = useProjectStore((s) => s.dismissFormatUpgradeKept);
  const openDialog = useUIStore((s) => s.openDialog);
  const waits = upgrade !== null && !upgrade.can_upgrade;

  useEffect(() => {
    if (!waits) return undefined;
    const timer = setInterval(() => {
      refresh().catch((e: unknown) => console.error('Failed to read the project read-only reason:', e));
    }, SPELEODB_RECHECK_MS);
    return () => clearInterval(timer);
  }, [waits, refresh]);

  if (upgrade !== null) {
    const detail = waits
      ? 'banners.formatUpgrade.waitsDetail'
      : upgrade.mismatch !== null
        ? 'banners.formatUpgrade.mismatchDetail'
        : 'banners.formatUpgrade.detail';
    return (
      <div
        className="bg-warning-10 border-b border-warning-20 px-4 py-2 flex items-center gap-3 text-sm"
        role="status"
        data-testid="format-upgrade-banner"
      >
        <span className="text-warning-text font-medium flex-1 min-w-0">
          {t('banners.formatUpgrade.lead')}{' '}
          <span className="text-text-secondary font-normal">{t(detail)}</span>
        </span>
        {!waits && (
          <button
            onClick={() => openDialog(FORMAT_UPGRADE_DIALOG)}
            className="px-2 py-1 text-xs font-medium text-accent hover:underline"
            data-testid="format-upgrade-banner-upgrade"
          >
            {t('banners.formatUpgrade.upgrade')}
          </button>
        )}
      </div>
    );
  }

  if (kept === null) return null;
  const show = () => {
    revealItemInDir(kept).catch(() => {
      useUIStore.getState().showToast(t('banners.formatUpgrade.showFailed'), TOAST_KEYS.LEGACY_CONVERTED, 'error');
    });
  };
  return (
    <div
      className="bg-surface border-b border-border px-4 py-2 flex items-center gap-3 text-sm"
      role="status"
      data-testid="format-upgrade-kept-banner"
    >
      <span className="text-text font-medium flex-1 min-w-0">
        {t('banners.formatUpgrade.upgradedLead')}{' '}
        <span className="text-text-secondary font-normal break-all" data-testid="format-upgrade-kept-path">
          {t('banners.formatUpgrade.upgradedDetail', { path: kept })}
        </span>
      </span>
      <button
        onClick={show}
        className="px-2 py-1 text-xs font-medium text-accent hover:underline"
        data-testid="format-upgrade-kept-show"
      >
        {t('banners.formatUpgrade.show')}
      </button>
      <button
        onClick={dismissKept}
        className="px-2 py-1 text-text-secondary hover:text-text text-xs"
        data-testid="format-upgrade-kept-dismiss"
      >
        {t('banners.formatUpgrade.dismiss')}
      </button>
    </div>
  );
}

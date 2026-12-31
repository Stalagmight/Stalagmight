import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { FORMAT_UPGRADE_DIALOG } from '../../store/projectFileStatusActions';
import { getErrorMessage } from '../../utils/ipc';
import { trackDialogComplete } from '../../utils/telemetry';
import { Button } from '../common/Button';
import { DialogWrapper } from './DialogWrapper';

/**
 * Asks before an older-format project is upgraded
 * (docs/plans/2026-12-30_upgrade-gate.md). Raised on every open of such a
 * file, and from the read-only banner's Upgrade button. A clean conversion
 * offers Upgrade or Keep read-only; one the conversion could not fully
 * explain says what differs and offers "Upgrade anyway"; one linked to
 * SpeleoDB before the server accepts the new format only says why it waits.
 * Upgrade keeps the original first, so the prompt names where, then saves the
 * project in the new format; the store closes the prompt once it is accepted.
 */
export default function FormatUpgradeDialog() {
  const { t } = useTranslation();
  const closeDialog = useUIStore((s) => s.closeDialog);
  const upgrade = useProjectStore((s) => s.formatUpgrade);
  const notice = useProjectStore((s) => s.conversionNotice);
  const projectName = useProjectStore((s) => s.project?.name ?? '');
  const acceptFormatUpgrade = useProjectStore((s) => s.acceptFormatUpgrade);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Nothing left to ask (accepted, or the project closed or switched): never
  // leave the dialog slot held by a prompt that renders nothing.
  useEffect(() => {
    if (upgrade === null && useUIStore.getState().activeDialog === FORMAT_UPGRADE_DIALOG) closeDialog();
  }, [upgrade, closeDialog]);

  if (upgrade === null) return null;
  const waits = !upgrade.can_upgrade;
  const mismatch = upgrade.mismatch;

  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      await acceptFormatUpgrade(mismatch !== null);
      trackDialogComplete(FORMAT_UPGRADE_DIALOG);
    } catch (e) {
      setError(t('dialogs.formatUpgrade.failed', { error: getErrorMessage(e, '') }));
    } finally {
      setBusy(false);
    }
  };

  const kept = upgrade.backups_dir
    ? t('dialogs.formatUpgrade.kept', { dir: upgrade.backups_dir })
    : t('dialogs.formatUpgrade.keptNoDir');

  return (
    <DialogWrapper
      title={t('dialogs.formatUpgrade.title')}
      onClose={closeDialog}
      size="lg"
      data-testid="format-upgrade-dialog"
    >
      <div className="space-y-3 text-sm">
        <p className="text-text">{t('dialogs.formatUpgrade.lead', { name: projectName })}</p>
        {waits ? (
          <p className="text-text-secondary" data-testid="format-upgrade-waits">
            {t('dialogs.formatUpgrade.waits')}
          </p>
        ) : (
          <>
            {mismatch !== null && (
              <div className="rounded border border-warning-20 bg-warning-10 p-2" data-testid="format-upgrade-mismatch">
                <p className="text-warning-text font-medium">{t('dialogs.formatUpgrade.mismatchLead')}</p>
                <p className="text-text-secondary">{mismatch}.</p>
                {notice !== null && notice.changes.length > 0 && (
                  <ul className="mt-1 list-disc pl-5 text-xs text-text-secondary">
                    {notice.changes.map((change, i) => (
                      <li key={`${i}:${change}`}>{change}</li>
                    ))}
                  </ul>
                )}
                <p className="mt-1 text-text-secondary">{t('dialogs.formatUpgrade.mismatchAdvice')}</p>
              </div>
            )}
            <p className="text-text-secondary">{t('dialogs.formatUpgrade.body')}</p>
            <p className="text-text-secondary" data-testid="format-upgrade-kept-where">
              {kept}
            </p>
          </>
        )}
        {error !== null && (
          <p className="text-error" role="alert" data-testid="format-upgrade-error">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2 pt-2 border-t border-border">
          {waits ? (
            <Button variant="primary" onClick={closeDialog} data-testid="format-upgrade-close">
              {t('dialogs.formatUpgrade.close')}
            </Button>
          ) : (
            <>
              <Button onClick={closeDialog} disabled={busy} data-testid="format-upgrade-keep-read-only">
                {t('dialogs.formatUpgrade.keepReadOnly')}
              </Button>
              <Button
                variant={mismatch !== null ? 'danger' : 'primary'}
                onClick={() => void accept()}
                disabled={busy}
                data-testid="format-upgrade-accept"
              >
                {busy
                  ? t('dialogs.formatUpgrade.upgrading')
                  : t(mismatch !== null ? 'dialogs.formatUpgrade.upgradeAnyway' : 'dialogs.formatUpgrade.upgrade')}
              </Button>
            </>
          )}
        </div>
      </div>
    </DialogWrapper>
  );
}

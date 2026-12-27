import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore } from '../../store/uiStore';
import type { PasteReport } from '../common/SpreadsheetGrid/types';

/**
 * What a paste left out, as one toast: past the table's edge, not valid, and
 * read-only cells, each with its own count. A grid that holds a bad paste
 * (Data, Survey) only ever reports the first; Plan's grids gate cells per row
 * (the usable-gas column outside Free strategy, the DPV column without a rig)
 * and report all three; a form (Add line, the shot editor) refuses a paste over
 * locked cells whole ("Nothing pasted").
 */
export function usePasteReportToast(toastKey: string) {
  const { t } = useTranslation();
  const showToast = useUIStore((s) => s.showToast);
  return useCallback(
    ({ written, clipped, invalid, locked }: PasteReport) => {
      const parts = [
        written > 0 ? t('dataTable.pasteReport.written', { count: written }) : t('dataTable.pasteReport.nothing'),
        ...(clipped > 0 ? [t('dataTable.pasteReport.clipped', { count: clipped })] : []),
        ...(invalid > 0 ? [t('dataTable.pasteReport.invalid', { count: invalid })] : []),
        ...(locked > 0 ? [t('dataTable.pasteReport.locked', { count: locked })] : []),
      ];
      showToast(parts.join(' \u00b7 '), toastKey, 'warning');
    },
    [t, showToast, toastKey]
  );
}

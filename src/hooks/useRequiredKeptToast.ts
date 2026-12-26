import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../i18n/format';
import { useUIStore } from '../store/uiStore';
import { TOAST_KEYS } from '../utils/toastKeys';
import type { RequiredKept } from '../components/common/SpreadsheetGrid';

/**
 * Says what a clear, a cut or a drag in a table left alone because a saved shot
 * must have it (#918): the grid's `onRequiredKept`, shared by every table of
 * stored rows. A single cell needs no toast: Delete opens its editor, which
 * says so itself.
 */
export function useRequiredKeptToast(): (info: RequiredKept) => void {
  const { t } = useTranslation();
  const showToast = useUIStore((s) => s.showToast);
  return useCallback(
    ({ how, cleared, fields }: RequiredKept) => {
      const values = { fields: fields.join(', ') };
      const message =
        how === 'move'
          ? t('grid.requiredKept.copied', values)
          : cleared > 0
            ? t('grid.requiredKept.cleared', { ...values, count: cleared, countFormatted: formatNumber(cleared) })
            : t('grid.requiredKept.nothing', values);
      showToast(message, TOAST_KEYS.REQUIRED_KEPT, 'warning');
    },
    [t, showToast],
  );
}

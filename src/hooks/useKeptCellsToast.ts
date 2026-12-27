import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../i18n/format';
import { useUIStore } from '../store/uiStore';
import { TOAST_KEYS } from '../utils/toastKeys';
import type { KeptCells } from '../components/common/SpreadsheetGrid';

/**
 * Says what a clear, a cut or a drag in a table left alone (#918): the grid's
 * `onCellsKept`, shared by every table of stored rows. Mostly the readings a
 * saved shot must have; else the shot kind, which a clear of other cells never
 * resets. A single cell needs no toast: Delete opens its editor, which says so
 * itself.
 */
export function useKeptCellsToast(): (info: KeptCells) => void {
  const { t } = useTranslation();
  const showToast = useUIStore((s) => s.showToast);
  return useCallback(
    ({ how, cleared, required, passedOver }: KeptCells) => {
      const values = { fields: required.join(', ') };
      const message =
        required.length === 0
          ? t('grid.kept.passedOver', { fields: passedOver.join(', ') })
          : how === 'move'
            ? t('grid.kept.copied', values)
            : cleared > 0
              ? t('grid.kept.cleared', { ...values, count: cleared, countFormatted: formatNumber(cleared) })
              : t('grid.kept.nothing', values);
      showToast(message, TOAST_KEYS.CELLS_KEPT, 'warning');
    },
    [t, showToast],
  );
}

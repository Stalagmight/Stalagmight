import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useDecimalPrecision } from '../../../hooks/useDecimalPrecision';
import { useIdentityLabels } from '../../../hooks/useIdentityLabels';
import { formatShortLength } from '../../../i18n/format';
import { outcomeRows, type DeleteTarget } from './deleteOutcome';
import { OutcomeRows } from './OutcomeRows';
import type { DeleteImpact } from './useDeletePreview';

/** What closing the gap over `target` does, or why it can't, for Edit Line's
 *  own prompt: there the delete waits for Save. */
export function GapOutcome({ target, impact }: { target: DeleteTarget; impact: DeleteImpact }) {
  const { t } = useTranslation();
  const labels = useIdentityLabels();
  const { length } = useDecimalPrecision();
  const rows = useMemo(() => {
    const words = { t, labels, metres: (value: number) => formatShortLength(value, length) };
    return impact.shift ? outcomeRows(words, target, { shift: impact.shift }, 'shift') : [];
  }, [t, labels, length, target, impact]);
  if (!impact.shift_blocked) return <OutcomeRows rows={rows} testId="edit-line-delete-rows" />;
  return (
    <div className="text-warning-text space-y-1" data-testid="edit-line-delete-blocked">
      <p className="font-medium">{t('editSection.shiftUnavailable')}</p>
      {impact.shift_blocked_reasons.map((reason) => <p key={reason}>{reason}</p>)}
    </div>
  );
}

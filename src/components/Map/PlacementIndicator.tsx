/**
 * The banner over the map while a line is being placed: what a click does,
 * which station a snap would join, and what Escape really does. A New Line
 * goes back to its form with everything typed (#920); the MNemo wizard's
 * manual placement reopens its placement options.
 */
import { useTranslation } from 'react-i18next';
import { useProse } from '../../hooks/useProse';
import type { PlacementModeState } from '../../store/uiStore';
import { Prose } from '../common/Prose';

export function PlacementIndicator({ placement }: { placement: PlacementModeState }) {
  const { t } = useTranslation();
  const prose = useProse();
  const { committing, snappedToStation, purpose, lineData } = placement;
  const newLine = purpose === 'new-line';
  return (
    <div
      className="absolute top-2 left-1/2 flex w-max max-w-[95%] -translate-x-1/2 flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded border border-accent bg-panel px-3 py-2 text-sm"
      role="status"
      data-testid="placement-mode-indicator"
    >
      <span>
        <span className="text-accent">
          {newLine ? t('map.placement.placeLine', { name: lineData.name ?? '' }) : t('map.placement.title')}:
        </span>{' '}
        {t(committing ? 'map.placement.committing' : newLine ? 'map.placement.newLine' : 'map.placement.instructions')}
      </span>
      {newLine && !committing && (
        <span className="flex items-center gap-1.5 text-text-secondary">
          <kbd>Esc</kbd>
          {t('map.placement.backToForm')}
        </span>
      )}
      {snappedToStation && !committing && (
        <span className="text-success" data-testid="placement-snap-target">
          <Prose text={t('map.placement.joins', { station: prose.station(snappedToStation, true) })} />
        </span>
      )}
    </div>
  );
}

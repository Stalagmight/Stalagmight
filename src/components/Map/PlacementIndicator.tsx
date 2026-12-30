/**
 * The banner over the map while a line is being placed: what a click does (on
 * a snap, which station it joins), and what Escape really does. A New Line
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
  const pickStart = purpose === 'pick-start';
  const fromNewLine = newLine || pickStart;
  const title = pickStart
    ? t('map.placement.pickStartTitle', { name: lineData.name ?? '' })
    : newLine
      ? t('map.placement.placeLine', { name: lineData.name ?? '' })
      : t('map.placement.title');
  const bodyKey = committing
    ? pickStart
      ? 'map.placement.returningToForm'
      : 'map.placement.committing'
    : pickStart
      ? 'map.placement.pickStart'
      : newLine
        ? 'map.placement.newLine'
        : 'map.placement.instructions';
  return (
    <div
      className="absolute top-2 left-1/2 flex w-max max-w-[calc(100%-7rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded border border-accent bg-panel px-3 py-2 text-sm"
      role="status"
      data-testid="placement-mode-indicator"
    >
      <span>
        <span className="text-accent">{title}:</span>{' '}
        {snappedToStation && !committing ? (
          <span className="text-success" data-testid="placement-snap-target">
            <Prose text={t('map.placement.joins', { station: prose.station(snappedToStation, true) })} />
          </span>
        ) : (
          t(bodyKey)
        )}
      </span>
      {fromNewLine && !committing && (
        <span className="flex items-center gap-1.5 text-text-secondary">
          <kbd className="rounded border border-border bg-background px-1.5 py-0.5 text-xs">Esc</kbd>
          {t(pickStart ? 'map.placement.pickStartBack' : 'map.placement.backToForm')}
        </span>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Station } from '../../types/project';
import { useProjectStore } from '../../store/projectStore';
import { useSurfaceEstimateStore } from '../../store/surfaceEstimateStore';
import { formatFixed } from '../../i18n/format';
import { roundUpRadius } from '../../utils/surfaceEstimate';
import { DetailRow } from './DetailPanelParts';

/** Decimals of the copied coordinates: about 0.1 m, whatever the display shows. */
const COPY_DECIMALS = 6;

/**
 * Where to look for a station on the surface: its position in the Closures
 * Computed View, whichever view is open, and the radius it is likely within.
 */
export function SurfaceEstimateDetail({ station, gpsPrecision }: { station: Station; gpsPrecision: number }) {
  const { t } = useTranslation();
  const { line_id, station_index } = station.station_ref;
  const project = useProjectStore((s) => s.project);
  const stations = useProjectStore((s) => s.stations);
  const closureConfig = useProjectStore((s) => s.config?.closure_adjustment);
  const estimate = useSurfaceEstimateStore((s) => s.estimate);
  const load = useSurfaceEstimateStore((s) => s.load);
  const clear = useSurfaceEstimateStore((s) => s.clear);
  const [copied, setCopied] = useState<'copied' | 'failed' | null>(null);

  useEffect(() => {
    setCopied(null);
    void load({ line_id, station_index });
    return clear;
  }, [line_id, station_index, project, stations, closureConfig, load, clear]);

  if (!estimate) return null;
  if (estimate.kind !== 'estimated') {
    return (
      <p className="pt-2 border-t border-border text-xs text-text-secondary" data-testid="surface-estimate-none">
        {t(estimate.kind === 'no_gps' ? 'detailPanel.surface.noGps' : 'detailPanel.surface.notSolved')}
      </p>
    );
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(
        `${estimate.latitude.toFixed(COPY_DECIMALS)}, ${estimate.longitude.toFixed(COPY_DECIMALS)}`,
      );
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  };

  return (
    <div className="pt-2 border-t border-border" data-testid="surface-estimate">
      <span className="text-sm text-text-secondary">{t('detailPanel.surface.title')}</span>
      <div className="mt-1 text-sm">
        <DetailRow
          label={t('detailPanel.labels.latitude')}
          value={formatFixed(estimate.latitude, undefined, gpsPrecision)}
        />
        <DetailRow
          label={t('detailPanel.labels.longitude')}
          value={formatFixed(estimate.longitude, undefined, gpsPrecision)}
        />
      </div>
      <p className="mt-1 text-sm" data-testid="surface-estimate-radius">
        {t('detailPanel.surface.radius', { radius: formatFixed(roundUpRadius(estimate.radius_m), undefined, 0) })}
      </p>
      <p className="text-xs text-text-secondary" data-testid="surface-estimate-nearest">
        {t('detailPanel.surface.nearestGps', { distance: formatFixed(estimate.nearest_gps_m, undefined, 0) })}
      </p>
      <p className="mt-1 p-2 rounded bg-warning-10 text-warning-text text-xs" data-testid="surface-estimate-warning">
        {t('detailPanel.surface.bestGuess')}
        {estimate.survey_disagrees && ` ${t('detailPanel.surface.disagrees')}`}
      </p>
      <button
        type="button"
        className="mt-1 text-xs px-2 py-0.5 rounded border border-border hover:bg-border"
        onClick={() => void copy()}
        data-testid="surface-estimate-copy"
      >
        {t(copied ? `detailPanel.surface.${copied}` : 'detailPanel.surface.copy')}
      </button>
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { ColorScaleEditor } from '../Map/colorScale/ColorScaleEditor';
import { HISTOGRAM_BINS } from '../Map/colorScale/histogram';
import { useColorScaleStore } from '../../store/colorScaleStore';
import { useProjectStore } from '../../store/projectStore';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { invokeIpc } from '../../utils/ipc';
import type { ColorScaleKind } from '../../utils/palettes';
import type { ValueHistogram } from '../../types/ipc.generated';

/**
 * The export's palette + Levels controls for "By depth" / "By distance"
 * (penetration distance from the entrance). The palette is the same persisted choice the map uses; the range
 * is the export's own (session-only), over the export's own data: the
 * histogram comes from the backend, over the export's own auto range (station
 * depths from the adjusted solve for depth, distance from the entrance).
 */
export function ExportColorScaleControls({ kind }: { kind: ColorScaleKind }) {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  // Select primitive config inputs via `useShallow` so unrelated settings saves
  // (where `loadConfig()` replaces the whole `config` object) do not trigger
  // redundant histogram IPC calls, while any real value change does:
  // - depth bins over the adjusted solve (`closure_adjustment` sigmas)
  // - distance bins over the measured network (`gas.include_reference_legs`)
  const {
    project,
    includeRefLegs,
    closureSigmaLength,
    closureSigmaAzimuth,
    closureSigmaDepth,
  } = useProjectStore(
    useShallow((s) => ({
      project: s.project,
      includeRefLegs: kind === 'distance' ? s.config?.gas?.include_reference_legs : undefined,
      closureSigmaLength: kind === 'depth' ? s.config?.closure_adjustment?.base_sigma_length_m : undefined,
      closureSigmaAzimuth: kind === 'depth' ? s.config?.closure_adjustment?.base_sigma_azimuth_deg : undefined,
      closureSigmaDepth: kind === 'depth' ? s.config?.closure_adjustment?.base_sigma_depth_m : undefined,
    })),
  );
  const scale = useColorScaleStore((s) => s.exportScale[kind]);
  const setExportScale = useColorScaleStore((s) => s.setExportScale);
  // Tagged with the kind it was fetched for: after a depth / distance switch the
  // old kind's bins and extent must not stand in for the new kind's.
  const [fetched, setFetched] = useState<{ kind: ColorScaleKind; histogram: ValueHistogram } | null>(null);
  const histogram = fetched?.kind === kind ? fetched.histogram : null;

  useEffect(() => {
    if (!project) return undefined;
    let cancelled = false;
    invokeIpc<ValueHistogram>(
      'export_value_histogram',
      { kind, bins: HISTOGRAM_BINS },
      { purpose: 'histogram the values the image export colours' },
    )
      .then((h) => {
        if (!cancelled) setFetched({ kind, histogram: h });
      })
      .catch(() => {
        if (!cancelled) setFetched(null);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, project, includeRefLegs, closureSigmaLength, closureSigmaAzimuth, closureSigmaDepth]);

  if (!histogram) {
    return (
      <p className="text-xs text-text-secondary" data-testid="export-color-scale-loading">
        {t(`map.colorScale.title.${kind}`)}
      </p>
    );
  }

  // Nothing to colour (distance with no station reachable from an entrance):
  // say why instead of offering a range over nothing.
  if (histogram.counts.every((c) => c === 0)) {
    return (
      <p className="text-xs text-text-secondary" data-testid={`export-color-scale-empty-${kind}`}>
        {t(`map.colorScale.noValues.${kind}`)}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1 rounded border border-border p-2" data-testid={`export-color-scale-${kind}`}>
      <span className="text-xs font-medium text-text-primary">{t(`map.colorScale.title.${kind}`)}</span>
      <ColorScaleEditor
        kind={kind}
        domain={{ min: histogram.min, max: histogram.max }}
        histogram={histogram.counts}
        scale={scale}
        onScaleChange={(next) => setExportScale(kind, next)}
        precision={kind === 'depth' ? precision.depth : precision.coordinates}
        testIdPrefix="export-color-scale"
      />
    </div>
  );
}

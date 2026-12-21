import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ColorScaleEditor } from '../Map/colorScale/ColorScaleEditor';
import { HISTOGRAM_BINS } from '../Map/colorScale/histogram';
import { useColorScaleStore } from '../../store/colorScaleStore';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { exportHiddenLineIds } from '../../utils/exportOptions';
import { invokeIpc } from '../../utils/ipc';
import type { ColorScaleKind } from '../../utils/palettes';
import type { ValueHistogram } from '../../types/ipc.generated';

const NO_HIDDEN_LINES: readonly number[] = [];

/**
 * The export's palette + Levels controls for "By depth" / "By distance"
 * (penetration distance from the entrance). The palette is the same persisted choice the map uses; the range
 * is the export's own (session-only), over the export's own data: the
 * histogram comes from the backend, over the export's own auto range (station
 * depths from the adjusted solve for visible lines in depth mode, distance
 * from the entrance on the full graph in distance mode).
 */
export function ExportColorScaleControls({ kind }: { kind: ColorScaleKind }) {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const project = useProjectStore((s) => s.project);
  const includeRefLegs = useProjectStore((s) => s.config?.gas.include_reference_legs);
  // The depth histogram is binned over the adjusted solve, which these settings
  // change without touching the project.
  const closureAdjustment = useProjectStore((s) => s.config?.closure_adjustment);
  const hiddenSections = useUIStore((s) => s.hiddenSections);
  const scale = useColorScaleStore((s) => s.exportScale[kind]);
  const setExportScale = useColorScaleStore((s) => s.setExportScale);

  // Depth export excludes lines in hidden Sections (matching `withHiddenLines`),
  // while distance stays on the full survey graph so hiding an intermediate
  // line never shortens or disconnects routes.
  const hiddenLineIds = useMemo(
    () => (kind === 'depth' ? exportHiddenLineIds(project?.lines, hiddenSections) : NO_HIDDEN_LINES),
    [kind, project?.lines, hiddenSections],
  );
  const hiddenKey = hiddenLineIds.join(',');

  // Tagged with the kind and hidden-all state it was fetched for: after a
  // depth / distance switch the old kind's bins and extent must not stand in
  // for the new kind's, and revealing a line after all-hidden must not flash
  // the "survey has no depths" copy while the new histogram loads.
  const [fetched, setFetched] = useState<{
    kind: ColorScaleKind;
    histogram: ValueHistogram;
    allLinesHidden: boolean;
  } | null>(null);
  const current = fetched?.kind === kind ? fetched : null;
  const histogram = current?.histogram ?? null;

  useEffect(() => {
    if (!project) {
      setFetched(null);
      return undefined;
    }
    let cancelled = false;
    const hiddenIds = hiddenKey ? hiddenKey.split(',').map(Number) : [];
    const args: Record<string, unknown> = { kind, bins: HISTOGRAM_BINS };
    if (hiddenIds.length > 0) {
      args.hiddenLineIds = hiddenIds;
    }
    const allLinesHidden =
      kind === 'depth' && (project.lines?.length ?? 0) > 0 && hiddenIds.length >= project.lines.length;
    invokeIpc<ValueHistogram>(
      'export_value_histogram',
      args,
      { purpose: 'histogram the values the image export colours' },
    )
      .then((h) => {
        if (!cancelled) setFetched({ kind, histogram: h, allLinesHidden });
      })
      .catch(() => {
        if (!cancelled) setFetched(null);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, project, includeRefLegs, closureAdjustment, hiddenKey]);

  if (!histogram) {
    return (
      <p className="text-xs text-text-secondary" data-testid="export-color-scale-loading">
        {t(`map.colorScale.title.${kind}`)}
      </p>
    );
  }

  // Nothing to colour (all lines hidden in depth mode, an empty survey, or
  // distance with no station reachable from an entrance): say why instead of
  // offering a range over nothing.
  if (histogram.counts.every((c) => c === 0)) {
    const emptyKey =
      kind === 'depth' && current?.allLinesHidden
        ? 'map.colorScale.noValues.depthAllHidden'
        : `map.colorScale.noValues.${kind}`;
    return (
      <p className="text-xs text-text-secondary" data-testid={`export-color-scale-empty-${kind}`}>
        {t(emptyKey)}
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

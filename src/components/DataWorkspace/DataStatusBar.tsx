/**
 * The Data workspace's status bar: what the table holds ("N rows · S stations
 * · H shots · K lines"), how much of it the filters show, and a summary of
 * the selected cells (count, and Σ / avg / min / max for one numeric column).
 * Nothing is cut in a narrow table: the summary takes a second line, and either
 * line breaks between its figures (#926).
 */
import { Fragment, useMemo } from 'react';
import { useStore, type StoreApi } from 'zustand';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from './store';
import { formatFixed, formatNumber } from '../../i18n/format';
import type { DataModelCtx, DataView } from './types';
import { decimalsOf } from './model/ctx';
import { columnUnit, type SelectionSummary } from './selectionSummary';
import type { DataColumnKey } from './types';

function placesFor(key: DataColumnKey, ctx: DataModelCtx): number {
  const d = decimalsOf(ctx);
  if (key.startsWith('azimuth')) return d.azimuth;
  if (key === 'inclination' || key.startsWith('pitch')) return d.inclination;
  if (key === 'x' || key === 'y') return d.coordinates;
  if (key === 'lat' || key === 'long') return d.gps;
  if (key.startsWith('depth')) return d.depth;
  return d.length;
}

/** Figures in a row, each kept whole; a line breaks between them. */
function Figures({ parts }: { parts: readonly string[] }) {
  return parts.map((part, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      <span className="whitespace-nowrap">{part}</span>
    </Fragment>
  ));
}

export function DataStatusBar({
  view,
  ctx,
  selectionStore,
}: {
  view: DataView;
  ctx: DataModelCtx;
  selectionStore: StoreApi<SelectionSummary | null>;
}) {
  const { t } = useTranslation();
  const selection = useStore(selectionStore);
  const { stationCount, shotCount, lines } = ctx.data;
  const total = stationCount + shotCount;
  // "Showing X of Y" is about the filters only; collapsed lines are a view
  // choice and get their own note (all-collapsed used to read "Showing 0 of 64").
  const shown = view.filteredCount;
  const collapsedIds = useDataWorkspaceStore((st) => st.collapsedLines);
  const collapsedShown = useMemo(() => {
    if (collapsedIds.length === 0 || !view.surveyOrder) return 0;
    const set = new Set(collapsedIds);
    return view.rows.reduce((k, r) => k + (r.kind === 'line' && set.has(r.lineId) ? 1 : 0), 0);
  }, [collapsedIds, view.rows, view.surveyOrder]);
  const n = (key: string, count: number) => t(key, { count, countFormatted: formatNumber(count) });

  let selectionParts: string[] | null = null;
  if (selection) {
    const parts = [n('dataWorkspace.status.cells', selection.cells)];
    const num = selection.numeric;
    if (num) {
      const unit = columnUnit(num.colKey);
      const places = placesFor(num.colKey, ctx);
      const v = (x: number) => `${formatFixed(x, ctx.locale, places)}${unit ? (unit === '°' ? unit : ` ${unit}`) : ''}`;
      // The column's name without its unit suffix ("Length (m)" -> "Length").
      const name = t(`dataWorkspace.columns.${num.colKey}`).replace(/\s*\([^)]*\)$/u, '');
      parts.push(t('dataWorkspace.status.sum', { name, value: v(num.sum) }));
      parts.push(t('dataWorkspace.status.avg', { value: v(num.avg) }));
      parts.push(t('dataWorkspace.status.min', { value: v(num.min) }));
      parts.push(t('dataWorkspace.status.max', { value: v(num.max) }));
    }
    selectionParts = parts;
  }

  return (
    <div
      className="flex min-h-6 shrink-0 flex-wrap items-center justify-between gap-x-3 border-t border-border bg-panel px-3 py-px text-xs leading-5 text-text-secondary tabular-nums"
      data-testid="data-status-bar"
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-3">
        <span data-testid="data-status-counts">
          <Figures
            parts={[
              n('dataWorkspace.status.rows', total),
              n('dataWorkspace.status.stations', stationCount),
              n('dataWorkspace.status.shots', shotCount),
              n('dataWorkspace.status.lines', lines.length),
            ]}
          />
        </span>
        {shown !== total && (
          <span className="shrink-0 font-medium text-accent" data-testid="data-status-filtered">
            {t('dataWorkspace.status.showing', { shown: formatNumber(shown), total: formatNumber(total) })}
          </span>
        )}
        {collapsedShown > 0 && (
          <span className="shrink-0" data-testid="data-status-collapsed">
            {n('dataWorkspace.status.collapsed', collapsedShown)}
          </span>
        )}
      </span>
      {selectionParts && (
        <span
          className="min-w-0 text-text-primary"
          aria-label={t('dataWorkspace.status.selectionAria')}
          aria-live="polite"
          data-testid="data-status-selection"
        >
          <Figures parts={selectionParts} />
        </span>
      )}
    </div>
  );
}

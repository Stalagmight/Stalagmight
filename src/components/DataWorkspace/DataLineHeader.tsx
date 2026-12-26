/**
 * A line's group-header row in the Data grid: collapse chevron, colour
 * dot, full name and id, station / shot counts with the surveyed length, and
 * - for a branch line - a "continues from <row>" chip that jumps to the
 * parent station. It starts in the gutter, right after the link rail
 * (`groupContentStart: 'gutter'`), so the line's name sits where the row
 * IDs below it start.
 *
 * `DataLineCorner` names the same line in the grid's top-left header
 * corner once its header row has scrolled away.
 */
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import { startNewSection } from '../common/caveSectionMenuItems';
import { ChevronDownIcon, ChevronRightIcon } from '../common/icons';
import { formatNumber } from '../../i18n/format';
import { useDataWorkspaceStore } from './store';
import type { DataModelCtx } from './types';
import { formatLength, stationName } from './model/ctx';
import { branchFromOfLine, stationRefKey } from './model/links';
import type { LineStats } from './useDataWorkspaceModel';
import type { DataNav } from './useDataNavigation';
import { GUTTER_STRIPE, RAIL_LANE } from './DataRail';

export function DataLineHeader({
  lineId,
  ctx,
  stats,
  collapsed,
  nav,
}: {
  lineId: number;
  ctx: DataModelCtx;
  stats: LineStats | undefined;
  collapsed: boolean;
  nav: DataNav;
}) {
  const { t } = useTranslation();
  const color = ctx.linesById.get(lineId)?.color;
  const parent = branchFromOfLine(ctx, lineId);
  const parentName = parent ? stationName(ctx, parent.line_id, parent.station_index) : null;
  const fullName = lineFullName(ctx, lineId);
  return (
    <div className="dw-line-header flex h-full min-w-0 items-center gap-1.5 pr-3" data-testid={`data-line-header-${lineId}`}>
      <button
        type="button"
        className="-ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-accent-10 hover:text-text-primary"
        aria-expanded={!collapsed}
        aria-label={t(collapsed ? 'dataWorkspace.line.expand' : 'dataWorkspace.line.collapse')}
        title={t(collapsed ? 'dataWorkspace.line.expand' : 'dataWorkspace.line.collapse')}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          useDataWorkspaceStore.getState().toggleLineCollapsed(lineId);
        }}
        data-testid={`data-line-toggle-${lineId}`}
      >
        {collapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
      </button>
      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
      <span className="min-w-0 truncate font-semibold" title={fullName}>
        {fullName}
      </span>
      <span className="shrink-0 text-text-secondary">{`#${lineId}`}</span>
      <LineSection ctx={ctx} lineId={lineId} />
      {stats && (
        <span className="ml-1.5 shrink-0 tabular-nums text-text-secondary" data-testid={`data-line-counts-${lineId}`}>
          {t('dataWorkspace.line.counts', {
            stations: formatNumber(stats.stations),
            count: stats.shots,
            shots: formatNumber(stats.shots),
            length: formatLength(ctx, stats.length, ctx.decimals?.length ?? ctx.precision),
          })}
        </span>
      )}
      {parent && parentName && (
        <span className="ml-1.5 flex min-w-0 shrink items-center gap-1 text-text-secondary">
          <span className="shrink-0">{t('dataWorkspace.line.continuesFrom')}</span>
          <button
            type="button"
            className="dw-chip sh-pill inline-flex min-w-0 items-center rounded-full px-2 py-0.5 text-xs leading-none text-text-primary"
            style={{ '--o': ctx.linesById.get(parent.line_id)?.color ?? 'var(--sh-line)' } as CSSProperties}
            title={t('dataWorkspace.links.continuesFromTitle', { name: parentName })}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              nav.goToRow(stationRefKey(parent));
            }}
            data-testid={`data-line-continues-${lineId}`}
          >
            <span className="truncate font-semibold">{parentName}</span>
          </button>
        </span>
      )}
    </div>
  );
}

function LineSection({ ctx, lineId }: { ctx: DataModelCtx; lineId: number }) {
  const { t } = useTranslation();
  const id = ctx.project.lines.find((line) => line.id === lineId)?.cave_section_id;
  const sections = ctx.project.cave_sections ?? [];
  const current = sections.find((section) => section.id === id);
  const label = t('caveSections.menu.moveTo');
  return (
    <select
      className="mx-1 max-w-40 rounded border border-border bg-panel px-1 py-0.5 text-xs text-text-primary disabled:opacity-70"
      style={current ? { borderLeft: `3px solid ${current.color}` } : undefined}
      aria-label={`${label} - ${lineFullName(ctx, lineId)}`}
      title={current?.name ?? label}
      data-testid={`data-line-section-${lineId}`}
      disabled={ctx.editingBlocked}
      value={id ?? ''}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onChange={(e) => {
        const value = e.currentTarget.value;
        if (value === 'new') startNewSection([lineId]);
        else void useProjectStore.getState().moveLinesToCaveSection([lineId], value === '' ? null : Number(value));
      }}
    >
      <option value="">{t('caveSections.menu.noSection')}</option>
      {sections.map((section) => <option key={section.id} value={section.id}>{section.name}</option>)}
      <option value="new">{t('caveSections.menu.newSectionWithLines')}</option>
    </select>
  );
}

function lineFullName(ctx: DataModelCtx, lineId: number): string {
  return ctx.lineNames.get(lineId) ?? String(lineId);
}

/** Left inset of the corner's dot: centred over the rail's lane below it. */
const CORNER_DOT_LEFT = GUTTER_STRIPE + RAIL_LANE - 5;

/**
 * The line the rows at the top of the grid belong to, for the header
 * corner above the gutter once that line's header row has scrolled away:
 * its colour dot (over the rail's lane), full name and `#id`.
 */
export function DataLineCorner({ lineId, ctx }: { lineId: number; ctx: DataModelCtx }) {
  const fullName = lineFullName(ctx, lineId);
  return (
    <div
      className="dw-line-corner flex h-full w-full min-w-0 items-center gap-1.5 pr-2 text-xs"
      style={{ paddingLeft: CORNER_DOT_LEFT }}
      title={`${fullName} #${lineId}`}
      data-testid={`data-line-corner-${lineId}`}
    >
      <span
        className="h-2.5 w-2.5 shrink-0 rounded-full"
        style={{ backgroundColor: ctx.linesById.get(lineId)?.color }}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate font-semibold text-text-primary">{fullName}</span>
      <span className="shrink-0 font-normal text-text-secondary">{`#${lineId}`}</span>
    </div>
  );
}

/**
 * A line's group-header row in the Data grid: collapse chevron, colour
 * dot, name, station / shot counts with the surveyed length, and - for a
 * branch line - a "continues from" pill that jumps to the parent station, and a
 * button (on hover and on the active row) for the line's right-click menu. It
 * starts in the gutter, right after the link rail (`groupContentStart:
 * 'gutter'`), so the line's name sits where the row names below it start.
 *
 * `DataLineCorner` names the same line in the grid's top-left header
 * corner once its header row has scrolled away.
 */
import { useTranslation } from 'react-i18next';
import { LineSectionTag } from './LineSectionTag';
import { ChevronDownIcon, ChevronRightIcon } from '../common/icons';
import { MoreIcon } from './toolbar/toolbarIcons';
import { formatNumber } from '../../i18n/format';
import { useDataWorkspaceStore } from './store';
import type { DataModelCtx } from './types';
import { formatLength } from './model/ctx';
import { slotPartner } from './model/linkItems';
import { branchFromOfLine, stationRefKey } from './model/links';
import type { LineStats } from './useDataWorkspaceModel';
import type { DataNav } from './useDataNavigation';
import { LinkPartnerPill } from './LinkPartnerPill';
import { LINE_DOT_LEFT } from './DataRowLabel';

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
  const parentPartner = parent ? slotPartner(ctx, parent) : null;
  const fullName = lineFullName(ctx, lineId);
  return (
    <div className="dw-line-header flex h-full w-full min-w-0 items-center gap-1.5" data-testid={`data-line-header-${lineId}`}>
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
      {stats && (
        <span className="dw-line-counts ml-1.5 min-w-0 truncate tabular-nums text-text-secondary" data-testid={`data-line-counts-${lineId}`}>
          {t('dataWorkspace.line.counts', {
            stations: formatNumber(stats.stations),
            count: stats.shots,
            shots: formatNumber(stats.shots),
            length: formatLength(ctx, stats.length, ctx.decimals?.length ?? ctx.precision),
          })}
        </span>
      )}
      {parent && parentPartner && (
        <span className="ml-1.5 flex min-w-0 shrink items-center gap-1 text-text-secondary">
          <span className="dw-parent-label truncate">{t('dataWorkspace.line.continuesFrom')}</span>
          <button
            type="button"
            className="dw-link inline-flex min-w-0 items-center text-xs"
            title={t('dataWorkspace.links.continuesFromTitle', { name: parentPartner.text })}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              nav.goToRow(stationRefKey(parent));
            }}
            data-testid={`data-line-continues-${lineId}`}
          >
            <LinkPartnerPill partner={parentPartner} />
          </button>
        </span>
      )}
      <LineSectionTag ctx={ctx} lineId={lineId} lineName={fullName} />
      <button
        type="button"
        tabIndex={-1}
        className="dw-line-more flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-accent-10 hover:text-text-primary"
        aria-label={t('dataWorkspace.menu.lineActions')}
        aria-haspopup="menu"
        title={t('dataWorkspace.menu.lineActions')}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          // The right-click menu itself, so there is one list of line actions.
          const { left, bottom } = e.currentTarget.getBoundingClientRect();
          e.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: left, clientY: bottom }));
        }}
        data-testid={`data-line-more-${lineId}`}
      >
        <MoreIcon size={14} />
      </button>
    </div>
  );
}

function lineFullName(ctx: DataModelCtx, lineId: number): string {
  return ctx.lineNames.get(lineId) ?? String(lineId);
}

/**
 * The line the rows at the top of the grid belong to, for the header
 * corner above the gutter once that line's header row has scrolled away:
 * its colour dot (over the rail's lane) and name.
 */
export function DataLineCorner({ lineId, ctx }: { lineId: number; ctx: DataModelCtx }) {
  const fullName = lineFullName(ctx, lineId);
  return (
    <div
      className="dw-line-corner flex h-full w-full min-w-0 items-center gap-1.5 pr-2 text-xs"
      style={{ paddingLeft: LINE_DOT_LEFT }}
      title={fullName}
      data-testid={`data-line-corner-${lineId}`}
    >
      <span
        className="h-2.5 w-2.5 shrink-0 rounded-full"
        style={{ backgroundColor: ctx.linesById.get(lineId)?.color }}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate font-semibold text-text-primary">{fullName}</span>
    </div>
  );
}

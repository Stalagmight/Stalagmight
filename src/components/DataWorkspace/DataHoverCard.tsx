/**
 * The hover card on a row name: everything about the station / shot that the
 * columns may not show, with the merges and closures spelled out and the
 * navigation actions at hand. Values reuse the column texts so they read
 * exactly like the cells. Its title names the line, which the gutter leaves to
 * the line's header row.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { StationRef } from '../../types/project';
import { SHOT_KIND_LABEL_KEY } from '../../utils/shotKind';
import { normalizeName } from '../../utils/people';
import { useDataModel, useDataView } from './DataModelContext';
import { editedTitle } from './editedRows';
import { useDataNav } from './useDataNavigation';
import type { DataColumnKey, DataEntityRow, DataModelCtx } from './types';
import { displayStationName } from '../../utils/formatters';
import { useProse } from '../../hooks/useProse';
import { Prose } from '../common/Prose';
import { isShotFrozen, rowWarnings, shotKindOf } from './model/columns';
import { shotCredit } from './model/ctx';
import { stationRefKey, shotKeyAt } from './model/links';
import { labelsOf, rowStationId } from './model/rowNames';
import { stationLinkItems, type LinkPartner } from './model/linkItems';
import { LinkPartnerPill } from './LinkPartnerPill';
import { dataRowPart } from './dataTestIds';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="whitespace-nowrap">{label}</dt>
      <dd className="min-w-0 break-words text-text-primary">{children}</dd>
    </>
  );
}

export function DataHoverCard({ row }: { row: DataEntityRow }) {
  const { t } = useTranslation();
  const model = useDataModel();
  const edited = useDataView()?.editedRows.get(row.key);
  const nav = useDataNav();
  const prose = useProse();
  if (!model || !nav) return null;
  const { ctx } = model;
  const part = dataRowPart(row);
  const text = (key: DataColumnKey) => model.columnByKey.get(key)?.text(row, ctx) ?? '';
  const line = ctx.linesById.get(row.lineId);
  const labels = labelsOf(ctx);

  const goTo = (ref: StationRef, partner: LinkPartner) => (
    <button
      type="button"
      className="dw-link inline-flex min-w-0 max-w-full items-center"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        nav.goToRow(stationRefKey(ref));
      }}
      data-testid={`data-hover-link-${part}-${ref.line_id}-${ref.station_index}`}
    >
      <LinkPartnerPill partner={partner} />
    </button>
  );

  const header = (
    <div className="mb-1.5 flex items-center gap-1.5 text-sm">
      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: line?.color }} aria-hidden="true" />
      <span className="truncate font-semibold">{labels.lineName(row.lineId)}</span>
    </div>
  );

  let body: ReactNode;
  if (row.kind === 'station') {
    const ref = { line_id: row.lineId, station_index: row.stationIndex };
    const items = stationLinkItems(ctx, row);
    const shared = items.filter((i) => i.kind === 'branch' || i.kind === 'merge');
    const closures = items.filter((i) => i.kind === 'closure');
    const loopEnd = labels.shown(ref)?.loop_end === true;
    const owner = labels.ownerLine(ref);
    const ownStation = labels.loopEndOwnStation(ref);
    /** The shot from station `index` to the next one, with its length. */
    const shotText = (index: number) => {
      const key = shotKeyAt(ctx, row.lineId, index);
      const shot = key ? model.rowByKey.get(key) : undefined;
      if (shot?.kind !== 'shot') return null;
      return (
        <>
          <Prose text={prose.shotAt(row.lineId, index)} />
          {` · ${model.columnByKey.get('length')?.text(shot, ctx) ?? ''} m`}
        </>
      );
    };
    const incoming = shotText(row.stationIndex - 1);
    const outgoing = shotText(row.stationIndex);
    const issue = stationIssueLevel(ctx, row);
    body = (
      <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-0.5 text-xs">
        <Row label={t('dataWorkspace.hover.station')}>{displayStationName(labels.stationName(ref))}</Row>
        <Row label={t('identity.stationId')}>{rowStationId(ctx, row)}</Row>
        {owner !== null && !loopEnd && (
          <Row label={t('dataWorkspace.hover.belongsTo')}>
            <Prose text={prose.line(owner)} />
          </Row>
        )}
        {loopEnd && (
          <Row label={t('dataWorkspace.hover.loopEnd')}>
            <span data-testid={`data-hover-loop-end-${part}`}>
              {ownStation
                ? t('dataWorkspace.hover.loopEndOwn', { name: displayStationName(ownStation.name), id: ownStation.id })
                : t('dataWorkspace.hover.loopEndShows')}
            </span>
          </Row>
        )}
        <Row label={t('dataWorkspace.hover.xy')}>{`${text('x')} / ${text('y')} m`}</Row>
        <Row label={t('dataWorkspace.hover.depth')}>{`${text('depth')} m`}</Row>
        {text('lat') && <Row label={t('dataWorkspace.hover.gps')}>{`${text('lat')}, ${text('long')}`}</Row>}
        {items.some((i) => i.kind === 'zero') && <Row label={t('dataWorkspace.hover.zeroDatum')}>{t('dataWorkspace.hover.yes')}</Row>}
        {text('comment') && <Row label={t('dataWorkspace.hover.comment')}>{text('comment')}</Row>}
        {shared.length > 0 && (
          <Row label={t('dataWorkspace.hover.sharedWith')}>
            <span className="flex flex-wrap gap-1" data-testid={`data-hover-merges-${part}`}>
              {shared.map((i) => (
                <span key={i.key} className="min-w-0">
                  {goTo(i.target!, i.partner!)}
                </span>
              ))}
            </span>
          </Row>
        )}
        {closures.length > 0 && (
          <Row label={t('dataWorkspace.hover.closesTo')}>
            <span className="flex flex-col gap-0.5" data-testid={`data-hover-closures-${part}`}>
              {closures.map((i) => (
                <span key={i.key}>
                  {goTo(i.target!, i.partner!)}
                  {i.misclosure && <span className="ml-1.5 tabular-nums text-text-secondary">{i.misclosure}</span>}
                </span>
              ))}
            </span>
          </Row>
        )}
        {incoming && <Row label={t('dataWorkspace.hover.incoming')}>{incoming}</Row>}
        {outgoing && <Row label={t('dataWorkspace.hover.outgoing')}>{outgoing}</Row>}
        <Row label={t('dataWorkspace.hover.issues')}>
          <span className={issue === 'error' ? 'text-error' : issue === 'warning' ? 'text-warning-text' : ''}>
            {t(issue === 'error' ? 'dataWorkspace.hover.issueLevelError' : issue === 'warning' ? 'dataWorkspace.hover.issueLevelWarning' : 'dataWorkspace.hover.issueLevelNone')}
          </span>
        </Row>
      </dl>
    );
  } else {
    const kind = shotKindOf(ctx, row);
    const warnings = rowWarnings(ctx, row);
    const credit = shotCredit(ctx, row);
    const names = (people: readonly { name: string }[]) => people.map((p) => normalizeName(p.name)).join(', ');
    body = (
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        <Row label={t('dataWorkspace.hover.shot')}>
          <Prose text={prose.shotAt(row.lineId, row.shotIndex)} />
        </Row>
        <Row label={t('dataWorkspace.columns.length')}>{text('length')}</Row>
        <Row label={t('dataWorkspace.columns.azimuth')}>{`${text('azimuth')} (${text('azimuth_in')} / ${text('azimuth_out')})`}</Row>
        {text('inclination') && <Row label={t('dataWorkspace.columns.inclination')}>{text('inclination')}</Row>}
        <Row label={t('dataWorkspace.hover.depth')}>{`${text('depth_in')} → ${text('depth_out')} m`}</Row>
        <Row label={t('dataTable.columnsMenu.lrud')}>{['left', 'right', 'up', 'down'].map((k) => text(k as DataColumnKey) || '-').join(' / ')}</Row>
        <Row label={t('dataWorkspace.hover.kind')}>{t(SHOT_KIND_LABEL_KEY[kind])}</Row>
        {isShotFrozen(ctx, row) && <Row label={t('dataWorkspace.hover.frozen')}>{t('dataWorkspace.hover.frozenText')}</Row>}
        {warnings.length > 0 && (
          <Row label={t('dataWorkspace.hover.warnings')}>
            <ul className="flex flex-col" data-testid={`data-hover-warnings-${part}`}>
              {warnings.map((w, i) => (
                <li
                  key={`${w.code}-${i}`}
                  className={w.isResolved ? 'text-text-secondary line-through' : w.severity === 'error' ? 'text-error' : 'text-warning-text'}
                >
                  {w.isResolved ? `${w.message} (${t('dataWorkspace.hover.ignored')})` : w.message}
                </li>
              ))}
            </ul>
          </Row>
        )}
        {credit && (credit.surveyors.length > 0 || credit.explorers.length > 0 || credit.date) && (
          <Row label={t('dataWorkspace.hover.credit')}>
            <span className="flex flex-col">
              {credit.surveyors.length > 0 && <span>{t('dataWorkspace.hover.surveyedBy', { names: names(credit.surveyors) })}</span>}
              {credit.explorers.length > 0 && <span>{t('dataWorkspace.hover.exploredBy', { names: names(credit.explorers) })}</span>}
              {credit.date && <span>{t('dataWorkspace.hover.onDate', { date: credit.date })}</span>}
            </span>
          </Row>
        )}
        {text('comment') && <Row label={t('dataWorkspace.hover.comment')}>{text('comment')}</Row>}
      </dl>
    );
  }

  return (
    <div className="flex flex-col" data-testid={`data-hover-card-${part}`} onMouseDown={(e) => e.stopPropagation()}>
      {header}
      {edited && (
        <p className="mb-1.5 text-xs text-text-secondary" data-testid={`data-hover-edited-${part}`}>
          {editedTitle(t, edited)}
        </p>
      )}
      {body}
      <div className="mt-2 flex gap-2 border-t border-border pt-1.5 text-xs">
        <button
          type="button"
          className="rounded px-1.5 py-0.5 text-accent hover:bg-accent-10"
          onClick={(e) => {
            e.stopPropagation();
            nav.showOnMap(row);
          }}
          data-testid={`data-hover-show-on-map-${part}`}
        >
          {`${t('dataWorkspace.menu.showOnMap')} (${t('dataWorkspace.shortcuts.showOnMap')})`}
        </button>
        <button
          type="button"
          className="rounded px-1.5 py-0.5 text-accent hover:bg-accent-10"
          onClick={(e) => {
            e.stopPropagation();
            nav.openInSurvey(row);
          }}
          data-testid={`data-hover-open-in-survey-${part}`}
        >
          {`${t('dataWorkspace.menu.openInSurvey')} (${t('dataWorkspace.shortcuts.openInSurvey')})`}
        </button>
      </div>
    </div>
  );
}

/** The worst unresolved issue on the shots touching a station, or its own. */
export function stationIssueLevel(ctx: DataModelCtx, row: Extract<DataEntityRow, { kind: 'station' }>): 'error' | 'warning' | null {
  let level: 'error' | 'warning' | null = null;
  const consider = (list: readonly { severity: string; isResolved: boolean }[]) => {
    for (const w of list) {
      if (w.isResolved) continue;
      if (w.severity === 'error') level = 'error';
      else if (level === null) level = 'warning';
    }
  };
  consider(rowWarnings(ctx, row));
  const sec = ctx.linesById.get(row.lineId);
  if (sec) {
    for (const i of [row.stationIndex - 1, row.stationIndex]) {
      if (i < 0 || i >= sec.shotCount) continue;
      consider(ctx.warningsByShot.get(`${row.lineId}:${ctx.data.shotIds[sec.shotOffset + i]}`) ?? []);
    }
  }
  return level;
}

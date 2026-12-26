/**
 * A station's links as chips (zero datum, "Shared with", merges, closures
 * with their misclosure), laid out by LinkChipRow (whole chips, then "+N").
 * The grid draws them across the station row's shot-only cells, which a
 * station has no value in (`spanCells`). The line or station a chip goes to is a
 * line pill, the prose around it is not. A find match in the links outlines
 * the chip(s) it falls in.
 *
 * `GutterLinks` is the fallback when no shot-only column is shown: a link
 * icon with the count at the gutter's right, its tooltip listing the links;
 * a click goes to the first linked station.
 */
import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CellMarks } from '../common/SpreadsheetGrid/types';
import { LinkIcon } from '../common/icons';
import { getErrorColor } from '../../utils/colors';
import { testIdPart } from '../../utils/testId';
import type { DataModelCtx, StationRow } from './types';
import { decimalsOf, fmt } from './model/ctx';
import { stationRefKey } from './model/links';
import { itemsHit, linkItemLabel, type LinkItem } from './model/linkItems';
import { dataRowPart } from './dataTestIds';
import { LinkChipRow, type LinkChip } from './LinkChipRow';
import { LinkPartnerPill } from './LinkPartnerPill';
import type { DataNav } from './useDataNavigation';

const CHIP_CLS =
  'dw-chip sh-pill inline-flex min-w-0 shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs leading-none text-text-primary';

const stop = (e: { stopPropagation(): void }) => e.stopPropagation();

/** The items a find match falls in, and the one holding the current match. */
export function linkMatchState(items: readonly LinkItem[], marks: CellMarks | undefined): { hit: Set<number>; current: Set<number> } {
  if (!marks) return { hit: new Set(), current: new Set() };
  return { hit: itemsHit(items, marks.ranges), current: marks.current ? itemsHit(items, [marks.current]) : new Set() };
}

export const matchClass = (on: boolean, current: boolean): string =>
  on ? (current ? ' dw-match-outline dw-match-outline-current' : ' dw-match-outline') : '';

function itemTitle(item: LinkItem, ctx: DataModelCtx, t: TFunction): string {
  const name = item.partner?.text ?? '';
  switch (item.kind) {
    case 'zero':
      return t('dataWorkspace.links.zeroDatumTitle');
    case 'branch':
    case 'merge':
      return t('dataWorkspace.links.mergeTitle', { name });
    case 'closure': {
      const title = t('dataWorkspace.links.closureTitle', { name });
      const c = item.closure;
      if (!item.misclosure || !c || c.misclosure === null || c.errorPct === null) return title;
      return `${title}\n${t('dataWorkspace.links.misclosureTitle', {
        distance: fmt(ctx, c.misclosure, decimalsOf(ctx).length),
        percent: fmt(ctx, c.errorPct, 1),
      })}`;
    }
  }
}

/** A known misclosure takes its error level's colour. */
function misclosureColor(item: LinkItem): string {
  return item.closure?.errorPct == null ? 'var(--sh-station)' : getErrorColor(item.closure.errorPct);
}

function chipTestId(item: LinkItem, part: string): string {
  const target = item.target ? `${item.target.line_id}-${item.target.station_index}` : '';
  switch (item.kind) {
    case 'zero':
      return `data-chip-zero-${part}`;
    case 'branch':
      return `data-chip-branch-${part}-${target}`;
    case 'merge':
      return `data-chip-merge-${part}-${target}`;
    case 'closure':
      return `data-chip-closure-${part}-${testIdPart(item.closure?.closureId ?? '')}-${target}`;
  }
}

export function StationLinkChips({
  row,
  items,
  ctx,
  nav,
  marks,
}: {
  row: StationRow;
  items: readonly LinkItem[];
  ctx: DataModelCtx;
  nav: DataNav;
  /** Find matches in `linksSearchText(items)`. */
  marks?: CellMarks | undefined;
}) {
  const { t } = useTranslation();
  const part = dataRowPart(row);
  const { hit, current } = linkMatchState(items, marks);
  const chips: LinkChip[] = items.map((item, i) => {
    const match = matchClass(hit.has(i), current.has(i));
    const testId = chipTestId(item, part);
    const title = itemTitle(item, ctx, t);
    const label = linkItemLabel(item);
    if (!item.target || !item.partner) {
      return {
        key: item.key,
        label,
        node: (
          <span
            className={`${CHIP_CLS}${match} cursor-default`}
            style={{ '--o': 'var(--cc-zero-datum)' } as CSSProperties}
            title={title}
            data-testid={testId}
          >
            {item.before}
          </span>
        ),
      };
    }
    const target = item.target;
    // "Shared with" is said once for several lines in a row.
    const prose = items[i - 1]?.before === item.before ? '' : item.before.trim();
    return {
      key: item.key,
      label,
      node: (
        <button
          type="button"
          className="dw-link inline-flex min-w-0 max-w-full shrink-0 items-center gap-1 whitespace-nowrap text-xs text-text-secondary"
          title={title}
          onMouseDown={stop}
          onClick={(e) => {
            e.stopPropagation();
            nav.goToRow(stationRefKey(target));
          }}
          data-testid={testId}
        >
          {prose && <span className="shrink-0">{prose}</span>}
          <span className="inline-flex min-w-0 items-center gap-1">
            <LinkPartnerPill partner={item.partner} className={match.trim()} />
            {item.after && <span className="shrink-0">{item.after.trim()}</span>}
            {item.misclosure && (
              <span
                className="shrink-0 tabular-nums"
                style={{ color: misclosureColor(item) }}
                data-testid={`data-chip-misclosure-${part}-${testIdPart(item.closure?.closureId ?? '')}`}
              >
                {item.misclosure}
              </span>
            )}
          </span>
        </button>
      ),
    };
  });
  if (chips.length === 0) return null;
  return (
    // The span sits over the row's cells: keep presses on it (between the
    // chips too) from starting a cell selection under it.
    <span className="flex h-full w-full min-w-0 items-center px-2" onMouseDown={stop} data-testid={`data-links-span-${part}`}>
      <LinkChipRow chips={chips} testId={`data-links-${part}`} moreTestId={`data-links-more-${part}`} />
    </span>
  );
}

/** The links of a station whose chips have nowhere to go (no shot-only
 *  column shown): an icon + count; the tooltip lists them. */
export function GutterLinks({
  row,
  items,
  nav,
  marks,
}: {
  row: StationRow;
  items: readonly LinkItem[];
  nav: DataNav;
  marks?: CellMarks | undefined;
}) {
  const { t } = useTranslation();
  if (items.length === 0) return null;
  const part = dataRowPart(row);
  const { hit, current } = linkMatchState(items, marks);
  const first = items.find((i) => i.target !== null)?.target ?? null;
  const list = items.map(linkItemLabel).join('\n');
  const cls = `mr-0.5 flex h-5 shrink-0 items-center gap-0.5 rounded px-0.5 text-[11px] tabular-nums text-text-secondary${matchClass(hit.size > 0, current.size > 0)}`;
  const testId = `data-row-links-${part}`;
  const title = list;
  const ariaLabel = t('dataWorkspace.gutter.linksAria', { count: items.length, list });
  const content = (
    <>
      <LinkIcon size={12} />
      {items.length}
    </>
  );
  // Only a zero datum: nothing to go to.
  if (first === null) {
    return (
      <span className={`${cls} cursor-default`} title={title} aria-label={ariaLabel} onMouseDown={stop} data-testid={testId}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      tabIndex={-1}
      className={`${cls} hover:bg-accent-10 hover:text-accent`}
      title={title}
      aria-label={ariaLabel}
      onMouseDown={stop}
      onClick={(e) => {
        e.stopPropagation();
        nav.goToRow(stationRefKey(first));
      }}
      data-testid={testId}
    >
      {content}
    </button>
  );
}

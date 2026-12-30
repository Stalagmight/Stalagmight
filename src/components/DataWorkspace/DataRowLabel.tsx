/**
 * The row-name gutter of the Data workspace grid: a 3px tint stripe, the link
 * rail, the row's name (a station's bold with its Station ID; a shot's two
 * stations, `4 → 5`, indented), a revealed-row marker, a
 * station's link count (only when no shot-only column is shown), the "Show on
 * map" button (on row hover / the active row) and, right-aligned at the end,
 * the row's issue icon. Hovering the name opens the hover card
 * after a short delay, beside the gutter so it never covers the rows being
 * read; it closes on scroll, on any mouse press outside it and when a context
 * menu opens. Hovering a linked station highlights its partner rows.
 *
 * Names are plain text, except where a row shows a station that belongs to
 * another line, or a loop end: that one is a line pill in the other line's
 * colour, as everywhere in the app, so the unusual rows stand out. Where no
 * header row names the line (sorted, or the headers off) the row does.
 */
import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Tooltip } from '../common/Tooltip';
import { EyeIcon, PinIcon } from '../common/icons';
import type { CellMarks } from '../common/SpreadsheetGrid/types';
import { MarkedText } from '../common/SpreadsheetGrid/gridMarks';
import { EntityBlob, StationBlob } from '../common/EntityBlob';
import { shotEndMarks } from '../common/shotEndMarks';
import { useUIStore } from '../../store/uiStore';
import { syntacticLevelAtLeast } from '../../theme/syntacticPalette';
import { SHOT_ARROW } from '../../utils/formatters';
import type { DataEntityRow, DataModelCtx, StoredRow, EditedRow, ShotRow } from './types';
import { editedTitle, wasText } from './editedRows';
import type { RailCell } from './model/links';
import { linkedRowKeys, stationLinks } from './model/links';
import { labelsOf, rowName, rowStationId, stationIdText } from './model/rowNames';
import { rowNameOffsets } from './model/search';
import { graphemes, splitForEllipsis } from './model/elideMiddle';
import { DataRail, GUTTER_STRIPE, RAIL_LANE, RAIL_WIDTH } from './DataRail';
import { DataHoverCard } from './DataHoverCard';
import { matchClass } from './matchClass';
import { GutterLinks } from './StationLinkChips';
import { RowIssueIcon } from './RowIssueIcon';
import type { LinkItem } from './model/linkItems';
import { dataRowPart } from './dataTestIds';
import type { DataNav } from './useDataNavigation';

export const DATA_GUTTER_WIDTH = 232;
/** The tint stripe + link rail at the gutter's left: a line header row's
 *  content starts right after it (the grid's `groupContentInset`). */
export const GUTTER_RAIL_LANE = GUTTER_STRIPE + RAIL_WIDTH;
const NAME_LEFT = GUTTER_RAIL_LANE + 4;
/** Left inset of a line's colour dot centred over the rail's lane. */
export const LINE_DOT_LEFT = GUTTER_STRIPE + RAIL_LANE - 5;

/** Why a row the filters hide shows: a search match, a jump to it, or its line
 *  was in the filtered Sections and has left them. */
export type RevealReason = 'search' | 'nav' | 'left' | 'paste' | null;

const REVEAL_TITLE = {
  search: 'dataWorkspace.gutter.revealedSearch',
  nav: 'dataWorkspace.gutter.revealedNav',
  paste: 'dataWorkspace.gutter.revealedPaste',
  left: 'dataWorkspace.gutter.revealedLeft',
} as const;

/** The dashed edge of a row that shows for another reason than the filters. */
function RevealedEdge() {
  return <span className="dw-revealed-mark" aria-hidden="true" />;
}

interface Props {
  row: StoredRow;
  ctx: DataModelCtx;
  rail: RailCell | null;
  tint: string | null;
  revealed: RevealReason;
  /** The row stays, or keeps its place, only until Reapply. */
  edited?: EditedRow | undefined;
  nav: DataNav;
  /** Find matches on the row name (ROW_NAME_KEY): offsets into
   *  `rowNameSearchText`: the shown name, the Station ID, the name with its
   *  line. */
  nameMarks?: CellMarks | undefined;
  /** A station's links when no shot-only column is shown (their chips have
   *  nowhere to go): counted at the gutter's right. null otherwise. */
  gutterLinks?: readonly LinkItem[] | null;
  /** Find matches in the links (ROW_LINKS_KEY), for `gutterLinks`. */
  linkMarks?: CellMarks | undefined;
  /** Find matches in the issue text (ROW_ISSUES_KEY). */
  issueMarks?: CellMarks | undefined;
  /** A click on a shot's issue icon. */
  onResolveWarning: (row: ShotRow) => void;
  /** No header row says which line this row is on: the row does. */
  withLine?: boolean;
}

/** The marks that fall in `[start, start + length)`, as offsets into that part. */
export function marksWithin(marks: CellMarks | undefined, start: number, length: number): CellMarks | undefined {
  if (!marks) return undefined;
  const clip = ([from, to]: readonly [number, number]): readonly [number, number] => [
    Math.max(0, from - start),
    Math.min(length, to - start),
  ];
  const inside = ([from, to]: readonly [number, number]) => from < to;
  const ranges = marks.ranges.map(clip).filter(inside);
  const current = marks.current ? clip(marks.current) : undefined;
  if (current && inside(current)) return { ranges, current };
  return ranges.length > 0 ? { ranges } : undefined;
}

function Marked({ text, marks }: { text: string; marks: CellMarks | undefined }) {
  return marks ? <MarkedText text={text} marks={marks} /> : <>{text}</>;
}

/**
 * The row's name with its find highlight. A match in the shown name or the
 * Station ID is marked like a cell's (`sg-mark`); one in the line's name
 * highlights the whole name (`dw-name-match`) unless the row spells the line
 * out before it (`withLine`: `LinePrefix` is highlighted then); a pill is
 * outlined.
 */
function RowName({ row, ctx, marks, withLine }: { row: DataEntityRow; ctx: DataModelCtx; marks: CellMarks | undefined; withLine: boolean }) {
  const { t } = useTranslation();
  // Pills are drawn at the Full highlighting level only. Below it these rows
  // are plain text like the others, whose name says it in words: "12 (Main)".
  const pills = syntacticLevelAtLeast(useUIStore((s) => s.syntacticLevel), 'full');
  const labels = labelsOf(ctx);
  const name = rowName(ctx, row);
  const id = stationIdText(rowStationId(ctx, row));
  const at = rowNameOffsets(ctx, row);
  const nameMarks = marksWithin(marks, 0, name.length);
  const idMarks = marksWithin(marks, at.id, id.length);
  const lineMarks = withLine
    ? marksWithin(marks, at.nameInFull, name.length)
    : marksWithin(marks, at.full, at.nameInFull - at.full + name.length);
  const hit = nameMarks ?? idMarks ?? lineMarks;
  const pillClass = `min-w-0 max-w-full${matchClass(hit !== undefined, hit?.current !== undefined)}`;

  if (row.kind === 'station') {
    const ref = { line_id: row.lineId, station_index: row.stationIndex };
    // The slot shows another line's station, or a loop end.
    if (pills && labels.shown(ref)) return <StationBlob station={ref} className={pillClass} title="" />;
    return (
      <>
        <span className={`truncate${lineMatchClass(lineMarks)}`}>
          <Marked text={name} marks={nameMarks} />
        </span>
        {id !== '' && (
          <span className="dw-station-id">
            <span className="sr-only">{`${t('identity.stationId')} `}</span>
            <Marked text={id} marks={idMarks} />
          </span>
        )}
      </>
    );
  }

  const ends = pills ? shotEndMarks(labels, row.lineId, row.shotIndex) : null;
  if (ends) {
    return (
      <EntityBlob entity="shot" lineId={row.lineId} shotEnds={ends} className={pillClass}>
        {name}
      </EntityBlob>
    );
  }
  const from = labels.station({ line_id: row.lineId, station_index: row.shotIndex });
  const to = labels.station({ line_id: row.lineId, station_index: row.shotIndex + 1 });
  // The line pill's shot layout: two long names share the room evenly.
  return (
    <span className={`sh-lpill-shot${lineMatchClass(lineMarks)}`}>
      <span className="sh-lpill-main sh-lpill-shot-end">
        <Marked text={from} marks={marksWithin(nameMarks, 0, from.length)} />
      </span>{' '}
      <span className="sh-lpill-shot-arrow">
        <Marked text={SHOT_ARROW} marks={marksWithin(nameMarks, from.length + 1, SHOT_ARROW.length)} />
      </span>{' '}
      <span className="sh-lpill-main sh-lpill-shot-end">
        <Marked text={to} marks={marksWithin(nameMarks, name.length - to.length, to.length)} />
      </span>
    </span>
  );
}

/** The line before a row's name. Long names often differ only at their end
 *  ("... Passage A", "... Passage B"), so it is their middle that gives way. */
function LinePrefix({ name, marks }: { name: string; marks: CellMarks | undefined }) {
  const { head, tail } = splitForEllipsis(name);
  // Never less than a few letters, the kept end and the colon: a bare ":" says nothing.
  const minWidth = `${Math.min(tail ? 2 : 4, graphemes(head).length) + graphemes(tail).length + 1}ch`;
  return (
    <span className={`dw-line-prefix${lineMatchClass(marks)}`} style={{ minWidth }}>
      <span className="truncate">{head}</span>
      <span className="shrink-0 whitespace-pre">{`${tail}:`}</span>
    </span>
  );
}

const lineMatchClass = (marks: CellMarks | undefined): string =>
  marks ? (marks.current ? ' dw-name-match dw-name-match-current' : ' dw-name-match') : '';

/** Hover card trigger. The card closes (until the pointer leaves the name)
 *  when anything scrolls, on a mouse press anywhere but in the card itself,
 *  and when a context menu opens - also when that happens before the card's
 *  open delay ran out. */
function HoverName({
  row,
  ctx,
  nav,

  children,
}: {
  row: DataEntityRow;
  ctx: DataModelCtx;
  nav: DataNav;

  children: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const [suppressed, setSuppressed] = useState(false);
  useEffect(() => {
    if (!hovered) return undefined;
    const suppress = (e: Event) => {
      // The card's own links and buttons work as usual.
      if (e.type === 'mousedown' && e.target instanceof Element && e.target.closest('.dw-hover-card')) return;
      setSuppressed(true);
    };
    window.addEventListener('scroll', suppress, true);
    window.addEventListener('mousedown', suppress, true);
    window.addEventListener('contextmenu', suppress, true);
    return () => {
      window.removeEventListener('scroll', suppress, true);
      window.removeEventListener('mousedown', suppress, true);
      window.removeEventListener('contextmenu', suppress, true);
    };
  }, [hovered]);
  const press = () => setSuppressed(true);
  return (
    // A press on the name while the card is still pending (not open yet) must
    // cancel it too: the window listeners above only run once it is open.
    <span className="contents" onMouseDown={press} onContextMenu={press} data-testid={`data-row-hover-trigger-${dataRowPart(row)}`}>
      <Tooltip
        className="min-w-0 flex-1"
        tooltipClassName="dw-hover-card"
        tooltipTestId={`data-hover-${dataRowPart(row)}`}
        openDelayMs={350}
        closeDelayMs={250}
        placement="side"
        opaque
        open={suppressed ? false : undefined}
        onHoverChange={(on) => {
          setHovered(on);
          if (!on) setSuppressed(false);
          if (row.kind !== 'station') return;
          const keys = on ? linkedRowKeys(stationLinks(ctx, row.lineId, row.stationIndex, row.g)) : [];
          nav.setHoveredPartners(keys.length > 0 ? keys : null);
        }}
        content={<DataHoverCard row={row} />}
      >
        {children}
      </Tooltip>
    </span>
  );
}

function DataRowLabelImpl({ row, ctx, rail, tint, revealed, edited, nav, nameMarks, gutterLinks, linkMarks, issueMarks, onResolveWarning, withLine = false }: Props) {
  const { t } = useTranslation();
  const gutterRef = useRef<HTMLDivElement>(null);
  const part = dataRowPart(row);
  if (row.kind === 'line') {
    // A header row's gutter holds only the rail's branch elbow: the header's
    // own content (dot, name, counts) starts right after the rail, drawn by
    // the grid over the gutter (`groupContentStart: 'gutter'`).
    return (
      <div className="relative h-full w-full">
        {tint && <span className="absolute inset-y-0 left-0 w-[3px]" style={{ backgroundColor: tint }} aria-hidden="true" />}
        {rail && <DataRail cell={rail} />}
      </div>
    );
  }
  // Sorted rows are a flat list: no rail, and no shots between their stations.
  const sorted = withLine && !rail;
  const nameAt = rowNameOffsets(ctx, row);
  const name = (
    <span className={`dw-row-name flex min-w-0 items-baseline gap-1.5 truncate${row.kind === 'shot' && !sorted ? ' pl-3' : ''}`} data-testid={`data-row-name-${part}`}>
      {withLine && (
        <LinePrefix
          name={labelsOf(ctx).lineName(row.lineId)}
          marks={marksWithin(nameMarks, nameAt.full, nameAt.nameInFull - nameAt.full)}
        />
      )}
      <RowName row={row} ctx={ctx} marks={nameMarks} withLine={withLine} />
    </span>
  );

  // A link match is in the gutter only while the chips have no cells to be in.
  const found = [nameMarks, gutterLinks ? linkMarks : undefined, issueMarks].some((m) => m?.current);

  return (
    <div ref={gutterRef} className={`${found ? 'dw-gutter-match-current ' : ''}relative flex h-full w-full min-w-0 items-center text-left text-xs`}>
      {tint && <span className="absolute inset-y-0 left-0 w-[3px]" style={{ backgroundColor: tint }} aria-hidden="true" />}
      {rail && <DataRail cell={rail} />}
      {sorted && (
        <span
          className="absolute h-2.5 w-2.5 rounded-full"
          style={{ left: LINE_DOT_LEFT, backgroundColor: ctx.linesById.get(row.lineId)?.color }}
          aria-hidden="true"
        />
      )}
      <div className="flex min-w-0 flex-1 items-center" style={{ paddingLeft: NAME_LEFT }}>
        <HoverName row={row} ctx={ctx} nav={nav}>
          {name}
        </HoverName>
      </div>
      {edited && (
        <span className="dw-was" title={editedTitle(t, edited)} data-testid={`data-row-edited-${part}`}>
          <span className="dw-was-text">{wasText(t, edited)}</span>
          <RevealedEdge />
        </span>
      )}
      {revealed && !edited && (
        <span
          className="mr-0.5 flex shrink-0 items-center text-accent"
          title={t(REVEAL_TITLE[revealed])}
          data-testid={`data-row-revealed-${part}`}
        >
          <EyeIcon size={11} />
          <RevealedEdge />
        </span>
      )}
      {row.kind === 'station' && gutterLinks && <GutterLinks row={row} items={gutterLinks} nav={nav} marks={linkMarks} />}
      <button
        type="button"
        tabIndex={-1}
        className="dw-map-btn mr-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-accent-10 hover:text-accent"
        aria-label={t('dataWorkspace.menu.showOnMap')}
        title={t('dataWorkspace.gutter.showOnMap', { shortcut: t('dataWorkspace.shortcuts.showOnMap') })}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          nav.showOnMap(row);
        }}
        data-testid={`data-row-map-${part}`}
      >
        <PinIcon size={13} />
      </button>
      <RowIssueIcon row={row} ctx={ctx} marks={issueMarks} onResolve={onResolveWarning} />
    </div>
  );
}

export const DataRowLabel = memo(DataRowLabelImpl);

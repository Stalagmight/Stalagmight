/**
 * A station's links as the chips show them (zero datum, branch start, merges,
 * closures), in chip order, with the partner kept apart from the prose around
 * it so the chips can draw it as a line pill. One list feeds the chips, the
 * "+N" list, the gutter's link count and the find.
 *
 * A station on several lines is ONE station, whose name the row already says,
 * so "Shared with" names only the other line. A loop closure joins two
 * different stations, so "Closes to" names the line and the station.
 */
import type { StationRef } from '../../../types/project';
import type { DataModelCtx, StationRow } from '../types';
import { displayStationName, formatStationLabel } from '../../../utils/formatters';
import { tr } from './ctx';
import { labelsOf, stationIdText } from './rowNames';
import { misclosureText } from './columns';
import { stationLinks, type ClosureLink } from './links';

/** The line or the station a link goes to, as a line pill draws it. */
export interface LinkPartner {
  /** Its plain words: `Side Passage`, `Main Line / 3`. */
  text: string;
  /** The line whose colour the pill takes. */
  lineId: number;
  /** The line before a station's name; null when the pill names a line. */
  context: string | null;
  /** The station's or the line's name. */
  name: string;
  /** A station's Station ID; null for a line. */
  stationId: number | null;
  /** The line the station belongs to, when the pill names another one. */
  homeLineId?: number | null;
}

function linePartner(ctx: DataModelCtx, lineId: number): LinkPartner {
  const name = labelsOf(ctx).lineName(lineId);
  return { text: name, lineId, context: null, name, stationId: null };
}

function stationPartner(ctx: DataModelCtx, lineId: number, rawName: string, stationId: number | null): LinkPartner {
  const name = displayStationName(rawName);
  const context = labelsOf(ctx).lineName(lineId);
  return { text: formatStationLabel(name, context), lineId, context, name, stationId };
}

/**
 * The station `ref` on its own line, for a sentence that is about that line
 * (where a branch line starts). A station that belongs to a third line says so
 * by its home dot and in words, as a slot's pill does (`StationBlob` `bySlot`).
 */
export function slotPartner(ctx: DataModelCtx, ref: StationRef): LinkPartner {
  const labels = labelsOf(ctx);
  return {
    ...stationPartner(ctx, ref.line_id, labels.stationName(ref), labels.shownStationId(ref)),
    text: labels.station(ref, true),
    homeLineId: labels.ownerLine(ref),
  };
}

/**
 * The station at the other end of a closure. A loop end shows the name of the
 * very station it closes to, so from that station "Closes to Main Line / 3"
 * would name the row itself: the loop end's own station is named instead.
 */
export function closurePartner(ctx: DataModelCtx, ref: StationRef): LinkPartner {
  const labels = labelsOf(ctx);
  const own = labels.loopEndOwnStation(ref);
  if (own) return stationPartner(ctx, own.home_line ?? ref.line_id, own.name, own.id);
  return stationPartner(ctx, labels.ownerLine(ref) ?? ref.line_id, labels.stationName(ref), labels.shownStationId(ref));
}

export interface LinkItem {
  key: string;
  kind: 'zero' | 'branch' | 'merge' | 'closure';
  /** Prose before / after the partner's name ("Closes to " / ""). */
  before: string;
  /** null for the zero datum, which links to nothing. */
  partner: LinkPartner | null;
  after: string;
  /** A known closure's "Δ 0.7 m · 1.2 %"; '' otherwise. */
  misclosure: string;
  /** The station a click goes to; null for the zero datum. */
  target: StationRef | null;
  closure: ClosureLink | null;
}

const NAME_SLOT = '\u0000';

/** A translated "... {{name}} ..." split around the name. */
export function proseAround(ctx: Pick<DataModelCtx, 't'>, key: string, fallback: string): [string, string] {
  const text = tr(ctx, key, fallback, { name: NAME_SLOT });
  const at = text.indexOf(NAME_SLOT);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + NAME_SLOT.length)];
}

/** A chip in words, the Station ID it shows included: `Closes to Main Line / 3
 *  #3 · Δ 0.7 m · 1.2 %`. What the "+N" list shows and what find searches. */
export function linkItemLabel(item: LinkItem): string {
  const { partner } = item;
  const name = partner ? [partner.text, stationIdText(partner.stationId)].filter(Boolean).join(' ') : '';
  const main = `${item.before}${name}${item.after}`;
  return item.misclosure ? `${main} · ${item.misclosure}` : main;
}

const NONE: readonly LinkItem[] = Object.freeze([]);

export function stationLinkItems(ctx: DataModelCtx, row: StationRow): readonly LinkItem[] {
  const links = stationLinks(ctx, row.lineId, row.stationIndex, row.g);
  // Most stations: nothing (find runs this for every station row).
  if (!links.zeroDatum && links.merges.length === 0 && links.closures.length === 0) return NONE;
  const items: LinkItem[] = [];
  const base = { after: '', misclosure: '', closure: null };
  if (links.zeroDatum) {
    items.push({ ...base, key: 'zd', kind: 'zero', before: tr(ctx, 'dataWorkspace.links.zeroDatum', 'Zero datum'), partner: null, target: null });
  }
  const from = links.branchFrom;
  const [before, after] = proseAround(ctx, 'dataWorkspace.links.sharedWith', 'Shared with {{name}}');
  if (from) {
    items.push({
      ...base,
      key: 'from',
      kind: 'branch',
      before,
      after,
      partner: linePartner(ctx, from.line_id),
      target: from,
    });
  }
  for (const m of links.merges) {
    if (from && m.line_id === from.line_id && m.station_index === from.station_index) continue;
    items.push({
      ...base,
      key: `m-${m.line_id}-${m.station_index}`,
      kind: 'merge',
      before,
      after,
      partner: linePartner(ctx, m.line_id),
      target: m,
    });
  }
  if (links.closures.length > 0) {
    const [before, after] = proseAround(ctx, 'dataWorkspace.links.closesTo', 'Closes to {{name}}');
    // A station on several lines is a partner once per line; it is one station.
    const seen = new Set<string>();
    for (const c of [...links.closures].sort((a, b) => Number(a.transitive) - Number(b.transitive))) {
      const partner = closurePartner(ctx, c.partner);
      const station = `${c.closureId}:${partner.stationId ?? partner.text}`;
      if (seen.has(station)) continue;
      seen.add(station);
      items.push({
        key: `c-${c.closureId}-${c.partner.line_id}-${c.partner.station_index}`,
        kind: 'closure',
        before,
        after,
        partner,
        misclosure: misclosureText(ctx, c.misclosure, c.errorPct),
        target: c.partner,
        closure: c,
      });
    }
  }
  return items;
}

/**
 * The text find searches for a station's links (the `ROW_LINKS_KEY`
 * pseudo-column): the chip labels one per line, so no literal query spans two
 * chips. '' when the station has none.
 */
export function linksSearchText(items: readonly LinkItem[]): string {
  return items.map(linkItemLabel).join('\n');
}

/** Which items a set of [start, end) ranges into `linksSearchText` touch. */
export function itemsHit(items: readonly LinkItem[], ranges: readonly (readonly [number, number])[]): Set<number> {
  const hit = new Set<number>();
  let at = 0;
  items.forEach((item, i) => {
    const end = at + linkItemLabel(item).length;
    if (ranges.some(([s, e]) => s < end && e > at)) hit.add(i);
    at = end + 1;
  });
  return hit;
}

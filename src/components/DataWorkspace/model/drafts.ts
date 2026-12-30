/**
 * New shots typed into the Data grid before they are saved: where each one goes
 * in its line, what its row shows, and how the rows are spliced into a view.
 *
 * A draft keeps only what the user typed plus its place. Everything else a row
 * shows (station names, the carried depth) is derived here from the survey as it
 * is now, so an undo, a save or an edit next to a draft is reflected at once.
 * Completeness and blankness are Survey's draft rules (`dataTableDrafts`).
 */
import type { ShotData } from '../../../types/project';
import type { SurveyData } from '../../../types/survey-data';
import { completeDraftData, isBlankDraft } from '../../SingleSystemView/dataTableDrafts';
import { buildShotUpdates } from '../../SingleSystemView/dataTableEdits';
import { nameAfterEnd, nameBeforeStart, nameWithFreeLetter } from '../../../utils/importStationNames';
import type { DataColumnKey, DataModelCtx, DataRow, DataView, DraftPlace, DraftRow, ShotDraft, StoredRow } from '../types';
import { f32 } from './columns';
import { shotFieldOf } from './edits';
import { lineOrderOf } from './ctx';
import { labelsOf } from './rowNames';
import { lineRowKey, lineRunPosition, shotRowKey } from './rows';

/** A line's stored shots, as a draft's place needs them. */
export interface LineShots {
  offset: number;
  count: number;
  /** A view of the survey's shot ids. */
  ids: Uint32Array;
}

export function lineShotsOf(data: SurveyData, lineId: number): LineShots | null {
  const line = data.lines.find((l) => l.id === lineId);
  if (!line) return null;
  return {
    offset: line.shotOffset,
    count: line.shotCount,
    ids: data.shotIds.subarray(line.shotOffset, line.shotOffset + line.shotCount),
  };
}

export interface ResolvedPlace {
  /** The new shot's index among the line's stored shots. */
  index: number;
  /** Its spot in the line's run of rows (`lineRunPosition`: station i at 2i,
   *  shot i at 2i + 1), always between two of them. */
  position: number;
}

/** The shot this draft became is in the survey already (its answer is not). */
const isStored = (draft: ShotDraft, line: LineShots): boolean =>
  draft.saving && draft.shotsWhenSent !== undefined && line.count > draft.shotsWhenSent;

/** Where a draft goes now, or null when the shots it was between are gone. */
export function resolvePlace(place: DraftPlace, line: LineShots, drafts: readonly ShotDraft[]): ResolvedPlace | null {
  const atEnd = { index: line.count, position: line.count * 2 + 0.5 };
  const atStart = { index: 0, position: -0.5 };
  const inside = (index: number) => (index === line.count ? atEnd : { index, position: index * 2 + 0.5 });
  switch (place.kind) {
    case 'start':
      return line.count === 0 ? atEnd : atStart;
    case 'end':
      return atEnd;
    case 'between': {
      const after = place.after === null ? -1 : line.ids.indexOf(place.after);
      const before = place.before === null ? -1 : line.ids.indexOf(place.before);
      const index = after >= 0 ? after + 1 : before;
      if (index < 0) return null;
      return index === 0 ? atStart : inside(index);
    }
    case 'behind': {
      const parent = drafts.find((d) => d.key === place.draft);
      const at = parent ? resolvePlace(parent.place, line, drafts) : null;
      // The parent's shot is in the survey, its id not known yet: past that shot.
      // Else past the first station, for a shot added before it.
      if (at && parent && isStored(parent, line)) return inside(at.index + 1);
      return at && at.position < 0 ? inside(0) : at;
    }
  }
}

/** Nothing typed yet. A carried depth is an offer, not something typed. */
export function isBlank(draft: ShotDraft): boolean {
  return isBlankDraft({ key: 0, anchor: 'end', data: draft.data });
}

/** The draft's values with the carried Depth In filled in. */
export function draftValues(row: DraftRow): Partial<ShotData> {
  const { data, carry } = row.draft;
  if (data.depth_in !== undefined || carry === 'cleared' || row.carriedDepth === null) return data;
  return { ...data, depth_in: row.carriedDepth };
}

/** Depth In shows a carried value the user has not gone past yet. */
export function showsCarriedDepth(row: DraftRow): boolean {
  return row.draft.carry === 'offered' && row.draft.data.depth_in === undefined && row.carriedDepth !== null;
}

/** The shot to create, or null while a required field is empty. */
export function draftShotData(row: DraftRow): ShotData | null {
  const values = draftValues(row);
  const data = completeDraftData({ key: 0, anchor: 'end', data: values });
  return data && { ...data, temperature: values.temperature ?? null };
}

const AZIMUTHS: readonly DataColumnKey[] = ['azimuth', 'azimuth_in', 'azimuth_out'];

/** The columns a new shot cannot be saved without, given the shown ones: the
 *  azimuth as it is shown (the average, or its two legs). */
export function requiredColumns(isShown: (key: DataColumnKey) => boolean): DataColumnKey[] {
  const azimuths = isShown('azimuth') ? ['azimuth' as const] : AZIMUTHS.filter(isShown);
  return ['length', ...(azimuths.length > 0 ? azimuths : (['azimuth'] as const)), 'depth_in', 'depth_out'];
}

/** Of `required`, the ones this draft still needs. One azimuth leg is enough. */
export function missingColumns(row: DraftRow, required: readonly DataColumnKey[]): DataColumnKey[] {
  const v = draftValues(row);
  const has = (n: number | null | undefined) => typeof n === 'number' && Number.isFinite(n);
  const azimuth = has(v.azimuth_in) || has(v.azimuth_out);
  return required.filter((key) => {
    if (key === 'length') return !has(v.length);
    if (key === 'depth_in') return !has(v.depth_in);
    if (key === 'depth_out') return !has(v.depth_out);
    return !azimuth;
  });
}

/** `draft` with typed cells applied; `undefined` empties a required one. */
export function editDraft(draft: ShotDraft, cells: readonly { colKey: DataColumnKey; value: unknown }[]): ShotDraft {
  const data: Partial<ShotData> = { ...draft.data };
  let carry = draft.carry;
  for (const { colKey, value } of cells) {
    const field = shotFieldOf(colKey);
    if (!field) continue;
    if (value === undefined) {
      if (AZIMUTHS.includes(colKey)) {
        if (colKey !== 'azimuth_out') delete data.azimuth_in;
        if (colKey !== 'azimuth_in') delete data.azimuth_out;
      } else delete data[colKey as keyof ShotData];
      if (colKey === 'depth_in') carry = 'cleared';
      continue;
    }
    const legs = {
      azimuth_in: data.azimuth_in ?? NaN,
      azimuth_out: data.azimuth_out ?? NaN,
      pitch_in: data.pitch_in ?? null,
      pitch_out: data.pitch_out ?? null,
    };
    Object.assign(data, buildShotUpdates(legs, [{ colKey: field, value }]));
  }
  return { ...draft, data, carry };
}

/** Drafts and their places on one line, in the order their rows are drawn. One
 *  whose shot is stored goes once that shot's own row is `shown`: a filter may
 *  hide it, and the cursor must not be left on a neighbour. */
function placedOn(line: LineShots, lineId: number, drafts: readonly ShotDraft[], shown: (rowKey: string) => boolean) {
  return drafts
    .filter((d) => d.lineId === lineId)
    .flatMap((draft) => {
      const at = resolvePlace(draft.place, line, drafts);
      if (!at) return [];
      const stored = isStored(draft, line);
      // At the end its shot is the last one; elsewhere it took the draft's place.
      const index = stored && at.index === line.count ? line.count - 1 : at.index;
      if (stored && shown(shotRowKey(lineId, line.ids[index]!))) return [];
      return [{ draft, stored, at: stored ? { index, position: index * 2 + 0.5 } : at }];
    })
    .sort((a, b) => a.at.position - b.at.position);
}

/** The rows of one line's drafts. Names are given one after the other, as the
 *  backend will when it saves them in that order. */
function lineDraftRows(
  ctx: DataModelCtx,
  lineId: number,
  drafts: readonly ShotDraft[],
  shown: (rowKey: string) => boolean = () => true,
): (DraftRow & { position: number })[] {
  const { data } = ctx;
  const line = lineShotsOf(data, lineId);
  if (!line) return [];
  const labels = labelsOf(ctx);
  const names = labels.lineStationNames(lineId);
  const taken = new Set(names);
  const out: (DraftRow & { position: number })[] = [];
  for (const { draft, at, stored } of placedOn(line, lineId, drafts, shown)) {
    const previous = out[out.length - 1];
    const chained = previous?.position === at.position ? previous : null;
    // Opened behind a shot before the first station, it runs on from that station.
    const follows = chained ?? (draft.place.kind === 'behind' && previous?.key === draft.place.draft ? previous : null);
    const prepend = at.position < 0;
    const atLineEnd = at.index === line.count && !prepend;
    let from: string;
    let to: string;
    if (stored) {
      from = labels.station({ line_id: lineId, station_index: at.index });
      to = labels.station({ line_id: lineId, station_index: at.index + 1 });
    } else if (prepend) {
      from = nameBeforeStart(names[0] ?? '', taken);
      to = labels.station({ line_id: lineId, station_index: 0 });
      taken.add(from);
    } else {
      // It leaves the draft before it, or the stored station at its place.
      const station_index = Math.floor(at.position / 2);
      const base = chained ? chained.to : (names[station_index] ?? '');
      from = chained ? chained.to : labels.station({ line_id: lineId, station_index });
      to = atLineEnd ? nameAfterEnd(base, taken) : nameWithFreeLetter(base, taken);
      taken.add(to);
    }
    const above = at.index > 0 && !prepend ? line.offset + at.index - 1 : null;
    const below = at.index < line.count ? line.offset + at.index : null;
    const depth = (values: Float32Array, g: number | null) => (g === null ? null : f32(values[g]!));
    out.push({
      kind: 'draft',
      key: draft.key,
      lineId,
      lineOrder: lineOrderOf(data).get(lineId) ?? 0,
      order: -1,
      draft,
      from,
      to,
      carriedDepth: follows && !prepend ? (draftValues(follows).depth_out ?? null) : depth(data.shotDepthOut, above),
      nextDepth: depth(data.shotDepthIn, below),
      creditFrom:
        above !== null
          ? { shotId: data.shotIds[above]!, shotIndex: at.index - 1 }
          : below !== null
            ? { shotId: data.shotIds[below]!, shotIndex: at.index }
            : null,
      first: chained === null,
      follows: follows?.key ?? null,
      position: at.position,
    });
  }
  return out;
}

/** The row of one draft as it is now, or null when its place is gone. */
export function draftRowOf(ctx: DataModelCtx, drafts: readonly ShotDraft[], key: string): DraftRow | null {
  const draft = drafts.find((d) => d.key === key);
  return draft ? (lineDraftRows(ctx, draft.lineId, drafts).find((r) => r.key === key) ?? null) : null;
}

/**
 * The open row this one follows on from, if there is one (a refused save leaves
 * two). It has to be saved first: stored without it, the new shot would leave
 * another station than its row says, or take the other one's name.
 */
export function openRowBefore(ctx: DataModelCtx, drafts: readonly ShotDraft[], row: DraftRow): DraftRow | null {
  const above = row.follows === null ? null : draftRowOf(ctx, drafts, row.follows);
  return above && !above.draft.saving && !isBlank(above.draft) ? above : null;
}

/**
 * The view with every draft's row at its place. Filters, a collapsed line and
 * the find never hide one (what is typed must stay in sight); a line of which
 * nothing else is shown gets its header back for it. A sorted view has no place
 * between two shots, so it shows none.
 */
export function withDrafts(
  view: DataView,
  rowByKey: ReadonlyMap<string, StoredRow>,
  ctx: DataModelCtx,
  drafts: readonly ShotDraft[],
): DataView {
  if (drafts.length === 0 || !view.surveyOrder) return view;
  let keys: Set<string> | null = null;
  const shown = (rowKey: string) => (keys ??= new Set(view.rows.map((r) => r.key))).has(rowKey);
  const groups = [...new Set(drafts.map((d) => d.lineId))]
    .map((lineId) => ({ lineId, rows: lineDraftRows(ctx, lineId, drafts, shown), next: 0, seen: false }))
    .filter((g) => g.rows.length > 0)
    .sort((a, b) => a.rows[0]!.lineOrder - b.rows[0]!.lineOrder);
  if (groups.length === 0) return view;

  const rows: DataRow[] = [];
  let g = 0;
  const put = (group: (typeof groups)[number], upTo: number) => {
    if (!group.seen) {
      group.seen = true;
      const header = rowByKey.get(lineRowKey(group.lineId));
      if (header) rows.push(header);
    }
    const start = group.next;
    while (group.next < group.rows.length && group.rows[group.next]!.position < upTo) rows.push(group.rows[group.next++]!);
    const count = group.next - start;
    if (count > 1) {
      group.rows[start]!.runLength = count;
      group.rows[group.next - 1]!.runLength = count;
    }
  };
  for (const row of view.rows) {
    while (g < groups.length && groups[g]!.rows[0]!.lineOrder < row.lineOrder) put(groups[g++]!, Infinity);
    const group = groups[g];
    if (group?.lineId === row.lineId) {
      if (row.kind === 'line') group.seen = true;
      else if (row.kind !== 'draft') {
        // With the headers off, or dropped, the line starts at this row.
        group.seen = true;
        put(group, lineRunPosition(row));
      }
    }
    rows.push(row);
  }
  while (g < groups.length) put(groups[g++]!, Infinity);
  return { ...view, rows };
}

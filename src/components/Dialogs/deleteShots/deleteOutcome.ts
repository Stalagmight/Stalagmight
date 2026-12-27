/**
 * What deleting shots does, as the rows under each choice of the Delete
 * Shot(s) dialog: a label and what becomes of it. The facts are the backend's
 * dry runs of the two deletes (`DeleteOutcome`); nothing is inferred from the
 * row order, since with the only zero datum past the shot it is the earlier
 * stations that move.
 *
 * Both choices list the same rows in the same order, so they compare at a
 * glance: a row is there when either choice changes it.
 */
import type { TFunction } from 'i18next';
import type { ClosurePair, DeleteOutcome, StationMove, StationPair } from '../../../types/commands';
import type { StationRef } from '../../../types/project';
import type { IdentityLabels } from '../../../utils/stationIdentity';
import { identityNoticeMessage } from '../../../utils/identityNotice';
import { rangeDeleteCase } from '../../../utils/contextMenuHelpers';

/** Close the gap (or take an end off the line), or split the line in two. */
export type DeleteChoice = 'shift' | 'split';

/** The shots `start..=end` (by index) of a line of `total` shots. */
export interface DeleteTarget {
  lineId: number;
  start: number;
  end: number;
  total: number;
}

export type DeleteOutcomes = Partial<Record<DeleteChoice, DeleteOutcome>>;

export interface OutcomeRow {
  key: string;
  label: string;
  /** May hold prose tokens (`<Prose>`). */
  value: string;
  /** The choice changes it: drawn in the warning colour. */
  changes: boolean;
}

export interface OutcomeWords {
  t: TFunction;
  labels: Pick<IdentityLabels, 'station' | 'lineName'>;
  /** A length or depth, without its unit. */
  metres: (value: number) => string;
}

/** Rows of one kind beyond this many are summed up in one. */
const MAX_ROWS_PER_KIND = 3;

const slotKey = (ref: StationRef) => `${ref.line_id}:${ref.station_index}`;

/** The station indices `[first, last]` that stay on the line before the shots
 *  and after them; null when there are none. */
export function keptRuns(
  { start, end, total }: DeleteTarget,
  choice: DeleteChoice,
): { before: [number, number] | null; after: [number, number] | null } {
  const kind = rangeDeleteCase(start, end, total);
  if (kind === 'prefix') return { before: null, after: [end + 1, total] };
  if (kind === 'suffix') return { before: [0, start], after: null };
  return { before: [0, start], after: [choice === 'split' ? end + 1 : end + 2, total] };
}

/** The move of the station at `ref`, if it moves. */
export function moveOf(outcome: DeleteOutcome, ref: StationRef): StationMove | undefined {
  return outcome.moves.find((m) =>
    m.stations.some((r) => r.line_id === ref.line_id && r.first <= ref.station_index && ref.station_index <= r.last),
  );
}

const distanceOf = (move: StationMove) => Math.hypot(move.east_m, move.north_m);

const COMPASS = ['east', 'northEast', 'north', 'northWest', 'west', 'southWest', 'south', 'southEast'] as const;

/** The compass direction of a move, to the nearest of eight. */
export function directionOf(move: Pick<StationMove, 'east_m' | 'north_m'>): (typeof COMPASS)[number] {
  const eighths = Math.round(Math.atan2(move.north_m, move.east_m) / (Math.PI / 4));
  return COMPASS[(eighths + 8) % 8]!;
}

/** What `moves` (one per distinct vector) does to `count` things. */
function moveText({ t, metres }: OutcomeWords, moves: readonly StationMove[], count: number): string {
  const one = moves[0];
  if (!one) return t('dialogs.deleteShots.rows.stay', { count });
  if (moves.length > 1) {
    const distance = metres(Math.max(...moves.map(distanceOf)));
    return t('dialogs.deleteShots.rows.moveUpTo', { count, distance });
  }
  const direction = t(`dialogs.deleteShots.compass.${directionOf(one)}`);
  return t('dialogs.deleteShots.rows.move', { count, distance: metres(distanceOf(one)), direction });
}

/** The distinct moves of `line`'s stations `[first, last]`; a stretch that
 *  only partly moves says how far at most, so it never reads as staying. */
function movesWithin(outcome: DeleteOutcome, line: number, [first, last]: [number, number]): StationMove[] {
  return outcome.moves.filter((m) =>
    m.stations.some((r) => r.line_id === line && r.first <= last && first <= r.last),
  );
}

function stationsLabel({ t, labels }: OutcomeWords, line: number, [first, last]: [number, number]): string {
  const name = (index: number) => labels.station({ line_id: line, station_index: index });
  return first === last
    ? t('dialogs.deleteShots.rows.station', { name: name(first) })
    : t('dialogs.deleteShots.rows.stations', { first: name(first), last: name(last) });
}

/** One thing a choice may change, whatever its kind. */
interface Item {
  key: string;
  label: string;
  stays: string;
  /** What becomes of it, per choice that changes it. */
  gone: Partial<Record<DeleteChoice, string>>;
}

/** The rows of `items`: the first few one by one, the rest summed up. */
function itemRows(
  words: OutcomeWords,
  choice: DeleteChoice,
  kind: 'connections' | 'closures' | 'datums' | 'comments',
  items: readonly Item[],
): OutcomeRow[] {
  const { t } = words;
  const shown = items.length > MAX_ROWS_PER_KIND + 1 ? items.slice(0, MAX_ROWS_PER_KIND) : items;
  const rest = items.slice(shown.length);
  const rows = shown.map((item): OutcomeRow => {
    const gone = item.gone[choice];
    return { key: `${kind}:${item.key}`, label: item.label, value: gone ?? item.stays, changes: gone !== undefined };
  });
  if (rest.length > 0) {
    const changed = rest.filter((item) => item.gone[choice] !== undefined).length;
    rows.push({
      key: `${kind}:rest`,
      label: t(`dialogs.deleteShots.rows.more.${kind}`, { count: rest.length }),
      value: changed === 0
        ? t(`dialogs.deleteShots.rows.moreStay.${kind}`)
        : t(`dialogs.deleteShots.rows.moreGone.${kind}`, { count: changed }),
      changes: changed > 0,
    });
  }
  return rows;
}

/** The items of one kind over both choices, in the order they are met. */
function collect<T>(
  outcomes: DeleteOutcomes,
  read: (outcome: DeleteOutcome) => readonly (readonly [T, string])[],
  describe: (item: T) => Omit<Item, 'gone'>,
): Item[] {
  const items = new Map<string, Item>();
  for (const choice of ['shift', 'split'] as const) {
    const outcome = outcomes[choice];
    if (!outcome) continue;
    for (const [thing, gone] of read(outcome)) {
      const described = describe(thing);
      const item = items.get(described.key) ?? { ...described, gone: {} };
      item.gone[choice] = gone;
      items.set(described.key, item);
    }
  }
  return [...items.values()];
}

/**
 * The consequence rows of `choice`, none without its outcome. `lines` is the
 * last row: what is left of the line, by name and length.
 */
export function outcomeRows(
  words: OutcomeWords,
  target: DeleteTarget,
  outcomes: DeleteOutcomes,
  choice: DeleteChoice,
  lines?: Omit<OutcomeRow, 'key' | 'changes'>,
): OutcomeRow[] {
  const { t, labels, metres } = words;
  const { lineId } = target;
  const outcome = outcomes[choice];
  if (!outcome) return [];
  const all = Object.values(outcomes);
  const rows: OutcomeRow[] = [];

  // The line's own stations: those after the shots always, those before
  // them when some choice moves them (or nothing is left after).
  const { before, after } = keptRuns(target, choice);
  const beforeMoves = before !== null && all.some((o) => movesWithin(o, lineId, before).length > 0);
  for (const run of [before && (beforeMoves || !after) ? before : null, after]) {
    if (!run) continue;
    const moves = movesWithin(outcome, lineId, run);
    rows.push({
      key: `stations:${run === after ? 'after' : 'before'}`,
      label: stationsLabel(words, lineId, run),
      value: moveText(words, moves, run[1] - run[0] + 1),
      changes: moves.length > 0,
    });
  }

  // Lines that come along with the stations they hang on.
  const along = new Set(all.flatMap((o) => o.moves.flatMap((m) => m.stations.map((r) => r.line_id))));
  along.delete(lineId);
  if (along.size > 0) {
    const moves = outcome.moves.filter((m) => m.stations.some((r) => r.line_id !== lineId));
    const [only] = along;
    rows.push({
      key: 'along',
      label: along.size === 1 ? labels.lineName(only!) : t('dialogs.deleteShots.rows.linesAlong', { count: along.size }),
      value: moveText(words, moves, along.size),
      changes: moves.length > 0,
    });
  }

  const connections = collect<StationPair>(
    outcomes,
    (o) => o.removed_merges.map((pair) => [pair, t('dialogs.deleteShots.rows.disconnected', { station: labels.station(pair.station_a) })]),
    (pair) => ({
      key: `${slotKey(pair.station_a)}-${slotKey(pair.station_b)}`,
      label: labels.lineName(pair.station_b.line_id),
      stays: t('dialogs.deleteShots.rows.connected', { station: labels.station(pair.station_a) }),
    }),
  );
  rows.push(...itemRows(words, choice, 'connections', connections));

  const closures = collect<StationPair | ClosurePair>(
    outcomes,
    (o) => [
      ...o.removed_closures.map((c) => [c, t('dialogs.deleteShots.rows.removed')] as const),
      ...o.closures_across_one_shot.map((c) => [c, t('dialogs.deleteShots.rows.acrossOneShot')] as const),
      ...o.closure_to_merge.map((c) => [c, t('dialogs.deleteShots.rows.junction')] as const),
    ],
    (pair) => ({
      key: `${slotKey(pair.station_a)}-${slotKey(pair.station_b)}`,
      label: t('dialogs.deleteShots.rows.closure', {
        a: labels.station(pair.station_a, true),
        b: labels.station(pair.station_b, true),
      }),
      stays: t('dialogs.deleteShots.rows.kept'),
    }),
  );
  rows.push(...itemRows(words, choice, 'closures', closures));

  for (const kind of ['datums', 'comments'] as const) {
    const items = collect<StationRef>(
      outcomes,
      (o) => o[`removed_${kind}`].map((ref) => [ref, t('dialogs.deleteShots.rows.removed')]),
      (ref) => ({
        key: slotKey(ref),
        label: t(`dialogs.deleteShots.rows.${kind}`, { station: labels.station(ref) }),
        stays: t('dialogs.deleteShots.rows.kept'),
      }),
    );
    rows.push(...itemRows(words, choice, kind, items));
  }

  // A depth is the mean of a station's readings, so it can change where the
  // shot's own reading goes. One that reads the same is not worth a row.
  const depths = new Map<string, { station: StationRef; from: number }>();
  for (const change of all.flatMap((o) => o.depth_changes)) {
    if (metres(change.from_m) !== metres(change.to_m)) {
      depths.set(slotKey(change.station), { station: change.station, from: change.from_m });
    }
  }
  for (const [key, { station, from }] of depths) {
    const change = outcome.depth_changes.find((d) => slotKey(d.station) === key);
    rows.push({
      key: `depth:${key}`,
      label: t('dialogs.deleteShots.rows.depth', { station: labels.station(station, station.line_id !== lineId) }),
      value: change
        ? t('dialogs.deleteShots.rows.depthChanges', { from: metres(change.from_m), to: metres(change.to_m) })
        : t('dialogs.deleteShots.rows.depthStays', { from: metres(from) }),
      changes: change !== undefined,
    });
  }

  // Names and comments the delete changes by itself (an archived station
  // coming back, a letter): the notice's own words.
  const names = identityNoticeMessage(outcome.identities, labels.lineName);
  if (all.some((o) => identityNoticeMessage(o.identities, labels.lineName) !== null)) {
    rows.push({
      key: 'names',
      label: t('dialogs.deleteShots.rows.names'),
      value: names ?? t('dialogs.deleteShots.rows.namesStay'),
      changes: names !== null,
    });
  }

  if (lines) rows.push({ key: 'lines', ...lines, changes: false });
  return rows;
}

/**
 * Whether deleting the one shot changes nothing but the shot itself, so there
 * is no choice to make: its length is exactly 0 and its depth does not change
 * (a short tie, however small, moves its neighbours), and closing the gap
 * moves nothing and takes nothing along with the station.
 */
export function deletesOnlyTheShot(
  shot: { length: number; depth_in: number; depth_out: number },
  shift: DeleteOutcome | undefined,
): boolean {
  if (shot.length !== 0 || shot.depth_in !== shot.depth_out || !shift || shift.identities) return false;
  return [
    shift.moves,
    shift.depth_changes,
    shift.removed_merges,
    shift.removed_closures,
    shift.closures_across_one_shot,
    shift.closure_to_merge,
    shift.removed_datums,
    shift.removed_comments,
  ].every((list) => list.length === 0);
}

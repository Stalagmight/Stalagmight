/**
 * Keeping the table still while it is edited.
 *
 * The filters, the find's "only rows with matches" and the sort run when the
 * user sets them, not after each edit. What each row was let in (or placed) by
 * is remembered in an `AppliedList` and carried over to every new state of the
 * data, so an edit, an undo or a change made in another mode never takes a row
 * away or moves it. Setting the filters / the find / the sort again, or
 * Reapply, runs them afresh. A row that starts to match shows at once: the
 * table never hides a match, it only keeps rows that no longer are one.
 *
 * Pure: `buildDataView` reads the list it returned last and returns the next.
 */
import type {
  DataColumnDef,
  DataColumnKey,
  DataEntityRow,
  DataModelCtx,
  DataRow,
  EditedValue,
  FilterState,
  SortState,
} from '../types';
import { isEntityRow } from './rows';

/** Verdicts per row (bits, aligned with `AppliedList.rows`): what holds now,
 *  and what holds or held since the run. */
export interface HeldVerdicts {
  now: Uint8Array;
  held: Uint8Array;
  /** 1 = the row had a part in the list: listed itself, or the reason a row
   *  beside it was. Any other row has nothing to keep. */
  used: Uint8Array;
  /** Rows an edit took a verdict from: the values that did it, as they read before. */
  was: ReadonlyMap<string, readonly EditedValue[]>;
}

/** The value a row was sorted by, kept because an edit changed it since. */
export interface SortPin {
  value: number | string | null;
  text: string;
}

export interface AppliedList {
  /** The data the list was last carried over to. */
  rows: readonly DataRow[];
  ctx: DataModelCtx;
  filters: (HeldVerdicts & { state: FilterState; run: number }) | null;
  /** The find, while it decides which rows show. `key` names the search. */
  find: (HeldVerdicts & { key: string; run: number }) | null;
  sort: { state: SortState; run: number; pins: ReadonlyMap<string, SortPin>; listed: Uint8Array } | null;
}

/** How the rows of the last list became the rows of this one. */
export interface CarryOver {
  before: AppliedList;
  /** Index in `before.rows` of the row now at `i`, or -1 for a new row. */
  from: (i: number) => number;
  /** The survey changed. False when only the way it is read did (geometry,
   *  decimals, locale): values that move then are nobody's edit. When both did
   *  in one step (an undo in the Closures Computed View, an edit in Survey after
   *  leaving that view) it counts as an edit: a row too many can be reapplied
   *  away, a lost one is what this file prevents. */
  edited: boolean;
}

/**
 * Match rows across an edit. A shot keeps its key. A station's key is its
 * position in the line, which shifts when a shot is inserted or removed before
 * it, so the shot it starts (else the one it ends) says which station it was.
 */
export function rowOrigins(before: readonly DataRow[], after: readonly DataRow[]): (i: number) => number {
  if (before === after || (before.length === after.length && after.every((r, i) => r.key === before[i]!.key))) {
    return (i) => i;
  }
  const index = new Map(before.map((r, i) => [r.key, i]));
  const origin = new Int32Array(after.length).fill(-1);
  const taken = new Uint8Array(before.length);
  const claim = (i: number, b: number) => {
    if (before[b]?.kind !== 'station' || taken[b]) return;
    origin[i] = b;
    taken[b] = 1;
  };
  after.forEach((row, i) => {
    if (row.kind !== 'station') origin[i] = index.get(row.key) ?? -1;
  });
  const shotAt = (i: number) => (after[i]?.kind === 'shot' ? origin[i]! : -1);
  after.forEach((row, i) => {
    if (row.kind === 'station' && shotAt(i + 1) >= 0) claim(i, shotAt(i + 1) - 1);
  });
  after.forEach((row, i) => {
    if (row.kind !== 'station' || origin[i]! >= 0) return;
    if (shotAt(i - 1) >= 0) claim(i, shotAt(i - 1) + 1);
    // A line without shots: its one station.
    else if (after[i - 1]?.kind !== 'shot' && after[i + 1]?.kind !== 'shot') claim(i, index.get(row.key) ?? -1);
  });
  return (i) => origin[i]!;
}

export function carryOver(before: AppliedList | null, rows: readonly DataRow[], ctx: DataModelCtx): CarryOver | null {
  if (!before) return null;
  return {
    before,
    from: rowOrigins(before.rows, rows),
    edited: before.ctx !== ctx && (before.ctx.basis === ctx.basis || before.ctx.project !== ctx.project),
  };
}

/**
 * The verdicts to list by: a row keeps every verdict it had. When the values
 * moved without an edit, it keeps only what an earlier edit already took.
 */
export function holdVerdicts(
  now: Uint8Array,
  last: Pick<HeldVerdicts, 'now' | 'held' | 'used'> | null,
  carry: CarryOver | null,
): Uint8Array {
  if (!last || !carry) return now;
  let held: Uint8Array | null = null;
  for (let i = 0; i < now.length; i++) {
    const b = carry.from(i);
    if (b < 0 || last.used[b] !== 1) continue;
    const kept = carry.edited ? last.held[b]! : last.held[b]! & ~last.now[b]!;
    if ((kept & ~now[i]!) === 0) continue;
    held ??= now.slice();
    held[i]! |= kept;
  }
  return held ?? now;
}

/** For each row that lost a verdict: what `columnsOf` its cells read before. */
export function valuesBefore(
  rows: readonly DataRow[],
  ctx: DataModelCtx,
  columnByKey: ReadonlyMap<DataColumnKey, DataColumnDef>,
  verdicts: { now: Uint8Array; held: Uint8Array },
  last: HeldVerdicts | null,
  carry: CarryOver | null,
  columnsOf: (row: DataEntityRow) => readonly DataColumnKey[],
): Map<string, EditedValue[]> {
  const out = new Map<string, EditedValue[]>();
  if (!last || !carry || verdicts.held === verdicts.now) return out;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!isEntityRow(row) || verdicts.held[i] === verdicts.now[i]) continue;
    const earlier = carry.before.rows[carry.from(i)];
    if (!isEntityRow(earlier)) continue;
    const known = last.was.get(earlier.key);
    const values: EditedValue[] = [];
    for (const colKey of columnsOf(row)) {
      const col = columnByKey.get(colKey);
      if (!col) continue;
      const text =
        known?.find((v) => v.colKey === colKey)?.text ?? (carry.edited ? col.text(earlier, carry.before.ctx) : undefined);
      if (text !== undefined && text !== col.text(row, ctx)) values.push({ colKey, text });
    }
    out.set(row.key, values);
  }
  return out;
}

/** The values to sort by where an edit changed them: the ones each row was
 *  placed by. A value that is back needs no pin. */
export function holdSortValues(
  rows: readonly DataRow[],
  ctx: DataModelCtx,
  col: DataColumnDef,
  last: AppliedList['sort'],
  carry: CarryOver | null,
): Map<string, SortPin> {
  const pins = new Map<string, SortPin>();
  if (!last || !carry || (!carry.edited && last.pins.size === 0)) return pins;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const b = carry.from(i);
    const earlier = carry.before.rows[b];
    if (!isEntityRow(row) || !isEntityRow(earlier) || last.listed[b] !== 1) continue;
    let pin = last.pins.get(earlier.key);
    if (!pin) {
      if (!carry.edited) continue;
      pin = { value: col.value(earlier, carry.before.ctx), text: '' };
      if (Object.is(pin.value, col.value(row, ctx))) continue;
      pin.text = col.text(earlier, carry.before.ctx);
    }
    if (!Object.is(pin.value, col.value(row, ctx))) pins.set(row.key, pin);
  }
  return pins;
}

/**
 * The pinned rows a fresh sort would move. The rows that did not change keep
 * their order in both lists, so a row is out of place when it stands between
 * other ones of them, or when it changed places with another edited row.
 */
export function misplacedRows(
  shown: readonly DataRow[],
  fresh: readonly DataRow[],
  pins: ReadonlyMap<string, SortPin>,
): Set<string> {
  const out = new Set<string>();
  if (shown.every((r, i) => r === fresh[i])) return out;
  const placesOf = (list: readonly DataRow[]) => {
    const places = new Map<string, number>();
    let unchangedBefore = 0;
    for (const r of list) {
      if (pins.has(r.key)) places.set(r.key, unchangedBefore);
      else unchangedBefore++;
    }
    return places;
  };
  const freshPlaces = placesOf(fresh);
  for (const [key, place] of placesOf(shown)) if (freshPlaces.get(key) !== place) out.add(key);
  const rest = (list: readonly DataRow[]) => list.filter((r) => !out.has(r.key));
  const freshRest = rest(fresh);
  rest(shown).forEach((r, i) => r !== freshRest[i] && out.add(r.key));
  return out;
}

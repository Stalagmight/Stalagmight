/**
 * The Data workspace's row filters: row type, lines, quick filters and the
 * ANDed column conditions.
 *
 * ## Cross-kind semantics (one rule for quick filters and conditions)
 *
 * Station rows and shot rows carry different columns. A predicate on a column
 * that both kinds have (comment, line, issues...) is checked on every row
 * directly. A predicate on a column only ONE kind has is checked on that kind,
 * and the other kind follows its neighbours in the line's chain, so the
 * chain stays readable:
 *
 *  - a SHOT-only predicate (Length > 30, frozen, jumps/references, has issues):
 *    a shot passes when it satisfies them; a station passes when a shot that
 *    starts or ends at it does (the stations bracketing the kept shots);
 *  - a STATION-only predicate (Depth > 50, has links): a station passes when it
 *    satisfies them; a shot passes when its from- or to-station does.
 *
 * All shot-only predicates are judged together on the SAME neighbouring shot
 * (and all station-only ones on the same neighbouring station): a station next
 * to one long shot and another north-facing shot does not pass
 * "Length > 30 AND Azimuth < 10". Predicates on shared columns always judge the
 * row itself. With both kinds of predicate, a row needs both: "Length > 30 AND
 * Depth > 50" keeps the long shots that touch a deep station and the deep
 * stations that touch a long shot.
 *
 * The row-type control only hides a kind afterwards; it never changes which
 * rows match ("Stations" + "Length > 30" = the stations at the ends of long
 * shots). The line scope applies to every row directly.
 */
import { getLocaleSeparators, parseLocaleNumber } from '../../common/SpreadsheetGrid/gridClipboard';
import { shotKindFromFlags } from '../../../types/survey-data';
import { resolveScope } from './lineScope';
import type {
  DataColumnDef,
  DataColumnKey,
  DataColumnMeta,
  DataEntityRow,
  DataModelCtx,
  StoredRow,
  DataValueType,
  FilterCondition,
  FilterOp,
  FilterState,
  QuickFilters,
  ShotRow,
  StationRow,
} from '../types';

type RowPred = (row: DataEntityRow) => boolean;

/** One active predicate, with the column whose value decides it (none for the
 *  quick filters that read no cell: issues, links, frozen). */
interface Pred<R> {
  test: (row: R) => boolean;
  colKey?: DataColumnKey;
}

/** Operators offered per value type, in menu order. */
const OPS_BY_TYPE: Record<DataValueType, readonly FilterOp[]> = {
  number: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'empty', 'notEmpty'],
  text: ['contains', 'notContains', 'eq', 'neq', 'empty', 'notEmpty'],
  enum: ['eq', 'neq', 'empty', 'notEmpty'],
  date: ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'empty', 'notEmpty'],
};

export function opsForValueType(type: DataValueType): readonly FilterOp[] {
  return OPS_BY_TYPE[type];
}

/** `empty` / `notEmpty` take no value. */
export function opNeedsValue(op: FilterOp): boolean {
  return op !== 'empty' && op !== 'notEmpty';
}

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type ConditionProblem = 'needsValue' | 'notANumber' | 'notADate';

/**
 * Why a condition can't be applied, or null when it can. The model ignores an
 * invalid condition (it filters nothing) and the builder refuses to add one.
 */
export function conditionProblem(
  cond: Pick<FilterCondition, 'op' | 'value'>,
  meta: Pick<DataColumnMeta, 'valueType'>,
  locale: string,
): ConditionProblem | null {
  if (!opNeedsValue(cond.op)) return null;
  const raw = cond.value.trim();
  if (raw === '') return 'needsValue';
  if (meta.valueType === 'number' && parseLocaleNumber(raw, locale) === undefined) return 'notANumber';
  if (meta.valueType === 'date' && !ISO_DAY_RE.test(raw)) return 'notADate';
  return null;
}

/** Fraction digits a number needs ("10" -> 0, 10.04 -> 2), capped at 10. */
export function minimalDecimals(n: number): number {
  let d = 0;
  while (d < 10) {
    const scaled = n * 10 ** d;
    if (Math.abs(scaled - Math.round(scaled)) < 1e-6) break;
    d++;
  }
  return d;
}

/** Fraction digits a cell shows: the digits after its last locale decimal separator. */
export function shownDecimals(text: string, decimal: string): number {
  const at = text.lastIndexOf(decimal);
  if (at < 0) return 0;
  let d = 0;
  while (at + 1 + d < text.length) {
    const c = text.charCodeAt(at + 1 + d);
    if (c < 48 || c > 57) break;
    d++;
  }
  return d;
}

/** Round half away from zero, as number formatting does. */
const roundHalfAway = (x: number): number => Math.sign(x) * Math.round(Math.abs(x));

const isEmptyValue = (v: number | string | null): boolean =>
  v === null || (typeof v === 'number' ? !Number.isFinite(v) : v.trim() === '');

/**
 * Compile one condition into a row predicate, or null when it is invalid (then
 * it is ignored). Numbers compare at the precision the cell SHOWS, or the typed
 * one when that is finer, both rounded the way the cell text is (half away
 * from zero), so a filter agrees with what the user sees - per column, and with
 * the float32 storage (10.4 is 10.3999996): with "10.0" shown, "= 10" keeps
 * 10.04 but not 10.4, "> 10" drops 10.04, and 3.25 shown as "3.3" is "= 3.3",
 * not "= 3.2". Text comparisons ignore case; `eq` on text also ignores
 * surrounding spaces.
 */
export function compileCondition(cond: FilterCondition, col: DataColumnDef, ctx: DataModelCtx): RowPred | null {
  if (conditionProblem(cond, col, ctx.locale) !== null) return null;
  const { op } = cond;
  if (op === 'empty') return (row) => isEmptyValue(col.value(row, ctx));
  if (op === 'notEmpty') return (row) => !isEmptyValue(col.value(row, ctx));

  if (col.valueType === 'number' && op !== 'contains' && op !== 'notContains') {
    const target = parseLocaleNumber(cond.value, ctx.locale)!;
    const targetDecimals = minimalDecimals(target);
    const { decimal } = getLocaleSeparators(ctx.locale);
    // Even at zero decimals, values more than a unit apart cannot round
    // together. Compare in storage precision first: f32() round-trips to
    // exactly this slot, so only readings near the boundary need formatting.
    const raw = col.shotValues?.(ctx);
    const lower = Math.fround(target - 1);
    const upper = Math.fround(target + 1);
    /** -1 / 0 / 1 against the target at the comparison precision; null = no value. */
    const cmp = (row: DataEntityRow): number | null => {
      if (raw && row.kind === 'shot') {
        const slot = raw[row.g]!;
        if (!Number.isFinite(slot)) return null;
        if (slot < lower) return -1;
        if (slot > upper) return 1;
      }
      const v = col.value(row, ctx);
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      if (v === target) return 0;
      if (Math.abs(v - target) > 1) return v > target ? 1 : -1;
      const scale = 10 ** Math.max(shownDecimals(col.text(row, ctx), decimal), targetDecimals);
      const a = roundHalfAway(v * scale);
      const b = roundHalfAway(target * scale);
      return a === b ? 0 : a > b ? 1 : -1;
    };
    switch (op) {
      case 'eq': return (row) => cmp(row) === 0;
      case 'neq': return (row) => cmp(row) !== 0;
      case 'lt': return (row) => { const c = cmp(row); return c !== null && c < 0; };
      case 'lte': return (row) => { const c = cmp(row); return c !== null && c <= 0; };
      case 'gt': return (row) => { const c = cmp(row); return c !== null && c > 0; };
      case 'gte': return (row) => { const c = cmp(row); return c !== null && c >= 0; };
      default: break;
    }
  }

  if (col.valueType === 'date' && op !== 'contains' && op !== 'notContains') {
    const target = cond.value.trim();
    const day = (row: DataEntityRow): string | null => {
      const v = col.value(row, ctx);
      return typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 10) : null;
    };
    switch (op) {
      case 'eq': return (row) => day(row) === target;
      case 'neq': return (row) => day(row) !== target;
      case 'lt': return (row) => { const d = day(row); return d !== null && d < target; };
      case 'lte': return (row) => { const d = day(row); return d !== null && d <= target; };
      case 'gt': return (row) => { const d = day(row); return d !== null && d > target; };
      case 'gte': return (row) => { const d = day(row); return d !== null && d >= target; };
    }
  }

  const needle = cond.value.trim().toLowerCase();
  const text = (row: DataEntityRow) => col.text(row, ctx).toLowerCase();
  switch (op) {
    case 'contains': return (row) => text(row).includes(needle);
    case 'notContains': return (row) => !text(row).includes(needle);
    case 'eq': return (row) => text(row).trim() === needle;
    case 'neq': return (row) => text(row).trim() !== needle;
    default: {
      // lt / gt on a text column (not offered by the builder, but a valid state).
      const sign = op === 'lt' || op === 'lte' ? -1 : 1;
      const inclusive = op === 'lte' || op === 'gte';
      return (row) => {
        const t = text(row).trim();
        if (t === '') return false;
        const c = t.localeCompare(needle, ctx.locale, { numeric: true, sensitivity: 'base' });
        return c === 0 ? inclusive : Math.sign(c) === sign;
      };
    }
  }
}

/** `${lineId}:${shotId}` -> Set per line of shot ids with an UNRESOLVED warning. */
function unresolvedShotIds(ctx: DataModelCtx): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const list of ctx.warningsByShot.values()) {
    for (const w of list) {
      if (w.isResolved) continue;
      let set = out.get(w.lineId);
      if (!set) out.set(w.lineId, (set = new Set()));
      set.add(w.shotId);
    }
  }
  return out;
}

/** `${lineId}:${shotIndex}` keys -> Set of shot indexes per line. */
function frozenShotIndexes(ctx: DataModelCtx): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const key of ctx.frozenShots) {
    const colon = key.indexOf(':');
    const sid = Number(key.slice(0, colon));
    const idx = Number(key.slice(colon + 1));
    if (!Number.isFinite(sid) || !Number.isFinite(idx)) continue;
    let set = out.get(sid);
    if (!set) out.set(sid, (set = new Set()));
    set.add(idx);
  }
  return out;
}

interface PredicateGroups {
  station: Pred<StationRow>[];
  shot: Pred<ShotRow>[];
  both: Pred<DataEntityRow>[];
}

function quickPredicates(quick: QuickFilters, ctx: DataModelCtx, groups: PredicateGroups): void {
  const { data } = ctx;
  if (quick.issues) {
    const bad = unresolvedShotIds(ctx);
    groups.shot.push({ test: (row) => bad.get(row.lineId)?.has(row.shotId) === true });
  }
  if (quick.frozen) {
    const frozen = frozenShotIndexes(ctx);
    groups.shot.push({ test: (row) => frozen.get(row.lineId)?.has(row.shotIndex) === true });
  }
  if (quick.virtualShots) {
    groups.shot.push({ test: (row) => shotKindFromFlags(data.shotFlags[row.g] ?? 0) !== 'Normal', colKey: 'kind' });
  }
  if (quick.links) {
    groups.station.push({
      test: (row) =>
        (data.stationMergedWith.get(row.g)?.length ?? 0) > 0 ||
        (data.stationClosuresWith.get(row.g)?.length ?? 0) > 0,
    });
  }
  if (quick.comments) {
    groups.both.push({
      test: (row) =>
        row.kind === 'shot'
          ? (data.shotComments.get(row.g)?.trim() ?? '') !== ''
          : (data.stationComments.get(row.g)?.trim() ?? '') !== '',
      colKey: 'comment',
    });
  }
}

function conditionPredicates(
  conditions: readonly FilterCondition[],
  columns: readonly DataColumnDef[],
  ctx: DataModelCtx,
  groups: PredicateGroups,
): void {
  const byKey = new Map(columns.map((c) => [c.key, c]));
  for (const cond of conditions) {
    const col = byKey.get(cond.colKey);
    if (!col) continue;
    const test = compileCondition(cond, col, ctx);
    if (!test) continue;
    const pred = { test, colKey: col.key };
    if (col.appliesTo === 'station') groups.station.push(pred);
    else if (col.appliesTo === 'shot') groups.shot.push(pred);
    else groups.both.push(pred);
  }
}

/** True when the filters narrow anything at all (row type, lines, quick, conditions). */
export function filtersActive(filters: FilterState): boolean {
  return (
    filters.rowTypes !== 'all' ||
    filters.scope !== null ||
    Object.values(filters.quick).some(Boolean) ||
    filters.conditions.length > 0
  );
}

/** Same filters by content (a setter called with what is already set keeps reveals). */
export function sameFilters(a: FilterState, b: FilterState): boolean {
  if (a === b) return true;
  if (a.rowTypes !== b.rowTypes) return false;
  if (a.scope !== b.scope) {
    if (!a.scope || !b.scope) return false;
    for (const key of ['groupIds', 'lineIds'] as const) {
      const left = a.scope[key], right = b.scope[key];
      if (left.length !== right.length || left.some((id, i) => id !== right[i])) return false;
    }
  }
  const qa = a.quick;
  const qb = b.quick;
  if ((Object.keys(qa) as (keyof typeof qa)[]).some((k) => qa[k] !== qb[k])) return false;
  return (
    a.conditions.length === b.conditions.length &&
    a.conditions.every((c, i) => {
      const d = b.conditions[i]!;
      return c.id === d.id && c.colKey === d.colKey && c.op === d.op && c.value === d.value;
    })
  );
}

const all = <R>(preds: readonly Pred<R>[], row: R): boolean => {
  for (const p of preds) if (!p.test(row)) return false;
  return true;
};

/** In the mask of {@link applyFilters}: the row passes, but only its line has
 *  left the scope since that was set (still shown, marked). */
export const PASS_LEFT_SCOPE = 2;

/** Verdict bit: the row holds every predicate on a column only its kind has. */
export const OWN_HOLDS = 1;
/** Verdict bit: the row holds every predicate on a column both kinds have. */
export const SHARED_HOLDS = 2;

/**
 * The filters compiled against one state of the data. `verdicts` says which
 * predicates each row holds itself; `rowsPassing` turns that into the rows
 * that show. Apart, because the list keeps showing a row whose verdict an edit
 * took away (model/applied.ts): it passes the earlier verdict to `rowsPassing`
 * and the neighbours that showed because of that row stay with it.
 */
export interface FilterRun {
  /** Aligned with the rows: OWN_HOLDS | SHARED_HOLDS. */
  verdicts: Uint8Array;
  /** Which rows show for these verdicts: a mask aligned with the rows. Line
   *  headers are always 0 here - the view decides which headers to keep. */
  rowsPassing: (verdicts: Uint8Array) => Uint8Array;
  /** The columns whose predicates this row does not hold. */
  failingColumns: (row: DataEntityRow) => DataColumnKey[];
}

export function runFilters(
  rows: readonly StoredRow[],
  columns: readonly DataColumnDef[],
  ctx: DataModelCtx,
  filters: FilterState,
): FilterRun {
  const groups: PredicateGroups = { station: [], shot: [], both: [] };
  quickPredicates(filters.quick, ctx, groups);
  conditionPredicates(filters.conditions, columns, ctx, groups);

  const scope = filters.scope === null ? null : resolveScope(filters.scope, ctx.project);
  const offScope = (lineId: number) => scope !== null && !scope.shown.has(lineId) && !scope.left.has(lineId);

  const verdicts = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === 'line' || offScope(row.lineId)) continue;
    const own = row.kind === 'shot' ? all(groups.shot, row) : all(groups.station, row);
    verdicts[i] = (own ? OWN_HOLDS : 0) | (all(groups.both, row) ? SHARED_HOLDS : 0);
  }

  const failingColumns = (row: DataEntityRow): DataColumnKey[] => {
    const own = row.kind === 'shot' ? groups.shot.filter((p) => !p.test(row)) : groups.station.filter((p) => !p.test(row));
    const keys = [...own, ...groups.both.filter((p) => !p.test(row))].map((p) => p.colKey);
    return [...new Set(keys)].filter((k): k is DataColumnKey => k !== undefined);
  };

  return {
    verdicts,
    rowsPassing: (held) => rowsPassing(rows, ctx, filters, scope, held, groups.shot.length > 0, groups.station.length > 0),
    failingColumns,
  };
}

/** Project the rows' own verdicts onto their neighbours (see the header). */
function rowsPassing(
  rows: readonly StoredRow[],
  ctx: DataModelCtx,
  filters: FilterState,
  scope: ReturnType<typeof resolveScope> | null,
  verdicts: Uint8Array,
  shotOnly: boolean,
  stationOnly: boolean,
): Uint8Array {
  const pass = new Uint8Array(rows.length);
  const offScope = (lineId: number) => scope !== null && !scope.shown.has(lineId) && !scope.left.has(lineId);
  const keepKind = (kind: StoredRow['kind']) =>
    filters.rowTypes === 'all' || (filters.rowTypes === 'stations' ? kind === 'station' : kind === 'shot');

  // Per line: the shot-only verdict per shot index and the station-only
  // verdict per station index, for the neighbour projection.
  const shotOwn = new Map<number, Uint8Array>();
  const stationOwn = new Map<number, Uint8Array>();
  if (shotOnly || stationOnly) {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if ((verdicts[i]! & OWN_HOLDS) === 0) continue;
      if (row.kind === 'shot' && shotOnly) {
        let shots = shotOwn.get(row.lineId);
        if (!shots) shotOwn.set(row.lineId, (shots = new Uint8Array(ctx.linesById.get(row.lineId)!.shotCount)));
        shots[row.shotIndex] = 1;
      } else if (row.kind === 'station' && stationOnly) {
        let stations = stationOwn.get(row.lineId);
        if (!stations) stationOwn.set(row.lineId, (stations = new Uint8Array(ctx.linesById.get(row.lineId)!.shotCount + 1)));
        stations[row.stationIndex] = 1;
      }
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.kind === 'line') continue;
    if (offScope(row.lineId)) continue;
    if (!keepKind(row.kind)) continue;
    if (verdicts[i] !== (OWN_HOLDS | SHARED_HOLDS)) continue;
    if (row.kind === 'shot') {
      if (stationOnly) {
        const st = stationOwn.get(row.lineId);
        if (!st || (st[row.shotIndex] !== 1 && st[row.shotIndex + 1] !== 1)) continue;
      }
    } else if (shotOnly) {
      const sh = shotOwn.get(row.lineId);
      const i0 = row.stationIndex;
      if (!sh || (sh[i0 - 1] !== 1 && sh[i0] !== 1)) continue;
    }
    pass[i] = scope?.left.has(row.lineId) ? PASS_LEFT_SCOPE : 1;
  }
  return pass;
}

/** The rows that pass the filters now: a mask aligned with `rows`. */
export function applyFilters(
  rows: readonly StoredRow[],
  columns: readonly DataColumnDef[],
  ctx: DataModelCtx,
  filters: FilterState,
): Uint8Array {
  const run = runFilters(rows, columns, ctx, filters);
  return run.rowsPassing(run.verdicts);
}

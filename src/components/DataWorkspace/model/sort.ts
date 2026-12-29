/**
 * Column sort for the Data workspace. Entity rows only (the view drops the
 * line headers while sorted, and the link rail with them).
 *
 * - Numbers compare numerically, text with the locale's collation and numeric
 *   ordering ("A2" before "A10"), case- and accent-insensitive.
 * - Empty / not-applicable values (null, NaN, '') always sort LAST, in either
 *   direction, so flipping the direction never buries the data under blanks.
 * - Ties keep survey order (`row.order`) in either direction: stable.
 * - A column mixing numbers and text puts the numbers first.
 */
import type { DataColumnDef, DataEntityRow, DataModelCtx, SortState } from '../types';

function makeCollator(locale: string): Intl.Collator {
  try {
    return new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  } catch {
    return new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  }
}

/** Decimal recovery maps each stored float back to a number that rounds
 *  to that same float. Their ordering is identical. Pins, however, are
 *  already decimal values and must compare in that domain. */
function sortMeasurements(rows: readonly DataEntityRow[], values: Float32Array, sign: number): DataEntityRow[] {
  const measured: DataEntityRow[] = [];
  const empty: DataEntityRow[] = [];
  for (const row of rows) {
    if (row.kind === 'shot' && Number.isFinite(values[row.g])) measured.push(row);
    else empty.push(row);
  }
  measured.sort((a, b) => sign * (values[a.g]! - values[b.g]!) || a.order - b.order);
  empty.sort((a, b) => a.order - b.order);
  return measured.concat(empty);
}

/** 0 = number, 1 = text, 2 = empty. */
type Rank = 0 | 1 | 2;

export function sortRows(
  rows: readonly DataEntityRow[],
  col: DataColumnDef,
  dir: SortState['dir'],
  ctx: DataModelCtx,
  /** Values to sort some rows by instead of the ones they hold now. */
  pins?: ReadonlyMap<string, { value: number | string | null }>,
): DataEntityRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  const raw = !pins?.size && col.shotValues?.(ctx);
  if (raw) return sortMeasurements(rows, raw, sign);

  const n = rows.length;
  const ranks = new Uint8Array(n);
  const nums = new Float64Array(n);
  const strs: string[] = new Array<string>(n);
  for (let i = 0; i < n; i++) {
    const pin = pins?.get(rows[i]!.key);
    const v = pin ? pin.value : col.value(rows[i]!, ctx);
    if (typeof v === 'number') {
      if (Number.isFinite(v)) {
        ranks[i] = 0;
        nums[i] = v;
      } else ranks[i] = 2;
    } else if (typeof v === 'string' && v.trim() !== '') {
      ranks[i] = 1;
      strs[i] = v;
    } else ranks[i] = 2;
  }
  const collator = makeCollator(ctx.locale);
  const idx: number[] = [];
  for (let i = 0; i < n; i++) idx.push(i);
  idx.sort((a, b) => {
    const ra = ranks[a] as Rank;
    const rb = ranks[b] as Rank;
    if (ra !== rb) return ra - rb;
    let c = 0;
    if (ra === 0) c = nums[a]! - nums[b]!;
    else if (ra === 1) c = collator.compare(strs[a]!, strs[b]!);
    if (c !== 0) return sign * c;
    return rows[a]!.order - rows[b]!.order;
  });
  return idx.map((i) => rows[i]!);
}

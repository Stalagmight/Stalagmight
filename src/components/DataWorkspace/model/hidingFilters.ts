/**
 * What in the current view would hide a line's rows, one by one: the Lines
 * filter, the row type, each quick filter, each condition, the find's "Show
 * only rows with matches". The line New Line just added shows regardless
 * (`addedLineId`), and its chip names what it is shown in spite of (#920).
 */
import type { DataColumnDef, DataModelCtx, StoredRow, DataView, FilterCondition, FilterState, QuickFilters } from '../types';
import { EMPTY_FILTERS } from '../store';
import { applyFilters } from './filter';

export type HidingFilter = { hidesAll: boolean } & (
  | { kind: 'lines' }
  | { kind: 'rowType'; rowTypes: FilterState['rowTypes'] }
  | { kind: 'quick'; key: keyof QuickFilters }
  | { kind: 'condition'; condition: FilterCondition }
  | { kind: 'search' }
);

type Hider = HidingFilter extends infer H ? (H extends HidingFilter ? Omit<H, 'hidesAll'> : never) : never;

export function filtersHidingLine(
  lineId: number,
  rows: readonly StoredRow[],
  columns: readonly DataColumnDef[],
  ctx: DataModelCtx,
  filters: FilterState,
  view: Pick<DataView, 'searchNarrowing' | 'matchIndex'>,
): HidingFilter[] {
  const own = rows.filter((r) => r.lineId === lineId && r.kind !== 'line');
  if (own.length === 0) return [];
  const out: HidingFilter[] = [];
  const add = (hider: Hider, kept: number) => {
    if (kept < own.length) out.push({ ...hider, hidesAll: kept === 0 } as HidingFilter);
  };
  const keptBy = (only: Partial<FilterState>) =>
    applyFilters(own, columns, ctx, { ...EMPTY_FILTERS, ...only }).reduce((n, pass) => n + pass, 0);

  if (filters.lineIds !== null) add({ kind: 'lines' }, keptBy({ lineIds: filters.lineIds }));
  if (filters.rowTypes !== 'all') {
    add({ kind: 'rowType', rowTypes: filters.rowTypes }, keptBy({ rowTypes: filters.rowTypes }));
  }
  for (const key of Object.keys(filters.quick) as (keyof QuickFilters)[]) {
    if (filters.quick[key]) add({ kind: 'quick', key }, keptBy({ quick: { ...EMPTY_FILTERS.quick, [key]: true } }));
  }
  for (const condition of filters.conditions) add({ kind: 'condition', condition }, keptBy({ conditions: [condition] }));
  if (view.searchNarrowing) add({ kind: 'search' }, own.filter((r) => view.matchIndex.has(r.key)).length);
  return out;
}

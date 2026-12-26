/**
 * What keeps the rows shown beyond the filters right, for every writer, with the
 * toolbar mounted or not:
 *
 * - Lines that leave the line scope stay (`heldLineIds`, model/lineScope.ts):
 *   every project change brings that list up to date.
 * - Navigation reveals (`revealRowKeys`) last "until the filters change or
 *   the user dismisses them" (store.ts). The store's filter setters don't know
 *   about reveals (the toolbar, the chips, "Open in Data" all write). A single
 *   `set` that changes the filters AND the reveals keeps the new reveals.
 */
import { useProjectStore } from '../../../store/projectStore';
import { holdMembers } from '../model/lineScope';
import { useDataWorkspaceStore } from '../store';
import type { FilterState, LineScope } from '../types';

let installed = false;

const sameIds = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((id, i) => id === b[i]);

/** Same groups and lines. Hiding the lines that left the scope changes neither. */
function sameScope(a: LineScope | null, b: LineScope | null): boolean {
  return a === b || (a !== null && b !== null && sameIds(a.groupIds, b.groupIds) && sameIds(a.lineIds, b.lineIds));
}

/** Same filters by content (a setter called with what is already set keeps reveals). */
export function sameFilters(a: FilterState, b: FilterState): boolean {
  if (a === b) return true;
  if (a.rowTypes !== b.rowTypes) return false;
  if (!sameScope(a.scope, b.scope)) return false;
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

export function installRevealPolicy(): void {
  if (installed) return;
  installed = true;
  useProjectStore.subscribe((state, prev) => {
    if (state.project === prev.project || !state.project) return;
    const { filters, setFilters } = useDataWorkspaceStore.getState();
    const scope = filters.scope && holdMembers(filters.scope, state.project);
    if (scope !== filters.scope) setFilters({ scope });
  });
  useDataWorkspaceStore.subscribe((state, prev) => {
    if (
      state.revealRowKeys.length > 0 &&
      state.revealRowKeys === prev.revealRowKeys &&
      !sameFilters(state.filters, prev.filters)
    ) {
      useDataWorkspaceStore.setState({ revealRowKeys: [] });
    }
  });
}

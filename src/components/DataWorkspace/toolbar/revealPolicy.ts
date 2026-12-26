/**
 * Navigation reveals (`revealRowKeys`, `addedLineId`) last "until the filters
 * change or the user dismisses them" (store.ts). The store's filter setters
 * don't know about reveals, so this one subscription enforces it for every
 * writer (the toolbar, the chips, "Open in Data"), mounted or not. A single
 * `set` that changes the filters AND the reveals keeps the new reveals.
 *
 * The line just added (`addedLineId`) also gives way to a find that starts to
 * narrow the rows, or narrows them differently: it is one more filter, asked
 * for after the line was added, and a whole line of rows without a match would
 * defeat it.
 */
import { useDataWorkspaceStore } from '../store';
import type { FilterState, SearchState } from '../types';

let installed = false;

/** Same filters by content (a setter called with what is already set keeps reveals). */
export function sameFilters(a: FilterState, b: FilterState): boolean {
  if (a === b) return true;
  if (a.rowTypes !== b.rowTypes) return false;
  const sa = a.lineIds;
  const sb = b.lineIds;
  if (sa !== sb && (sa === null || sb === null || sa.length !== sb.length || sa.some((id, i) => id !== sb[i]))) {
    return false;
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

/** What the find narrows the rows to, or null while it narrows nothing. */
function narrowingOf(s: SearchState): string | null {
  if (!s.open || !s.onlyMatchingRows || s.query === '') return null;
  return JSON.stringify([s.query, s.matchCase, s.wholeWord, s.regex, s.rowScope, s.columnScope, s.columns]);
}

export function installRevealPolicy(): void {
  if (installed) return;
  installed = true;
  useDataWorkspaceStore.subscribe((state, prev) => {
    if (
      (state.revealRowKeys.length > 0 || state.addedLineId !== null) &&
      state.revealRowKeys === prev.revealRowKeys &&
      state.addedLineId === prev.addedLineId &&
      !sameFilters(state.filters, prev.filters)
    ) {
      state.clearRevealed();
      return;
    }
    if (state.addedLineId === null || state.addedLineId !== prev.addedLineId || state.search === prev.search) return;
    const narrowing = narrowingOf(state.search);
    if (narrowing !== null && narrowing !== narrowingOf(prev.search)) useDataWorkspaceStore.setState({ addedLineId: null });
  });
}

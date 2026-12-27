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
import { useProjectStore } from '../../../store/projectStore';
import { holdMembers } from '../model/lineScope';
import { useDataWorkspaceStore } from '../store';
import type { SearchState } from '../types';
import { sameFilters } from '../model/filter';

let installed = false;

/** What the find narrows the rows to, or null while it narrows nothing. */
function narrowingOf(s: SearchState): string | null {
  if (!s.open || !s.onlyMatchingRows || s.query === '') return null;
  return JSON.stringify([s.query, s.matchCase, s.wholeWord, s.regex, s.rowScope, s.columnScope, s.columns]);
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

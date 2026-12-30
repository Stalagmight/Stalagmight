/**
 * The find box's text while it is typed. It reaches the store, and so the view,
 * `QUERY_DEBOUNCE_MS` after the last key; `flush` hands it over at once, for
 * whatever acts on the matches next (replace) or leaves the box.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDataWorkspaceStore } from '../store';

export const QUERY_DEBOUNCE_MS = 150;

export interface QueryDraft {
  text: string;
  /** The user typed. */
  type: (text: string) => void;
  /** Search for this now. */
  commit: (text: string) => void;
  /** Search for what is typed now, if that is still to come. False when it was not. */
  flush: () => boolean;
}

export function useQueryDraft(): QueryDraft {
  const query = useDataWorkspaceStore((s) => s.search.query);
  const open = useDataWorkspaceStore((s) => s.search.open);
  const [text, setText] = useState(query);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; text: string } | null>(null);

  const cancel = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  // The query can change from outside (Clear all, project reset): follow it
  // unless the user is mid-typing.
  useEffect(() => {
    if (pending.current === null) setText(query);
  }, [query]);
  // Closed from outside (replace's Escape, another project): what was still to
  // come must not open find again.
  useEffect(() => {
    if (open || !pending.current) return;
    cancel();
    setText(useDataWorkspaceStore.getState().search.query);
  }, [open, cancel]);

  const commit = useCallback(
    (next: string) => {
      cancel();
      setText(next);
      const { search, setSearch } = useDataWorkspaceStore.getState();
      // Re-committing the same query would rebuild the whole view for nothing.
      if (search.query !== next || !search.open) setSearch({ query: next, open: true });
    },
    [cancel],
  );
  const type = useCallback(
    (next: string) => {
      cancel();
      setText(next);
      const { search, setSearch } = useDataWorkspaceStore.getState();
      if (!search.open) setSearch({ open: true });
      pending.current = { text: next, timer: setTimeout(() => commit(next), QUERY_DEBOUNCE_MS) };
    },
    [cancel, commit],
  );
  const flush = useCallback(() => {
    if (!pending.current) return false;
    commit(pending.current.text);
    return true;
  }, [commit]);

  return useMemo(() => ({ text, type, commit, flush }), [text, type, commit, flush]);
}

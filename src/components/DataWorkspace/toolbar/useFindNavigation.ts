/**
 * Current-match bookkeeping for the find bar: next / previous, scrolling the
 * grid to a match (`requestFocus`) and pulsing it, and keeping the current match on the same
 * text when the matches are recomputed (typing, edits, filters, replace).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useDataWorkspaceStore } from '../store';
import { orderColumns } from '../model/search';
import { linksColumnPosition } from '../model/view';
import { shotBlockSpan } from '../model/columnGroups';
import type { DataModel } from '../DataModelContext';
import {
  ROW_ISSUES_KEY,
  ROW_LINKS_KEY,
  ROW_NAME_KEY,
  isPseudoSearchKey,
  type DataColumnKey,
  type SearchColKey,
  type DataView,
  type SearchMatch,
  type SearchState,
} from '../types';
import {
  firstFromRow,
  reconcileCurrent,
  rowPositions,
  sameSpot,
  spotOf,
  type MatchOrder,
  type MatchSpot,
} from './matchNav';

/** The column a find match scrolls to: its own; for the links, the first
 *  shown shot-only column (none: the chips are in the gutter); none for the
 *  row name. */
export function focusColumn(colKey: SearchColKey, linksCol: DataColumnKey | undefined): { colKey?: DataColumnKey } {
  if (colKey === ROW_LINKS_KEY) return linksCol ? { colKey: linksCol } : {};
  return isPseudoSearchKey(colKey) ? {} : { colKey };
}

/** What makes two searches "the same pattern" (scope changes keep the current match). */
export function patternKey(s: Pick<SearchState, 'query' | 'matchCase' | 'wholeWord' | 'regex' | 'open'>): string {
  return `${s.open ? 1 : 0}${s.matchCase ? 1 : 0}${s.wholeWord ? 1 : 0}${s.regex ? 1 : 0}:${s.query}`;
}

export interface FindNavigation {
  next: () => void;
  prev: () => void;
  /** Scroll the grid to a match, and pulse it, without changing the current index. */
  reveal: (m: SearchMatch) => void;
  /** After a replace: on the next matches update (same pattern), select the
   *  match at or after this spot. null cancels it. */
  setAnchor: (spot: MatchSpot | null) => void;
}

export function useFindNavigation(
  view: DataView,
  model: DataModel,
  /** Inputs that keep focus while the grid scrolls to a match (find, replace). */
  keepFocus: readonly RefObject<HTMLElement | null>[],
): FindNavigation {
  const columnOrder = useDataWorkspaceStore((s) => s.columnOrder);
  const viewRef = useRef(view);
  viewRef.current = view;
  const keepRef = useRef(keepFocus);
  keepRef.current = keepFocus;

  const ordered = useMemo(() => orderColumns(model.columns, columnOrder), [model.columns, columnOrder]);
  const colPos = useMemo(() => {
    // The row name sits in the gutter, before every column, the issue icon at
    // its end; a station's links
    // where the shot-only block starts (buildDataView lists them there).
    const map = new Map<SearchColKey, number>([
      [ROW_NAME_KEY, -1],
      [ROW_ISSUES_KEY, -0.5],
      [ROW_LINKS_KEY, linksColumnPosition(ordered) - 0.5],
    ]);
    ordered.forEach((c, i) => map.set(c.key, i));
    return map;
  }, [ordered]);
  // A links match scrolls to the chips: the first shown shot-only column.
  const hiddenColumns = useDataWorkspaceStore((s) => s.hiddenColumns);
  const linksColRef = useRef<DataColumnKey | undefined>(undefined);
  linksColRef.current = shotBlockSpan(
    ordered.map((c) => c.key),
    new Set(hiddenColumns),
  )?.from;

  const order = useMemo<MatchOrder>(
    () => ({
      rowPos: (key) => rowPositions(viewRef.current.rows).get(key),
      colPos: (key) => colPos.get(key) ?? Number.MAX_SAFE_INTEGER,
      surveyOrder: (key) => model.rowByKey.get(key)?.order,
    }),
    [colPos, model.rowByKey],
  );

  const reveal = useCallback((m: SearchMatch) => {
    const focused = keepRef.current.map((r) => r.current).find((el) => el !== null && el === document.activeElement);
    // While the find / replace box has the keyboard, the grid scrolls and
    // activates the cell without taking DOM focus (typing must not turn into
    // a cell edit).
    useDataWorkspaceStore.getState().requestFocus({
      rowKey: m.rowKey,
      // A row name / issue match keeps the active column (both are in the
      // gutter); a links match goes to the chips (kept when in the gutter).
      ...focusColumn(m.colKey, linksColRef.current),
      align: 'center',
      ...(focused ? { takeFocus: false } : {}),
    });
    useDataWorkspaceStore.getState().pulseFind();
    if (!focused) return;
    // Safety net for a grid that takes focus anyway: hand it back - unless the
    // user has meanwhile moved within the toolbar (Ctrl+H to the replace box).
    const toolbar = focused.closest('[data-data-toolbar]');
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const now = document.activeElement;
        if (now === focused || !focused.isConnected) return;
        // Focus left on purpose: find closed (Escape blurs to the body, then
        // the grid), or the user moved within the toolbar.
        if (!useDataWorkspaceStore.getState().search.open) return;
        if (now === null || now === document.body) return;
        if (toolbar && toolbar.contains(now)) return;
        focused.focus({ preventScroll: true });
      }),
    );
  }, []);

  // Coming back to Data with the find open is not a new search: it goes on from
  // the match it was on, and the cell the user left stays the active one.
  const [leftAt] = useState(() => useDataWorkspaceStore.getState().findLeftAt);
  const lastRef = useRef<{ matches: readonly SearchMatch[] | null; pattern: string }>({
    matches: null,
    pattern: leftAt?.pattern ?? '',
  });
  useEffect(
    () => () => {
      const st = useDataWorkspaceStore.getState();
      const at = lastRef.current.matches?.[st.currentMatch];
      useDataWorkspaceStore.setState({ findLeftAt: { pattern: patternKey(st.search), spot: at ? spotOf(at) : null } });
    },
    [],
  );
  const anchorRef = useRef<{ spot: MatchSpot; pattern: string } | null>(null);

  useEffect(() => {
    const st = useDataWorkspaceStore.getState();
    const last = lastRef.current;
    if (last.matches === view.matches) return;
    const pattern = patternKey(st.search);
    const prevMatch = last.matches?.[st.currentMatch];
    const previous = prevMatch ? spotOf(prevMatch) : last.matches === null ? (leftAt?.spot ?? null) : null;
    // A replace anchor applies to the first recompute after it was set, and
    // only for the same pattern (a new query starts from the active row).
    const anchor = anchorRef.current && anchorRef.current.pattern === pattern ? anchorRef.current.spot : null;
    anchorRef.current = null;
    const patternChanged = pattern !== last.pattern;
    const idx = reconcileCurrent({
      matches: view.matches,
      previous,
      anchor,
      patternChanged,
      activeRowKey: st.activeRowKey,
      order,
    });
    lastRef.current = { matches: view.matches, pattern };
    if (idx !== st.currentMatch) st.setCurrentMatch(idx);
    const target = view.matches[idx];
    if (target && (patternChanged || anchor)) reveal(target);
    else if (!target || !previous || !sameSpot(spotOf(target), previous)) st.endFindPulse();
  }, [view.matches, order, reveal, leftAt]);

  const go = useCallback(
    (delta: 1 | -1) => {
      const matches = viewRef.current.matches;
      const n = matches.length;
      if (n === 0) return;
      const st = useDataWorkspaceStore.getState();
      let idx: number;
      if (st.currentMatch < 0 || st.currentMatch >= n) {
        const from = firstFromRow(matches, st.activeRowKey, order);
        idx = delta > 0 ? from : (from - 1 + n) % n;
      } else {
        idx = (st.currentMatch + delta + n) % n;
      }
      st.setCurrentMatch(idx);
      reveal(matches[idx]!);
    },
    [order, reveal],
  );

  const next = useCallback(() => go(1), [go]);
  const prev = useCallback(() => go(-1), [go]);
  const setAnchor = useCallback((spot: MatchSpot | null) => {
    anchorRef.current = spot ? { spot, pattern: patternKey(useDataWorkspaceStore.getState().search) } : null;
  }, []);

  return useMemo(() => ({ next, prev, reveal, setAnchor }), [next, prev, reveal, setAnchor]);
}

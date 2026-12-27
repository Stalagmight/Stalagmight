/**
 * Keep the row the user is working on where it is on the screen when rows come
 * or go above it, or the bar of an unsaved shot takes room over the table: the
 * shot opens, becomes a stored one with its station, or is given up. A change of the view
 * itself (filter, sort, find) is not held: the grid then scrolls to the row.
 */
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { ROW_HEIGHT } from '../common/SpreadsheetGrid/types';
import { useDataWorkspaceStore } from './store';
import type { DataRow } from './types';

export function useSteadyRows(body: RefObject<HTMLElement | null>, rows: readonly DataRow[] | null, viewInput: unknown): void {
  const bar = useDataWorkspaceStore((s) => s.drafts.some((d) => !d.saving));
  const last = useRef<{ rows: readonly DataRow[]; viewInput: unknown; bar: boolean; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || !rows) {
      last.current = null;
      return;
    }
    const was = last.current;
    last.current = { rows, viewInput, bar, top: el.offsetTop };
    const grid = el.querySelector<HTMLElement>('[role="grid"]');
    if (!was || !grid || was.viewInput !== viewInput) return;
    let shift = was.bar === bar ? 0 : el.offsetTop - was.top;
    if (was.rows !== rows) {
      const key = useDataWorkspaceStore.getState().activeRowKey;
      const before = was.rows.findIndex((r) => r.key === key);
      const after = before < 0 ? -1 : rows.findIndex((r) => r.key === key);
      if (after >= 0) shift += (after - before) * ROW_HEIGHT;
    }
    if (shift !== 0) grid.scrollTop += shift;
  });
}

/**
 * What of the Data grid is on screen, read from its scroller: which columns a
 * first cell may start in, whether the active cell was in view when Data was
 * left, and where to put the grid back on return (#926).
 *
 * The rule behind all of it: the table opens on a cell that shows, and never
 * scrolls sideways on its own to a distant column. Once the user has scrolled
 * away from the active cell, the grid brings it back when an edit opens on it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { HEADER_HEIGHT, ROW_HEIGHT } from '../common/SpreadsheetGrid/types';
import { revealOffset } from '../common/SpreadsheetGrid/gridGeometry';
import { DATA_GRID_PREFIX } from './dataTestIds';

/** Where the grid was when Data was left (`store.gridReturn`). */
export interface GridReturn {
  colKey: string;
  left: number;
  top: number;
  /** The rows `top` belongs to: other rows, and it means nothing. */
  rowsVersion: string;
  /** The active cell was in view, so it is again after a resize. A cell the
   *  user had scrolled away from stays away. */
  cellInView: boolean;
}

export function gridScroller(container: HTMLElement | null): HTMLElement | null {
  return container?.querySelector<HTMLElement>('[role="grid"]') ?? null;
}

/** How many rows show below the header (every row before the first layout). */
export function rowsPerPage(el: HTMLElement | null): number {
  return el?.clientHeight ? Math.max(1, Math.floor((el.clientHeight - HEADER_HEIGHT) / ROW_HEIGHT)) : Infinity;
}

/** The scroll position that puts a row in the middle of the grid. */
export function centredTop(el: HTMLElement, row: number): number {
  return Math.max(0, row * ROW_HEIGHT - (el.clientHeight - HEADER_HEIGHT - ROW_HEIGHT) / 2);
}

/** The displayed columns that are whole on screen with the grid scrolled to
 *  `left`; all of them before the first layout, the first one when none fits. */
export function columnsInView<C extends { key: string }>(
  shown: readonly C[],
  widthOf: (col: C) => number,
  room: number,
  left: number,
): C[] {
  let x = 0;
  const inView = shown.filter((col) => {
    const start = x;
    x += widthOf(col);
    return start >= left && x <= left + room;
  });
  return inView.length > 0 ? inView : shown.slice(0, 1);
}

export interface ActiveCell {
  key: string;
  idx: number;
  colKey: string;
}

/** The scroll position nearest to the current one that shows a cell whole,
 *  clear of the header and the row names. */
function positionShowing(el: HTMLElement, cell: ActiveCell, gutterWidth: number): { left: number; top: number } {
  const head = el.querySelector<HTMLElement>(`[data-testid="${DATA_GRID_PREFIX}-header-${cell.colKey}"]`);
  const start = head ? head.offsetLeft - gutterWidth : 0;
  const top = cell.idx * ROW_HEIGHT;
  return {
    left: head ? revealOffset(el.scrollLeft, el.clientWidth - gutterWidth, start, start + head.offsetWidth) : el.scrollLeft,
    top: revealOffset(el.scrollTop, el.clientHeight - HEADER_HEIGHT, top, top + ROW_HEIGHT),
  };
}

function isInView(el: HTMLElement, cell: ActiveCell, gutterWidth: number): boolean {
  const at = positionShowing(el, cell, gutterWidth);
  // Within a pixel: a scaled display scrolls in fractions.
  return Math.abs(at.left - el.scrollLeft) < 1 && Math.abs(at.top - el.scrollTop) < 1;
}

/**
 * Keep the active cell on screen while the table changes size around it: the
 * map pane opens, the window shrinks, or the notice row, the scroll bar or a
 * second status line takes its height from the grid's bottom. A cell the user
 * has scrolled away from stays away. Returns what says whether it is in view;
 * call it when the active cell changes, so the answer is about that one.
 */
export function useActiveCellInView(
  containerRef: RefObject<HTMLElement | null>,
  active: RefObject<ActiveCell | null>,
  gutterWidth: number,
  room: number,
): () => boolean {
  const gutter = useRef(gutterWidth);
  gutter.current = gutterWidth;
  const inView = useRef(true);
  const look = useCallback(() => {
    const el = gridScroller(containerRef.current);
    if (el && active.current) inView.current = isInView(el, active.current, gutter.current);
    return inView.current;
  }, [containerRef, active]);
  const keep = useCallback(() => {
    const el = gridScroller(containerRef.current);
    if (!el || !active.current || !inView.current) return;
    const at = positionShowing(el, active.current, gutter.current);
    // Not past the last column: its selection handle hangs over the edge, and
    // columns that have just narrowed would leave the table scrolled out to it.
    const content = el.firstElementChild;
    const end = content instanceof HTMLElement ? Math.max(0, content.offsetWidth - el.clientWidth) : at.left;
    at.left = Math.min(at.left, end);
    if (at.left !== el.scrollLeft) el.scrollLeft = at.left;
    if (at.top !== el.scrollTop) el.scrollTop = at.top;
  }, [containerRef, active]);

  useEffect(() => {
    const el = gridScroller(containerRef.current);
    if (!el) return undefined;
    el.addEventListener('scroll', look, { passive: true });
    // Before the scroll event a smaller grid may raise by itself.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keep);
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', look);
      ro?.disconnect();
    };
  }, [containerRef, look, keep]);
  // The columns and the row names take their new widths one render later.
  useLayoutEffect(keep, [keep, gutterWidth, room]);
  return look;
}

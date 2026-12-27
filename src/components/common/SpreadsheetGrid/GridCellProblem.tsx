/**
 * The words beside a cell that holds text it cannot take: the rule, how to
 * write what was probably meant, and the value that is stored (#917). Shown at
 * the open editor of a refused edit, and at the active cell of a held paste or
 * a form. Positioned like the editor, from row height and column offsets, over
 * the frozen gutter: under the cell, above it when there is no room below, and
 * beside it in a table too short for either (`placeProblem`).
 */
import type { RefObject } from 'react';
import { ROW_HEIGHT } from './types';
import { sentence } from './gridPastePlan';

export interface CellProblem {
  row: number;
  colIdx: number;
  reason: string;
  /** The lines under the reason. */
  notes: readonly string[];
  /** Keep the stored value instead (a held paste). */
  keep?: { label: string; shortcut?: string; onKeep: () => void };
}

const WIDTH = 270;
const GAP = 4;

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

/**
 * Where the words go, in the rows area's coordinates. `up` = `top` is their
 * bottom edge. They stay inside `view` but never leave their own cell: with the
 * cell scrolled out of sight sideways, they go with it.
 */
export function placeProblem(cell: Box, view: Box, height: number): { top: number; left: number; up: boolean } {
  const left = Math.max(cell.right - WIDTH, Math.min(cell.left, view.right - WIDTH - GAP));
  if (cell.bottom + GAP + height <= view.bottom) return { top: cell.bottom + GAP, left, up: false };
  if (cell.top - GAP - height >= view.top) return { top: cell.top - GAP, left, up: true };
  return {
    top: Math.max(view.top, Math.min(cell.top, view.bottom - height)),
    left: cell.right + GAP + WIDTH <= view.right ? cell.right + GAP : cell.left - GAP - WIDTH,
    up: false,
  };
}

export function GridCellProblem({
  problem,
  id,
  gutterWidth,
  offsets,
  scrollRef,
  headerHeight,
  testIdPrefix,
}: {
  problem: CellProblem;
  id: string;
  gutterWidth: number;
  offsets: readonly number[];
  scrollRef: RefObject<HTMLDivElement | null>;
  headerHeight: number;
  testIdPrefix: string;
}) {
  const el = scrollRef.current;
  const measured = el !== null && el.clientHeight > 0;
  const top = problem.row * ROW_HEIGHT;
  const at = placeProblem(
    {
      top,
      bottom: top + ROW_HEIGHT,
      left: gutterWidth + (offsets[problem.colIdx] ?? 0),
      right: gutterWidth + (offsets[problem.colIdx + 1] ?? 0),
    },
    {
      top: el?.scrollTop ?? 0,
      bottom: measured ? el.scrollTop + el.clientHeight - headerHeight : Infinity,
      left: el?.scrollLeft ?? 0,
      right: measured ? el.scrollLeft + el.clientWidth : Infinity,
    },
    // Two short lines and the padding, a third with a button.
    30 + (problem.notes.length > 0 ? 18 : 0) + (problem.keep ? 24 : 0),
  );
  return (
    <div
      id={id}
      role="alert"
      className="sg-problem"
      data-testid={`${testIdPrefix}-cell-problem`}
      style={{
        top: at.top,
        left: at.left,
        maxWidth: WIDTH,
        ...(at.up ? { transform: 'translateY(-100%)' } : {}),
      }}
      // A press here keeps the editor open, and is not a click on the cells.
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      <div className="sg-problem-reason">{sentence(problem.reason)}</div>
      {problem.notes.length > 0 && <div className="sg-problem-notes">{problem.notes.join(' ')}</div>}
      {problem.keep && (
        <button type="button" className="sg-problem-keep" onClick={problem.keep.onKeep} data-testid={`${testIdPrefix}-cell-problem-keep`}>
          {problem.keep.label}
          {problem.keep.shortcut && <kbd className="sg-kbd">{problem.keep.shortcut}</kbd>}
        </button>
      )}
    </div>
  );
}

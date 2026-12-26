import type { StagedCell } from './types';

/** `9.4 1.1`: what the cell holds, struck through, and what it would hold. The
 *  new text never gives way to the old one. */
export function GridStagedCell({ cell }: { cell: StagedCell }) {
  const { from, to, title } = cell;
  return (
    <span className="sg-staged" title={title ?? (from !== undefined ? `${from} → ${to}` : to) }>
      {from !== undefined && <del className="sg-staged-old">{from}</del>}
      <ins className="sg-staged-new">{to}</ins>
    </span>
  );
}

export const stagedCellClass = (cell: StagedCell | undefined): string => (cell ? ` sg-cell-staged sg-staged-${cell.tone}` : '');

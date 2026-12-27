/**
 * Everything the grid draws OVER its rows: the selection rectangle (with the
 * move edges and fill handle), the copy/cut marquees, the fill preview, the
 * cut-and-drop target, the rejected-edit flash and the column/row move drop
 * lines. The cell editor is in `GridCellEditor.tsx`.
 *
 * Split out of `SpreadsheetGrid` (#157-style): props in, JSX out, no state of
 * its own. All of it is positioned from row height + column offsets (the data
 * model), never from rendered cells, so it survives row virtualization.
 */
import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { ROW_HEIGHT } from './types';
import type { Rect } from './gridGeometry';

/** Absolute box of a cell rectangle inside the rows area (row 0 at y=0). */
export function rectOverlay(r: Rect, gutterWidth: number, offsets: number[]): CSSProperties {
  return {
    position: 'absolute',
    top: r.r0 * ROW_HEIGHT,
    left: gutterWidth + (offsets[r.c0] ?? 0),
    width: (offsets[r.c1 + 1] ?? 0) - (offsets[r.c0] ?? 0),
    height: (r.r1 - r.r0 + 1) * ROW_HEIGHT,
    pointerEvents: 'none',
  };
}

export interface GridRangeOverlaysProps {
  rect: Rect;
  /** Draw the selection rectangle at all (the grid has rows and columns). */
  hasCells: boolean;
  copiedRect: Rect | null;
  cutRect: Rect | null;
  fillPreview: Rect | null;
  cellMoveDrop: Rect | null;
  /** The refused-edit flash: the cell whose draft was rejected, or the cells a
   *  clear left alone because they are required. */
  invalidRects: readonly Rect[];
  /** The staged paste's fence sits under this row, over the gutter too. */
  fenceAfterRow?: number | null;
  /** Full content width, for the fence. */
  width?: number;
  /** The block(s) a held paste covers. */
  pasteFrames: readonly Rect[];
  /** A drag is in progress: the selection rectangle tracks 1:1, no glide. */
  interacting: boolean;
  /** The selection is on one group-header row: its band is a single
   *  full-width element, so the selection outlines the whole row (no cell
   *  outline over the band's content, no move edges, no fill handle). */
  bandFocus?: boolean;
  showMoveEdges: boolean;
  showFillHandle: boolean;
  gutterWidth: number;
  offsets: number[];
  testIdPrefix: string;
  onMoveBorderDown: (e: ReactMouseEvent) => void;
  onFillHandleDown: (e: ReactMouseEvent) => void;
  onFillHandleDoubleClick: () => void;
}

export function GridRangeOverlays(p: GridRangeOverlaysProps) {
  const box = (r: Rect) => rectOverlay(r, p.gutterWidth, p.offsets);
  const { rect } = p;
  const drawn = p.bandFocus ? { ...rect, c0: 0, c1: Math.max(0, p.offsets.length - 2) } : rect;
  return (
    <>
      {/* Marching-ants for a copied range; a pending cut renders its own
          (visually distinct) marquee instead. */}
      {p.copiedRect && !p.cutRect && (
        <div
          className="sg-marching-ants"
          data-testid={`${p.testIdPrefix}-copy-marquee`}
          style={{ ...box(p.copiedRect), zIndex: 3 }}
        />
      )}
      {p.cutRect && (
        <div
          className="sg-cut-marquee"
          data-testid={`${p.testIdPrefix}-cut-marquee`}
          style={{ ...box(p.cutRect), zIndex: 3 }}
        />
      )}

      {/* Fill-drag preview. */}
      {p.fillPreview && <div className="sg-fill-preview" style={{ ...box(p.fillPreview), zIndex: 4 }} />}

      {p.pasteFrames.map((r) => (
        <div
          key={`${r.r0}:${r.c0}`}
          className="sg-paste-frame"
          data-testid={`${p.testIdPrefix}-paste-frame`}
          data-rect={`${r.r0},${r.c0},${r.r1},${r.c1}`}
          style={{ ...box(r), zIndex: 2 }}
        />
      ))}

      {/* Cut-and-drop move target outline. */}
      {p.cellMoveDrop && (
        <div className="sg-move-target" data-testid="grid-move-target" style={{ ...box(p.cellMoveDrop), zIndex: 5 }} />
      )}

      {p.fenceAfterRow != null && (
        <div
          className="sg-stage-fence"
          data-testid={`${p.testIdPrefix}-stage-fence`}
          style={{ top: (p.fenceAfterRow + 1) * ROW_HEIGHT - 1, width: p.width }}
        />
      )}

      {/* Selection rectangle overlay (survives row virtualization). */}
      {p.hasCells && (
        <div
          className={`sg-selection-overlay ${p.interacting ? 'sg-no-anim' : ''}`}
          style={{ ...box(drawn), border: '2px solid var(--sg-blue)', boxSizing: 'border-box', zIndex: 3 }}
          data-testid={`${p.testIdPrefix}-selection-overlay`}
          data-rect={`${rect.r0},${rect.c0},${rect.r1},${rect.c1}`}
          data-band-focus={p.bandFocus ? 'true' : undefined}
        >
          {/* Grab any edge (not the interior) to move the cells. */}
          {p.showMoveEdges && !p.bandFocus && (
            <>
              <div className="sg-move-edge" style={{ top: -3, left: 0, right: 0, height: 6 }} onMouseDown={p.onMoveBorderDown} />
              <div className="sg-move-edge" style={{ bottom: -3, left: 0, right: 0, height: 6 }} onMouseDown={p.onMoveBorderDown} />
              <div className="sg-move-edge" style={{ top: 0, bottom: 0, left: -3, width: 6 }} onMouseDown={p.onMoveBorderDown} />
              <div className="sg-move-edge" style={{ top: 0, bottom: 0, right: -3, width: 6 }} onMouseDown={p.onMoveBorderDown} />
            </>
          )}
          {p.showFillHandle && !p.bandFocus && (
            <div
              className="sg-fill-handle"
              data-testid={`${p.testIdPrefix}-fill-handle`}
              onMouseDown={p.onFillHandleDown}
              onDoubleClick={p.onFillHandleDoubleClick}
            />
          )}
        </div>
      )}

      {/* Refused-edit flash. Above the editor. */}
      {p.invalidRects.map((r) => (
        <div
          key={`${r.r0}:${r.c0}`}
          className="sg-invalid-flash"
          data-testid={`${p.testIdPrefix}-invalid-flash`}
          style={{ ...box(r), zIndex: 25 }}
        />
      ))}
    </>
  );
}

/** Column- and row-move drop indicators (they scroll with the content). */
export function GridDropLines({
  colLineX,
  rowLineY,
  height,
  width,
}: {
  colLineX: number | null;
  rowLineY: number | null;
  /** Header + body height, for the column line. */
  height: number;
  /** Full content width, for the row line. */
  width: number;
}) {
  const line: CSSProperties = { position: 'absolute', zIndex: 40, pointerEvents: 'none' };
  return (
    <>
      {colLineX !== null && <div className="sg-drop-line" style={{ ...line, top: 0, left: colLineX, width: 2, height }} />}
      {rowLineY !== null && <div className="sg-drop-line" style={{ ...line, left: 0, top: rowLineY, height: 2, width }} />}
    </>
  );
}

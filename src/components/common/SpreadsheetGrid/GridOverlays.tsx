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
import { useEffect, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type RefObject } from 'react';
import { HEADER_HEIGHT, ROW_HEIGHT } from './types';
import type { Rect } from './gridGeometry';

/** Dash period (px) of `.sg-marching-ants` / `.sg-cut-marquee`. */
export const MARQUEE_PHASE = 8;
/** Viewport clamp margin (px, multiple of MARQUEE_PHASE) so clipped edges sit outside the visible area. */
export const MARQUEE_MARGIN = 24;

export interface MarqueeViewport {
  scrollTop: number;
  scrollLeft: number;
  /** Visible body height below the sticky header (px). */
  height: number;
  /** Visible scroller inner width including the sticky gutter (px); 0 disables horizontal clamping. */
  width: number;
}

export interface ClampedMarqueeBox {
  style: CSSProperties;
  clipTop: boolean;
  clipBottom: boolean;
  clipLeft: boolean;
  clipRight: boolean;
}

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

/**
 * Clamp a copy/cut marquee box to the visible scroll viewport (plus a small
 * margin) snapped to exact multiples of `MARQUEE_PHASE` relative to the box's
 * origin. Keeps huge multi-thousand-row marquees small enough for Skia's
 * repeating-linear-gradient precision on WebKitGTK without dash-phase jitter
 * on scroll, and reports which edges were clipped so CSS hides fake borders
 * at the viewport clip boundary.
 */
export function clampedMarqueeOverlay(
  r: Rect,
  gutterWidth: number,
  offsets: number[],
  viewport: MarqueeViewport | null,
): ClampedMarqueeBox | null {
  const top = r.r0 * ROW_HEIGHT;
  const bottom = (r.r1 + 1) * ROW_HEIGHT;
  const left = gutterWidth + (offsets[r.c0] ?? 0);
  const right = gutterWidth + (offsets[r.c1 + 1] ?? 0);
  if (bottom <= top || right <= left) return null;

  if (!viewport || viewport.height <= 0) {
    return {
      style: { position: 'absolute', top, left, width: right - left, height: bottom - top, pointerEvents: 'none' },
      clipTop: false,
      clipBottom: false,
      clipLeft: false,
      clipRight: false,
    };
  }

  const viewTop = viewport.scrollTop;
  const viewBottom = viewport.scrollTop + viewport.height;
  if (bottom <= viewTop - MARQUEE_MARGIN || top >= viewBottom + MARQUEE_MARGIN) return null;

  const clipTop = viewTop - MARQUEE_MARGIN > top;
  const clampedTop = clipTop
    ? top + Math.floor((viewTop - MARQUEE_MARGIN - top) / MARQUEE_PHASE) * MARQUEE_PHASE
    : top;
  const rawBottom = viewBottom + MARQUEE_MARGIN < bottom
    ? Math.min(bottom, clampedTop + Math.ceil((viewBottom + MARQUEE_MARGIN - clampedTop) / MARQUEE_PHASE) * MARQUEE_PHASE)
    : bottom;
  const clipBottom = rawBottom < bottom;
  const clampedBottom = rawBottom;

  let clipLeft = false;
  let clipRight = false;
  let clampedLeft = left;
  let clampedRight = right;
  if (viewport.width > 0) {
    const viewLeft = viewport.scrollLeft + gutterWidth;
    const viewRight = viewport.scrollLeft + viewport.width;
    if (right <= viewLeft - MARQUEE_MARGIN || left >= viewRight + MARQUEE_MARGIN) return null;
    clipLeft = viewLeft - MARQUEE_MARGIN > left;
    clampedLeft = clipLeft
      ? left + Math.floor((viewLeft - MARQUEE_MARGIN - left) / MARQUEE_PHASE) * MARQUEE_PHASE
      : left;
    const rawRight = viewRight + MARQUEE_MARGIN < right
      ? Math.min(right, clampedLeft + Math.ceil((viewRight + MARQUEE_MARGIN - clampedLeft) / MARQUEE_PHASE) * MARQUEE_PHASE)
      : right;
    clipRight = rawRight < right;
    clampedRight = rawRight;
  }

  if (clampedBottom <= clampedTop || clampedRight <= clampedLeft) return null;
  return {
    style: {
      position: 'absolute',
      top: clampedTop,
      left: clampedLeft,
      width: clampedRight - clampedLeft,
      height: clampedBottom - clampedTop,
      pointerEvents: 'none',
    },
    clipTop,
    clipBottom,
    clipLeft,
    clipRight,
  };
}

function marqueeClassName(base: string, box: ClampedMarqueeBox): string {
  let cls = base;
  if (box.clipTop) cls += ' sg-marquee-clip-top';
  if (box.clipBottom) cls += ' sg-marquee-clip-bottom';
  if (box.clipLeft) cls += ' sg-marquee-clip-left';
  if (box.clipRight) cls += ' sg-marquee-clip-right';
  return cls;
}

function readViewport(
  scrollRef: RefObject<HTMLDivElement | null> | undefined,
  fallbackHeight: number | undefined,
  fallbackWidth: number | undefined,
): MarqueeViewport | null {
  const el = scrollRef?.current;
  // Without real layout (e.g. jsdom where clientHeight === 0), scrollTop and
  // clientWidth do not reflect a real viewport, so leave the box unclamped.
  if (el && el.clientHeight === 0) return null;
  const h = el && el.clientHeight > HEADER_HEIGHT ? el.clientHeight - HEADER_HEIGHT : (fallbackHeight ?? 0);
  if (h <= 0) return null;
  const w = el && el.clientWidth > 0 ? el.clientWidth : (fallbackWidth ?? 0);
  return {
    scrollTop: el?.scrollTop ?? 0,
    scrollLeft: el?.scrollLeft ?? 0,
    height: h,
    width: w,
  };
}

function useMarqueeViewport(
  scrollRef: RefObject<HTMLDivElement | null> | undefined,
  active: boolean,
  fallbackHeight: number | undefined,
  fallbackWidth: number | undefined,
  explicitViewport: MarqueeViewport | undefined,
): MarqueeViewport | null {
  const [vp, setVp] = useState<MarqueeViewport | null>(() =>
    active && !explicitViewport ? readViewport(scrollRef, fallbackHeight, fallbackWidth) : null,
  );

  useEffect(() => {
    if (!active || explicitViewport) {
      setVp(null);
      return undefined;
    }
    const update = () => {
      const next = readViewport(scrollRef, fallbackHeight, fallbackWidth);
      setVp((prev) =>
        prev &&
        next &&
        prev.scrollTop === next.scrollTop &&
        prev.scrollLeft === next.scrollLeft &&
        prev.height === next.height &&
        prev.width === next.width
          ? prev
          : next,
      );
    };
    update();
    const el = scrollRef?.current;
    if (!el) return undefined;
    el.addEventListener('scroll', update, { passive: true });
    return () => el.removeEventListener('scroll', update);
  }, [active, explicitViewport, scrollRef, fallbackHeight, fallbackWidth]);

  if (!active) return null;
  if (explicitViewport) return explicitViewport;
  return vp ?? readViewport(scrollRef, fallbackHeight, fallbackWidth);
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
  scrollRef?: RefObject<HTMLDivElement | null>;
  viewportHeight?: number;
  viewportWidth?: number;
  marqueeViewport?: MarqueeViewport;
  onMoveBorderDown: (e: ReactMouseEvent) => void;
  onFillHandleDown: (e: ReactMouseEvent) => void;
  onFillHandleDoubleClick: () => void;
}

export function GridRangeOverlays(p: GridRangeOverlaysProps) {
  const box = (r: Rect) => rectOverlay(r, p.gutterWidth, p.offsets);
  const { rect } = p;
  const drawn = p.bandFocus ? { ...rect, c0: 0, c1: Math.max(0, p.offsets.length - 2) } : rect;
  const marqueeRect = p.cutRect ?? p.copiedRect;
  const viewport = useMarqueeViewport(
    p.scrollRef,
    marqueeRect !== null,
    p.viewportHeight,
    p.viewportWidth,
    p.marqueeViewport,
  );
  const copyBox = p.copiedRect && !p.cutRect
    ? clampedMarqueeOverlay(p.copiedRect, p.gutterWidth, p.offsets, viewport)
    : null;
  const cutBox = p.cutRect
    ? clampedMarqueeOverlay(p.cutRect, p.gutterWidth, p.offsets, viewport)
    : null;
  return (
    <>
      {/* Marching-ants for a copied range; a pending cut renders its own
          (visually distinct) marquee instead. */}
      {copyBox && (
        <div
          className={marqueeClassName('sg-marching-ants', copyBox)}
          data-testid={`${p.testIdPrefix}-copy-marquee`}
          style={{ ...copyBox.style, zIndex: 3 }}
        />
      )}
      {cutBox && (
        <div
          className={marqueeClassName('sg-cut-marquee', cutBox)}
          data-testid={`${p.testIdPrefix}-cut-marquee`}
          style={{ ...cutBox.style, zIndex: 3 }}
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

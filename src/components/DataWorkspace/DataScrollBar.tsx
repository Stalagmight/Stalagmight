/**
 * The Data grid's horizontal scroll bar, shown under the rows whenever the
 * columns are wider than the table (#926). The grid's own bar is hidden
 * (DataWorkspace.css): it is a faint 8 px strip where a webview draws one, and
 * nothing at all where scroll bars are overlays.
 *
 * Drag the thumb, or press the track to move a page towards the pointer. The
 * keyboard needs no stop here: the arrows, Home and End move the active cell
 * and the grid follows. A press never takes the keyboard from the grid.
 */
import { useCallback, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { clamp } from '../../utils/clamp';
import { gridScroller } from './gridView';

export const DATA_SCROLL_BAR_HEIGHT = 12;
const MIN_THUMB_WIDTH = 32;
/** How much of the visible width a press on the track moves. */
const PAGE = 0.8;

export function DataScrollBar({ containerRef }: { containerRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; left: number } | null>(null);

  /** The scroll range, and the track pixels the thumb has to travel it. */
  const ranges = useCallback((el: HTMLElement) => {
    const track = trackRef.current?.clientWidth ?? 0;
    const thumb = Math.min(track, Math.max(MIN_THUMB_WIDTH, (track * el.clientWidth) / Math.max(1, el.scrollWidth)));
    return { thumb, travel: track - thumb, scroll: Math.max(0, el.scrollWidth - el.clientWidth) };
  }, []);

  // Written straight to the elements: a scroll never re-renders the grid.
  useLayoutEffect(() => {
    const el = gridScroller(containerRef.current);
    const content = el?.firstElementChild;
    if (!el || !content) return undefined;
    const sync = () => {
      const { thumb, travel, scroll } = ranges(el);
      if (thumbRef.current) {
        thumbRef.current.style.width = `${thumb}px`;
        thumbRef.current.style.transform = `translateX(${scroll > 0 ? (travel * el.scrollLeft) / scroll : 0}px)`;
      }
      trackRef.current?.setAttribute('aria-valuenow', String(Math.round(el.scrollLeft)));
      trackRef.current?.setAttribute('aria-valuemax', String(Math.round(scroll)));
    };
    sync();
    el.addEventListener('scroll', sync, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    ro?.observe(el);
    ro?.observe(content);
    return () => {
      el.removeEventListener('scroll', sync);
      ro?.disconnect();
    };
  }, [containerRef, ranges]);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const el = gridScroller(containerRef.current);
    if (e.button !== 0 || !el || !thumbRef.current) return;
    const box = thumbRef.current.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right) {
      el.scrollLeft += Math.sign(e.clientX - box.left) * el.clientWidth * PAGE;
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, left: el.scrollLeft };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const el = gridScroller(containerRef.current);
    if (!drag.current || !el) return;
    const { travel, scroll } = ranges(el);
    if (travel > 0) el.scrollLeft = clamp(drag.current.left + ((e.clientX - drag.current.x) * scroll) / travel, 0, scroll);
  };
  const endDrag = () => {
    drag.current = null;
  };

  return (
    <div
      ref={trackRef}
      className="dw-hscroll"
      style={{ height: DATA_SCROLL_BAR_HEIGHT }}
      role="scrollbar"
      aria-orientation="horizontal"
      aria-label={t('dataWorkspace.scrollBar')}
      aria-controls="data-grid"
      aria-valuemin={0}
      aria-valuenow={0}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      data-testid="data-scroll-bar"
    >
      <div ref={thumbRef} className="dw-hscroll-thumb" data-testid="data-scroll-bar-thumb" />
    </div>
  );
}

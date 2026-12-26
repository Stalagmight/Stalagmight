/**
 * The measurement columns' default widths for the room the Data grid has, and
 * whether the columns still overflow it (see `fitMeasurements`). The room is
 * read off the grid's scroller, so the vertical scroll bar's width counts.
 */
import { useLayoutEffect, useMemo, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { fitMeasurements, leastWidths } from './fitMeasurements';
import { gridScroller } from './gridView';
import type { DataColumnDef, DataModelCtx } from './types';

interface Args {
  containerRef: RefObject<HTMLElement | null>;
  ctx: DataModelCtx;
  /** The displayed columns, in display order. */
  shown: readonly DataColumnDef[];
  /** Widths the user set. */
  dragged: Readonly<Record<string, number>>;
  gutterWidth: number;
  /** The narrow layout, where Azimuth starts at its compact width. */
  compact: boolean;
}

/** The grid's own text: its headings and readings share one size and family. */
function gridFont(el: HTMLElement): string {
  const { fontSize, fontFamily } = getComputedStyle(el.querySelector('[role="columnheader"]') ?? el);
  return `${fontSize} ${fontFamily}`;
}

export function useMeasurementWidths({ containerRef, ctx, shown, dragged, gutterWidth, compact }: Args): {
  widths: ReadonlyMap<string, number>;
  /** The width beside the row names; Infinity before the first layout. */
  room: number;
  overflowing: boolean;
} {
  const { t } = useTranslation();
  const [grid, setGrid] = useState<{ width: number; font: string } | null>(null);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const el = gridScroller(containerRef.current);
    const content = el?.firstElementChild;
    if (!el || !(content instanceof HTMLElement)) return undefined;
    const measure = () => {
      const width = el.clientWidth;
      if (width > 0) setGrid((prev) => (prev?.width === width ? prev : { width, font: gridFont(el) }));
      setOverflowing(content.offsetWidth > width);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(content);
    return () => ro.disconnect();
  }, [containerRef]);

  const font = grid?.font;
  const least = useMemo(
    () => (font === undefined ? new Map<string, number>() : leastWidths(ctx, shown, (key) => t(`dataWorkspace.headers.${key}`), font)),
    [ctx, shown, t, font],
  );
  const room = grid ? grid.width - gutterWidth : Infinity;
  const widths = useMemo(() => fitMeasurements(shown, dragged, least, room, compact), [shown, dragged, least, room, compact]);
  return { widths, room, overflowing };
}

/**
 * Default widths that keep Length, Azimuth, Depth In and Depth Out readable
 * side by side (#926).
 *
 * In a narrow table Azimuth starts at its compact width. When the four are
 * still a little wider than the room beside the row names, each gives up the
 * space its own heading, sort button and readings leave over, so they all fit.
 * A heading or a reading is never cut for it: with no such space left, the
 * widths stay as they are and the table scrolls. Comment, which takes whatever
 * room is left over, also gives some back when that saves the scroll, and is
 * never wider than the table.
 *
 * A width the user dragged is never touched, nor is any other column; the
 * columns shown before a measurement count against the room.
 */
import { MEASUREMENT_KEYS, widestTexts, type MeasurementKey } from './model/widestText';
import type { DataColumnMeta, DataModelCtx } from './types';

/** A header or cell's side padding and right border. */
export const CELL_CHROME = 8 + 8 + 1;
/** The sort button after a header's label, with its margin. */
export const SORT_BUTTON = 18 + 2;

/** The least of its default width Comment keeps. */
export const COMMENT_LEAST = 200;

export type FitColumn = Pick<DataColumnMeta, 'key' | 'width' | 'compactWidth'>;

/**
 * @param shown The displayed columns, in display order.
 * @param dragged Widths the user set, by column key.
 * @param least The least width each measurement needs (`leastWidths`).
 * @param room The width beside the row names; Infinity before the first layout.
 * @returns Default widths for the measurement columns the user has not sized,
 *   and for Comment when it gives way.
 */
export function fitMeasurements(
  shown: readonly FitColumn[],
  dragged: Readonly<Record<string, number>>,
  least: ReadonlyMap<string, number>,
  room: number,
  compact: boolean,
): Map<string, number> {
  const widths = new Map<string, number>();
  let wanted = 0;
  let needed = 0;
  // The longest run of leading columns, up to a measurement, that can fit whole.
  let fit = { columns: 0, wanted: 0 };
  for (const col of shown) {
    const own = dragged[col.key];
    const min = own === undefined ? least.get(col.key) : undefined;
    if (min === undefined) {
      wanted += own ?? col.width;
      needed += own ?? col.width;
      continue;
    }
    const width = Math.max(compact ? (col.compactWidth ?? col.width) : col.width, min);
    widths.set(col.key, width);
    wanted += width;
    needed += min;
    if (needed <= room) fit = { columns: widths.size, wanted };
  }
  const trimmed = fit.wanted > room ? trim(widths, least, fit.columns, fit.wanted - room) : widths;
  const comment = shown.find((c) => c.key === 'comment');
  if (comment && dragged.comment === undefined) {
    const others = shown.reduce((sum, c) => sum + (c === comment ? 0 : (dragged[c.key] ?? trimmed.get(c.key) ?? c.width)), 0);
    const left = room - others;
    // What the others leave it; failing that, no wider than the table itself,
    // so the last column scrolls into view whole.
    const width = left >= COMMENT_LEAST ? left : Math.max(COMMENT_LEAST, room);
    if (width < comment.width) trimmed.set('comment', width);
  }
  return trimmed;
}

/** Take `excess` px off the first `count` measurements, in proportion to what
 *  each can spare, in whole pixels that add up exactly. */
function trim(widths: Map<string, number>, least: ReadonlyMap<string, number>, count: number, excess: number): Map<string, number> {
  const run = [...widths.keys()].slice(0, count);
  const spareOf = (key: string) => widths.get(key)! - least.get(key)!;
  let spare = run.reduce((sum, key) => sum + spareOf(key), 0);
  for (const key of run) {
    const own = spareOf(key);
    const cut = own === 0 ? 0 : Math.ceil((excess * own) / spare);
    widths.set(key, widths.get(key)! - cut);
    excess -= cut;
    spare -= own;
  }
  return widths;
}

let measureCtx: CanvasRenderingContext2D | null | undefined;

/** `text`'s width in `font`; null where text cannot be measured (jsdom). */
function textWidth(font: string, text: string): number | null {
  if (measureCtx === undefined) measureCtx = document.createElement('canvas').getContext('2d');
  if (!measureCtx) return null;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/**
 * The least width each measurement column needs to show its translated heading
 * beside the sort button, and its widest reading, in full.
 */
export function leastWidths(
  ctx: DataModelCtx,
  columns: readonly Pick<DataColumnMeta, 'key' | 'width' | 'sortable'>[],
  heading: (key: MeasurementKey) => string,
  font: string,
  measure: (font: string, text: string) => number | null = textWidth,
): Map<string, number> {
  const least = new Map<string, number>();
  for (const key of MEASUREMENT_KEYS) {
    const col = columns.find((c) => c.key === key);
    if (!col) continue;
    const label = measure(font, heading(key));
    const readings = widestTexts(ctx, key).map((text) => measure(font, text) ?? 0);
    least.set(
      key,
      label === null ? col.width : Math.ceil(Math.max(label + (col.sortable ? SORT_BUTTON : 0), ...readings) + CELL_CHROME),
    );
  }
  return least;
}

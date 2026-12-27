/**
 * Small input helpers of the grid: what counts as a typed character, the text
 * an editor opens with, and when a press becomes a drag.
 */
import type { GridColumn } from './types';

export const PRINTABLE = /^.$/u;

/** Full-precision, group-free, locale-decimal string for editing/converting -
 *  must round-trip through parseLocaleNumber. */
export const formatEditValue = (value: unknown, locale: string): string => {
  if (typeof value === 'number') {
    // Non-finite (e.g. a draft row's unset field) edits as empty, never "NaN".
    return Number.isFinite(value)
      ? new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 12 }).format(value)
      : '';
  }
  return String(value ?? '');
};

export interface DragPress {
  x: number;
  y: number;
  armed: boolean;
}
export const pressAt = (e: { clientX: number; clientY: number }): DragPress => ({ x: e.clientX, y: e.clientY, armed: false });

/** True once the pointer has left the press point by more than 4 px (sticky). */
export function pastThreshold(p: DragPress | undefined, e: MouseEvent): boolean {
  if (!p || p.armed) return true;
  p.armed = Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4;
  return p.armed;
}

export function isColWritable<Row>(c: GridColumn<Row>): boolean {
  return !!(c.editable || c.isEditable);
}

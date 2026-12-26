/**
 * The widest texts a measurement column shows, for sizing it: one text for the
 * largest and one for the smallest value (digits are fixed width, so nothing
 * between them is wider), plus the lengths that show extra digits because they
 * would round to zero. Reads the shot arrays once per survey, never formats
 * every shot.
 */
import type { SurveyData } from '../../../types/survey-data';
import type { DataModelCtx } from '../types';
import { f32 } from './columns';
import { decimalsOf, fmt, formatLength } from './ctx';

/** The primary measurements, in the default column order. */
export const MEASUREMENT_KEYS = ['length', 'azimuth', 'depth_in', 'depth_out'] as const;
export type MeasurementKey = (typeof MEASUREMENT_KEYS)[number];

interface Extent {
  min: number;
  max: number;
  /** Lengths under a metre, which may take the extra-digits form. */
  small: number[];
}

/** Enough to see how such lengths read; a survey holds a few at most. */
const MAX_SMALL = 64;

const extentCache = new WeakMap<SurveyData, Map<MeasurementKey, Extent>>();

function extentOf(data: SurveyData, key: Exclude<MeasurementKey, 'azimuth'>): Extent {
  let byKey = extentCache.get(data);
  if (!byKey) extentCache.set(data, (byKey = new Map()));
  let extent = byKey.get(key);
  if (!extent) {
    extent = { min: 0, max: 0, small: [] };
    const values = key === 'length' ? data.shotLength : key === 'depth_in' ? data.shotDepthIn : data.shotDepthOut;
    for (const v of values) {
      if (v < extent.min) extent.min = v;
      if (v > extent.max) extent.max = v;
      if (key === 'length' && v > 0 && v < 0.5 && extent.small.length < MAX_SMALL) extent.small.push(v);
    }
    byKey.set(key, extent);
  }
  return extent;
}

export function widestTexts(ctx: DataModelCtx, key: MeasurementKey): string[] {
  const places = decimalsOf(ctx);
  // Any bearing, not today's: three digits, so an edit never resizes the column.
  if (key === 'azimuth') return [fmt(ctx, 300, places.azimuth)];
  const { min, max, small } = extentOf(ctx.data, key);
  if (key === 'length') return [fmt(ctx, max, places.length), ...small.map((v) => formatLength(ctx, f32(v), places.length))];
  return [fmt(ctx, max, places.depth), fmt(ctx, min, places.depth)];
}

/** The texts a measurement column is sized by: the extremes, without formatting every shot. */
import { describe, expect, it } from 'vitest';
import type { SurveyData } from '../../../../types/survey-data';
import type { DataModelCtx } from '../../types';
import { makeCtx } from '../../__tests__/dataFixtures';
import { buildColumnDefs } from '../columns';
import { widestTexts, type MeasurementKey } from '../widestText';

/** The fixture's survey with other readings, one per shot. */
function withReadings(over: Partial<Pick<SurveyData, 'shotLength' | 'shotDepthIn' | 'shotDepthOut'>>, decimals?: DataModelCtx['decimals']): DataModelCtx {
  const ctx = makeCtx();
  return { ...ctx, ...(decimals ? { decimals } : {}), data: { ...ctx.data, ...over } };
}

describe('widestTexts', () => {
  it('is the largest and smallest reading, as the cells write them', () => {
    const ctx = withReadings({ shotDepthIn: Float32Array.of(3, 1234.5, -12.25), shotLength: Float32Array.of(8, 104.5, 11) });
    expect(widestTexts(ctx, 'depth_in')).toEqual(['1,234.5', '-12.3']);
    expect(widestTexts(ctx, 'length')).toEqual(['104.50']);
  });

  it('covers the lengths that show extra digits because they round to zero', () => {
    const ctx = withReadings({ shotLength: Float32Array.of(8, 0.00123, 0.2) });
    expect(widestTexts(ctx, 'length')).toEqual(['8.00', '0.00123', '0.20']);
  });

  it('allows for any bearing, at the configured precision', () => {
    expect(widestTexts(makeCtx(), 'azimuth')).toEqual(['300.0']);
    const fine = withReadings({}, { length: 1, coordinates: 1, depth: 1, azimuth: 3, inclination: 1, gps: 6 });
    expect(widestTexts(fine, 'azimuth')).toEqual(['300.000']);
  });

  it('is never shorter than a text a cell shows', () => {
    const ctx = makeCtx();
    const longest = (key: MeasurementKey) => Math.max(...widestTexts(ctx, key).map((t) => t.length));
    for (const key of ['length', 'azimuth', 'depth_in', 'depth_out'] as const) {
      const def = buildColumnDefs().find((c) => c.key === key)!;
      ctx.data.shotLength.forEach((_, g) => {
        const row = { kind: 'shot', key: `sh:${g}`, g } as never;
        expect(def.text(row, ctx).length).toBeLessThanOrEqual(longest(key));
      });
    }
  });

  it('is empty-safe: a survey with no shots', () => {
    const none = new Float32Array(0);
    expect(widestTexts(withReadings({ shotLength: none, shotDepthIn: none }), 'length')).toEqual(['0.00']);
  });
});

import { describe, expect, it } from 'vitest';
import { MIN_BAND_PX, rulerBandMeters } from '../rulerBands';

describe('rulerBandMeters', () => {
  it('steps through 1, 2, 5, 10, 20, 50, ... as the map zooms out', () => {
    const steps = new Set<number>();
    for (let ppm = 100; ppm > 0.005; ppm *= 0.97) steps.add(rulerBandMeters(ppm));
    expect([...steps]).toEqual([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]);
  });

  it('never draws a band shorter than the minimum, nor one that a shorter step could replace', () => {
    for (let ppm = 11; ppm > 0.005; ppm *= 0.97) {
      const px = rulerBandMeters(ppm) * ppm;
      expect(px).toBeGreaterThanOrEqual(MIN_BAND_PX * 0.999);
      expect(px).toBeLessThan(MIN_BAND_PX * 2.5 * 1.001);
    }
  });

  it('keeps a step that fits exactly', () => {
    for (const band of [2, 5, 10, 200]) expect(rulerBandMeters(MIN_BAND_PX / band)).toBe(band);
  });

  it('falls back to 1 m for a scale that is not one', () => {
    for (const ppm of [0, NaN, Infinity]) expect(rulerBandMeters(ppm)).toBe(1);
  });
});

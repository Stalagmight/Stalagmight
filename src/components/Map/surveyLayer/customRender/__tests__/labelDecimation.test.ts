import { describe, expect, it } from 'vitest';
import {
  decimationTier,
  decimationAdmitZoom,
  DECIM_BAND_MID_ZOOM,
  DECIM_BAND_FINE_ZOOM,
} from '../labelDecimation';
import { LABEL_KIND } from '../labelShaders';

/**
 * Label decimation planning (#customRender labels, reveal-zoom rework). Locks the
 * NESTED per-kind zoom-band moduli (4 -> 2 -> 1, the monotone replacement for the
 * non-monotone stock 5 -> 2 -> 1), the decimation TIER + admission-zoom folded
 * into the reveal computation, and the nested-monotonicity property (the kept set
 * only grows as zoom rises).
 */

describe('decimationTier', () => {
  it('tiers ordinals by the nested chain: %4==0 coarse (0), %2==0 mid (1), odd fine (2)', () => {
    expect(decimationTier(0)).toBe(0);
    expect(decimationTier(4)).toBe(0);
    expect(decimationTier(8)).toBe(0);
    expect(decimationTier(2)).toBe(1);
    expect(decimationTier(6)).toBe(1);
    expect(decimationTier(1)).toBe(2);
    expect(decimationTier(7)).toBe(2);
  });
});

describe('decimationAdmitZoom', () => {
  it('shot/station tiers admit at minzoom (coarse), z16 (mid), z18 (fine)', () => {
    const mz = 14;
    expect(decimationAdmitZoom(LABEL_KIND.SHOT_LABEL, 4, false, mz)).toBe(14); // %4 coarse
    expect(decimationAdmitZoom(LABEL_KIND.SHOT_LABEL, 2, false, mz)).toBe(DECIM_BAND_MID_ZOOM); // 16
    expect(decimationAdmitZoom(LABEL_KIND.SHOT_LABEL, 1, false, mz)).toBe(DECIM_BAND_FINE_ZOOM); // 18
    expect(decimationAdmitZoom(LABEL_KIND.STATION_LABEL, 6, false, mz)).toBe(DECIM_BAND_MID_ZOOM);
  });

  it('a first-in-line station admits at minzoom regardless of ordinal', () => {
    expect(decimationAdmitZoom(LABEL_KIND.STATION_LABEL, 7, true, 14)).toBe(14);
  });

  it('non-decimating kinds (line names, comments) admit at minzoom', () => {
    expect(decimationAdmitZoom(LABEL_KIND.LINE_NAME, 5, false, 10)).toBe(10);
    expect(decimationAdmitZoom(LABEL_KIND.STATION_COMMENT, 5, false, 14)).toBe(14);
  });
});


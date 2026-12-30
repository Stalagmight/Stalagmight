import { describe, it, expect } from 'vitest';
import { f32 } from '../f32';
import { surveyDataFromLegacy, getShot } from '../../types/survey-data';

describe('f32 shortest decimal round-trip (#671)', () => {
  it('recovers exact decimal values from Float32Array representation', () => {
    expect(f32(Math.fround(55.85))).toBe(55.85);
    expect(f32(Math.fround(0.1))).toBe(0.1);
    expect(f32(Math.fround(-12.35))).toBe(-12.35);
    expect(f32(Math.fround(359.95))).toBe(359.95);
    expect(f32(0)).toBe(0);
  });

  it('passes non-finite values through unchanged', () => {
    expect(Number.isNaN(f32(Number.NaN))).toBe(true);
    expect(f32(Number.POSITIVE_INFINITY)).toBe(Number.POSITIVE_INFINITY);
    expect(f32(Number.NEGATIVE_INFINITY)).toBe(Number.NEGATIVE_INFINITY);
  });

  it('getShot returns clean decimal azimuth/length/depth/pitch from Float32 columns', () => {
    const data = surveyDataFromLegacy(
      [
        {
          id: 1,
          name: 'Line 1',
          color: '#ff0000',
          direction: 'in',
          quality: 0,
          next_shot_id: 11,
          reverse_parity: false,
          gauge_shot_uuid: null,
          gauge_neighbour_uuid: null,
          shots: [
            {
              id: 10,
              azimuth_in: 55.85,
              azimuth_out: 235.85,
              length: 12.35,
              depth_in: 10.05,
              depth_out: 10.95,
              pitch_in: -4.15,
              pitch_out: 4.15,
              left: null,
              right: null,
              up: null,
              down: null,
              kind: 'Normal',
              marker_index: null,
              temperature: null,
              comment: null,
            },
          ],
        },
      ],
      [],
    );
    const shot = getShot(data, 0);
    expect(shot.azimuth_in).toBe(55.85);
    expect(shot.azimuth_out).toBe(235.85);
    expect(shot.length).toBe(12.35);
    expect(shot.depth_in).toBe(10.05);
    expect(shot.depth_out).toBe(10.95);
    expect(shot.pitch_in).toBe(-4.15);
    expect(shot.pitch_out).toBe(4.15);
  });
});

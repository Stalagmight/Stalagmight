import { describe, expect, it } from 'vitest';
import { mapCoordsToMeters } from '../coordinates';
import { roundUpRadius, surfaceCircle } from '../surfaceEstimate';

describe('roundUpRadius', () => {
  it.each([
    [7.2, 8],
    [10, 10],
    [10.1, 15],
    [24.8, 25],
    [100, 100],
    [100.1, 110],
  ])('%s m is shown as %s m, never less', (radius, shown) => {
    expect(roundUpRadius(radius)).toBe(shown);
  });
});

describe('surfaceCircle', () => {
  it('is a closed ring at the radius from the position', () => {
    const origin = { latitude: 20.5, longitude: -87.4 };
    const center = { latitude: 20.503, longitude: -87.396 };
    const ring = surfaceCircle(center, 25, origin).geometry.coordinates[0]!;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    const c = mapCoordsToMeters(center.longitude, center.latitude, origin);
    for (const [lng, lat] of ring) {
      const p = mapCoordsToMeters(lng!, lat!, origin);
      expect(Math.hypot(p.x - c.x, p.y - c.y)).toBeCloseTo(25, 3);
    }
  });
});

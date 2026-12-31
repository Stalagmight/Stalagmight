import { describe, it, expect } from 'vitest';
import {
  metersToMapCoords,
  mapCoordsToMeters,
  xyToGps,
  distance,
  getBounds,
  getBoundsFromStationCoords,
  calculatePosition,
} from '../coordinates';
import type { Coordinates, GpsCoordinates } from '../../types/project';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function coord(x: number, y: number, z: number): Coordinates {
  return { x, y, z };
}

function gps(lat: number, lng: number, depth: number): GpsCoordinates {
  return { latitude: lat, longitude: lng, depth_reference: depth };
}

const EQUATOR_ORIGIN = { latitude: 0, longitude: 0 };

// ---------------------------------------------------------------------------
// metersToMapCoords / mapCoordsToMeters - no GPS origin (pseudo mode)
// ---------------------------------------------------------------------------

describe('metersToMapCoords (pseudo mode)', () => {
  it('converts origin to (0,0)', () => {
    const [lng, lat] = metersToMapCoords(0, 0);
    expect(lng).toBe(0);
    expect(lat).toBe(0);
  });

  it('converts 111320m east to ~1° longitude', () => {
    const [lng] = metersToMapCoords(111320, 0);
    expect(lng).toBeCloseTo(1.0, 3);
  });

  it('converts 111320m north to ~1° latitude', () => {
    const [, lat] = metersToMapCoords(0, 111320);
    expect(lat).toBeCloseTo(1.0, 3);
  });
});

describe('mapCoordsToMeters (pseudo mode)', () => {
  it('converts (0,0) to origin', () => {
    const { x, y } = mapCoordsToMeters(0, 0);
    expect(x).toBe(0);
    expect(y).toBe(0);
  });

  it('round-trips with metersToMapCoords', () => {
    const [lng, lat] = metersToMapCoords(500, -300);
    const { x, y } = mapCoordsToMeters(lng, lat);
    expect(x).toBeCloseTo(500, 3);
    expect(y).toBeCloseTo(-300, 3);
  });
});

// ---------------------------------------------------------------------------
// metersToMapCoords / mapCoordsToMeters - with GPS origin
// ---------------------------------------------------------------------------

describe('metersToMapCoords (GPS mode)', () => {
  it.each(['latitude', 'longitude'] as const)('preserves the sign of zero when the origin %s changes', (axis) => {
    const origin = { latitude: 0, longitude: 0 };
    const index = axis === 'latitude' ? 1 : 0;
    expect(metersToMapCoords(-0, -0, origin)[index]).toBe(0);
    origin[axis] = -0;
    expect(metersToMapCoords(-0, -0, origin)[index]).toBe(-0);
    origin[axis] = 0;
    expect(metersToMapCoords(-0, -0, origin)[index]).toBe(0);
  });

  it('refreshes the projection frame on either coordinate change, even in place', () => {
    const origin = { latitude: 21, longitude: -89 };
    const first = metersToMapCoords(12, 35, origin);
    expect(metersToMapCoords(12, 35, { ...origin })).toEqual(first);
    origin.latitude = 22;
    expect(metersToMapCoords(0, 0, origin)[1]).toBeCloseTo(22, 10);
    origin.longitude = -88;
    expect(mapCoordsToMeters(-88, 22, origin)).toEqual({ x: 0, y: 0 });
    expect(metersToMapCoords(12, 35, { latitude: 21, longitude: -89 })).toEqual(first);
  });

  it('maps origin meters to origin GPS', () => {
    const origin = { latitude: 45, longitude: -90 };
    const [lng, lat] = metersToMapCoords(0, 0, origin);
    expect(lng).toBeCloseTo(-90, 3);
    expect(lat).toBeCloseTo(45, 3);
  });

  it('100m east from equator origin shifts longitude', () => {
    const [lng, lat] = metersToMapCoords(100, 0, EQUATOR_ORIGIN);
    // 100m east at equator is a small fraction of a degree
    expect(lng).toBeGreaterThan(0);
    expect(lng).toBeLessThan(0.01);
    expect(lat).toBeCloseTo(0, 3);
  });

  it('round-trips through mapCoordsToMeters', () => {
    const origin = { latitude: 30, longitude: 10 };
    const [lng, lat] = metersToMapCoords(250, -150, origin);
    const { x, y } = mapCoordsToMeters(lng, lat, origin);
    expect(x).toBeCloseTo(250, 0);
    expect(y).toBeCloseTo(-150, 0);
  });
});

// ---------------------------------------------------------------------------
// xyToGps
// ---------------------------------------------------------------------------

describe('xyToGps', () => {
  it('maps the origin to itself and keeps z as the depth reference', () => {
    const back = xyToGps(coord(0, 0, 5), gps(10, 20, 0));
    expect(back.latitude).toBeCloseTo(10, 9);
    expect(back.longitude).toBeCloseTo(20, 9);
    expect(back.depth_reference).toBe(5);
  });

  it('moves east and north by the scale at the origin latitude', () => {
    const back = xyToGps(coord(111.32, 111.32, 0), gps(60, 20, 0));
    expect(back.latitude).toBeCloseTo(60.001, 5);
    expect(back.longitude).toBeCloseTo(20.002, 5);
  });
});

// ---------------------------------------------------------------------------
// distance
// ---------------------------------------------------------------------------

describe('distance', () => {
  it('returns 0 for same point', () => {
    expect(distance(coord(1, 2, 3), coord(1, 2, 3))).toBe(0);
  });

  it('calculates 3D Euclidean distance', () => {
    // 3-4-5 triangle in XY, then Z=0
    expect(distance(coord(0, 0, 0), coord(3, 4, 0))).toBeCloseTo(5, 10);
  });

  it('includes Z component', () => {
    // sqrt(1 + 1 + 1) = sqrt(3) ≈ 1.732
    expect(distance(coord(0, 0, 0), coord(1, 1, 1))).toBeCloseTo(Math.sqrt(3), 10);
  });

  it('handles negative coordinates', () => {
    expect(distance(coord(-5, -5, -5), coord(5, 5, 5))).toBeCloseTo(Math.sqrt(300), 5);
  });
});

// ---------------------------------------------------------------------------
// getBounds
// ---------------------------------------------------------------------------

describe('getBounds', () => {
  it('returns zeros for empty array', () => {
    const b = getBounds([]);
    expect(b).toEqual({ minX: 0, maxX: 0, minY: 0, maxY: 0 });
  });

  it('returns point for single coordinate', () => {
    const b = getBounds([coord(5, -3, 2)]);
    expect(b.minX).toBe(5);
    expect(b.maxX).toBe(5);
    expect(b.minY).toBe(-3);
    expect(b.maxY).toBe(-3);
  });

  it('computes correct bounds for multiple coordinates', () => {
    const b = getBounds([
      coord(-10, 5, 0),
      coord(20, -15, 3),
      coord(0, 0, -1),
    ]);
    expect(b.minX).toBe(-10);
    expect(b.maxX).toBe(20);
    expect(b.minY).toBe(-15);
    expect(b.maxY).toBe(5);
  });
});

describe('getBoundsFromStationCoords', () => {
  it('returns zeros for an empty buffer (matches getBounds([]))', () => {
    expect(getBoundsFromStationCoords(new Float64Array(0))).toEqual(getBounds([]));
  });

  it('matches getBounds over the same coordinates without materializing objects', () => {
    const pts = [coord(-10, 5, 0), coord(20, -15, 3), coord(0, 0, -1)];
    const flat = new Float64Array(pts.flatMap((p) => [p.x, p.y, p.z]));
    expect(getBoundsFromStationCoords(flat)).toEqual(getBounds(pts));
  });

  it('handles a single station', () => {
    expect(getBoundsFromStationCoords(new Float64Array([5, -3, 2]))).toEqual(getBounds([coord(5, -3, 2)]));
  });
});

// ---------------------------------------------------------------------------
// calculatePosition
// ---------------------------------------------------------------------------

describe('calculatePosition', () => {
  it('north at 0° moves in +Y', () => {
    const pos = calculatePosition(coord(0, 0, 0), 0, 10, 0);
    expect(pos.x).toBeCloseTo(0, 5);
    expect(pos.y).toBeCloseTo(10, 5);
    expect(pos.z).toBe(0);
  });

  it('east at 90° moves in +X', () => {
    const pos = calculatePosition(coord(0, 0, 0), 90, 10, 0);
    expect(pos.x).toBeCloseTo(10, 5);
    expect(pos.y).toBeCloseTo(0, 5);
  });

  it('applies depth change to Z', () => {
    const pos = calculatePosition(coord(0, 0, 5), 0, 10, 3);
    expect(pos.z).toBe(8);
  });

  it('starts from arbitrary position', () => {
    const pos = calculatePosition(coord(100, 200, 50), 0, 5, -2);
    expect(pos.x).toBeCloseTo(100, 5);
    expect(pos.y).toBeCloseTo(205, 5);
    expect(pos.z).toBe(48);
  });
});

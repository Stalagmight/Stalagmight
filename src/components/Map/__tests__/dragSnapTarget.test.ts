/**
 * Snap-to-station for the map's move drags: the scan never offers a station of
 * a hidden Section's line (#327), nor keeps a held target whose line was hidden.
 */
import { describe, expect, it } from 'vitest';
import { heldSnapStation, nearestSnapStation } from '../dragSnapTarget';
import { emptySurveyData, lazyStationArray } from '../../../types/survey-data';

const st = (line_id: number, station_index: number, x: number, y: number) => ({
  station_ref: { line_id, station_index },
  coordinates: { x, y, z: 0 },
});

// Screen = world here: the projection is the identity.
const toScreen = (s: { coordinates: { x: number; y: number } }) => ({
  x: s.coordinates.x,
  y: s.coordinates.y,
});
const none = new Set<number>();
const noSkip = () => false;

describe('nearestSnapStation', () => {
  const stations = [st(1, 0, 0, 0), st(1, 1, 10, 0), st(2, 0, 4, 0), st(3, 0, 6, 0)];

  it('picks the nearest station within the threshold', () => {
    expect(nearestSnapStation(stations, toScreen, { x: 5, y: 0 }, 3, none, noSkip)).toEqual({
      line_id: 2,
      station_index: 0,
    });
  });

  it('returns null when nothing is within the threshold', () => {
    expect(nearestSnapStation(stations, toScreen, { x: 50, y: 50 }, 3, none, noSkip)).toBeNull();
  });

  it('never snaps onto a station of a hidden line, even the nearest one', () => {
    // Line 2's station is the nearest; with line 2 hidden the next one wins.
    expect(nearestSnapStation(stations, toScreen, { x: 4.5, y: 0 }, 3, new Set([2]), noSkip)).toEqual({
      line_id: 3,
      station_index: 0,
    });
    // Every candidate in reach hidden: no snap at all.
    expect(nearestSnapStation(stations, toScreen, { x: 4.5, y: 0 }, 3, new Set([2, 3]), noSkip)).toBeNull();
  });

  it('skips the stations the drag names as its own', () => {
    const ownLine = (s: { station_ref: { line_id: number } }) => s.station_ref.line_id === 2;
    expect(nearestSnapStation(stations, toScreen, { x: 4, y: 0 }, 3, none, ownLine)).toEqual({
      line_id: 3,
      station_index: 0,
    });
  });

  it('scans lazyStationArray via SoA typed arrays with 0 materializations and populates coordinates before skip()', () => {
    const data = emptySurveyData();
    data.stationCount = 4;
    data.stationLineIds = new Uint32Array([1, 1, 2, 3]);
    data.stationIndices = new Uint32Array([0, 1, 0, 0]);
    data.stationCoords = new Float64Array([
      0, 0, 5,
      10, 0, 15,
      4, 0, 25,
      6, 0, 35,
    ]);
    data.stationFlags = new Uint8Array(4);
    data.stationIds = new Uint32Array([1, 2, 3, 4]);

    let materializations = 0;
    const origGet = data.stationGps.get.bind(data.stationGps);
    data.stationGps.get = ((key: number) => {
      materializations++;
      return origGet(key);
    }) as typeof data.stationGps.get;

    const lazy = lazyStationArray(data);

    // Closest station within threshold
    expect(nearestSnapStation(lazy, toScreen, { x: 5, y: 0 }, 3, none, noSkip)).toEqual({
      line_id: 2,
      station_index: 0,
    });
    // Hidden line respected
    expect(nearestSnapStation(lazy, toScreen, { x: 4.5, y: 0 }, 3, new Set([2]), noSkip)).toEqual({
      line_id: 3,
      station_index: 0,
    });
    // skip() reading coordinates.z receives the current station's populated coordinates
    const skipDepth25 = (s: { coordinates: { z: number } }) => s.coordinates.z === 25;
    expect(nearestSnapStation(lazy, toScreen, { x: 4.5, y: 0 }, 3, none, skipDepth25)).toEqual({
      line_id: 3,
      station_index: 0,
    });
    // Zero Station objects materialized across all scans
    expect(materializations).toBe(0);
  });
});

describe('heldSnapStation', () => {
  const stations = [st(1, 0, 0, 0), st(2, 3, 4, 0)];

  it('finds the held target while its line is drawn', () => {
    expect(heldSnapStation(stations, { line_id: 2, station_index: 3 }, none)).toBe(stations[1]);
  });

  it('drops a held target whose line is hidden now', () => {
    expect(heldSnapStation(stations, { line_id: 2, station_index: 3 }, new Set([2]))).toBeUndefined();
  });

  it('drops a held target that no longer exists', () => {
    expect(heldSnapStation(stations, { line_id: 2, station_index: 9 }, none)).toBeUndefined();
  });
});

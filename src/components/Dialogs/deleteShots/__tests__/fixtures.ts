/**
 * A synthetic survey for the Delete Shot(s) tests: Main Line `M0..M6` running
 * east in 10 m shots, North branch leaving it at M3 and Far at M4. The names
 * differ from the indices, so a label built from the handles never passes.
 */
import type { DeleteOutcome } from '../../../../types/commands';
import type { StationRef } from '../../../../types/project';

export const MAIN = 3;
export const NORTH = 8;
export const FAR = 9;

export const ref = (line_id: number, station_index: number): StationRef => ({ line_id, station_index });

export const outcome = (over: Partial<DeleteOutcome> = {}): DeleteOutcome => ({
  removed_stations: [],
  moves: [],
  depth_changes: [],
  removed_merges: [],
  removed_closures: [],
  closures_across_one_shot: [],
  closure_to_merge: [],
  removed_datums: [],
  removed_comments: [],
  ...over,
});

/** What the backend answers for the shot M2 -> M3 (index 2). */
export const SHIFT = outcome({
  removed_stations: [ref(MAIN, 3)],
  moves: [
    {
      east_m: -10,
      north_m: 0,
      stations: [
        { line_id: MAIN, first: 4, last: 6 },
        { line_id: FAR, first: 0, last: 1 },
      ],
    },
  ],
  removed_merges: [{ station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }],
});
export const SPLIT = outcome();

export const shot = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  azimuth_in: 90,
  azimuth_out: 90,
  length: 10,
  depth_in: 5,
  depth_out: 5,
  kind: 'Normal',
  ...over,
});

/** Node ids: a branch's station 0 is the station of Main Line it starts at. */
const station = (id: number, line_id: number, index: number, name: string, x: number, y: number) => ({
  id,
  station_ref: ref(line_id, index),
  name,
  coordinates: { x, y, z: 5 },
  merged_with: [],
});

export const LINES = [
  { id: MAIN, name: 'Main Line', color: '#3b82f6', shots: [30, 31, 32, 33, 34, 35].map((id) => shot(id)) },
  { id: NORTH, name: 'North branch', color: '#f97316', shots: [shot(80), shot(81)] },
  { id: FAR, name: 'Far', color: '#22c55e', shots: [shot(90)] },
];

export const STATIONS = [
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => station(100 + i, MAIN, i, `M${i}`, i * 10, i % 2)),
  station(103, NORTH, 0, 'M3', 30, 1),
  station(201, NORTH, 1, 'N1', 30, 11),
  station(202, NORTH, 2, 'N2', 30, 21),
  station(104, FAR, 0, 'M4', 40, 0),
  station(301, FAR, 1, 'F1', 40, -10),
];

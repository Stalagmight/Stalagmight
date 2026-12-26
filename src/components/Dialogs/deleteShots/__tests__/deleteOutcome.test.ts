/** The rows under each delete choice: the same rows for both, read from the
 *  backend's outcomes, in words that say what stays, moves, goes and by how
 *  much. */
import { describe, expect, it } from 'vitest';
import i18n from '../../../../i18n';
import { formatShortLength } from '../../../../i18n/format';
import { identityLabels } from '../../../../utils/stationIdentity';
import { proseToPlain } from '../../../../utils/prose';
import {
  deletesOnlyTheShot,
  directionOf,
  outcomeRows,
  type DeleteChoice,
  type DeleteOutcomes,
  type DeleteTarget,
} from '../deleteOutcome';
import { FAR, LINES, MAIN, NORTH, SHIFT, SPLIT, STATIONS, outcome, ref, shot } from './fixtures';

const words = {
  t: i18n.t,
  labels: identityLabels({ stations: STATIONS as never, lines: LINES }),
  metres: (value: number) => formatShortLength(value, 1),
};
const TARGET: DeleteTarget = { lineId: MAIN, start: 2, end: 2, total: 6 };

const read = (outcomes: DeleteOutcomes, choice: DeleteChoice, target = TARGET) =>
  outcomeRows(words, target, outcomes, choice, { label: 'Lines', value: 'what is left' }).map((r) => [
    r.label,
    proseToPlain(r.value),
    r.changes,
  ]);

describe('outcomeRows', () => {
  it('says what each choice does to the later stations, the branches and the line, in the same order', () => {
    const outcomes = { shift: SHIFT, split: SPLIT };
    expect(read(outcomes, 'split')).toEqual([
      ['Stations M3 to M6', 'Stay where they are', false],
      ['Far', 'Stays where it is', false],
      ['North branch', 'Stays connected at M3', false],
      ['Lines', 'what is left', false],
    ]);
    expect(read(outcomes, 'shift')).toEqual([
      ['Stations M4 to M6', 'Move 10.0 m west', true],
      ['Far', 'Moves 10.0 m west', true],
      ['North branch', 'No longer connected at M3', true],
      ['Lines', 'what is left', false],
    ]);
  });

  it('reads the move off the outcome: with the datum past the shot the earlier stations move', () => {
    const shift = outcome({ moves: [{ east_m: 10, north_m: 0, stations: [{ line_id: MAIN, first: 0, last: 2 }] }] });
    expect(read({ shift, split: SPLIT }, 'shift').slice(0, 2)).toEqual([
      ['Stations M0 to M2', 'Move 10.0 m east', true],
      ['Stations M4 to M6', 'Stay where they are', false],
    ]);
    // The split lists the same rows, so the two compare.
    expect(read({ shift, split: SPLIT }, 'split').slice(0, 2)).toEqual([
      ['Stations M0 to M2', 'Stay where they are', false],
      ['Stations M3 to M6', 'Stay where they are', false],
    ]);
  });

  it('never rounds a short move to nothing', () => {
    const shift = outcome({ moves: [{ east_m: 0, north_m: -0.04, stations: [{ line_id: MAIN, first: 4, last: 6 }] }] });
    expect(read({ shift }, 'shift')[0]).toEqual(['Stations M4 to M6', 'Move 0.04 m south', true]);
  });

  it('says how far at most when stations move by different vectors', () => {
    const shift = outcome({
      moves: [
        { east_m: 1, north_m: 0, stations: [{ line_id: MAIN, first: 4, last: 4 }] },
        { east_m: 0, north_m: 3, stations: [{ line_id: MAIN, first: 5, last: 6 }] },
      ],
    });
    expect(read({ shift }, 'shift')[0]).toEqual(['Stations M4 to M6', 'Move by up to 3.0 m', true]);
  });

  it('names a loop closure by its stations and says what becomes of it in each choice', () => {
    const pair = { station_a: ref(MAIN, 1), station_b: ref(FAR, 1) };
    const outcomes = {
      shift: outcome({ closures_across_one_shot: [{ ...pair, closure_id: 7n }] }),
      split: outcome({ closure_to_merge: [pair] }),
    };
    const label = 'Loop closure Main Line / M1 to Far / F1';
    expect(read(outcomes, 'shift')).toContainEqual([label, 'Removed: it would span a single shot', true]);
    expect(read(outcomes, 'split')).toContainEqual([label, 'Becomes a junction', true]);
    const removed = { shift: outcome({ removed_closures: [{ ...pair, closure_id: 7n }] }), split: SPLIT };
    expect(read(removed, 'shift')).toContainEqual([label, 'Removed', true]);
    expect(read(removed, 'split')).toContainEqual([label, 'Stays', false]);
  });

  it('names the zero datums and comments that go, per choice', () => {
    const outcomes = {
      shift: outcome({ removed_datums: [ref(MAIN, 3)], removed_comments: [ref(MAIN, 2), ref(MAIN, 3)] }),
      split: outcome({ removed_comments: [ref(MAIN, 2)] }),
    };
    expect(read(outcomes, 'split').slice(1, 4)).toEqual([
      ['Zero datum on M3', 'Stays', false],
      ['Comment on M2', 'Removed', true],
      ['Comment on M3', 'Stays', false],
    ]);
    expect(read(outcomes, 'shift').slice(1, 4).every(([, value]) => value === 'Removed')).toBe(true);
  });

  it('sums up a long list, counting what this choice changes', () => {
    const comments = [1, 2, 3, 4, 5, 6].map((i) => ref(MAIN, i));
    const outcomes = { shift: outcome({ removed_comments: comments }), split: outcome({ removed_comments: comments.slice(0, 5) }) };
    const rows = (choice: DeleteChoice) => read(outcomes, choice).filter(([label]) => /comment/i.test(String(label)));
    expect(rows('shift')).toHaveLength(4);
    expect(rows('shift')[3]).toEqual(['3 more comments', '3 removed', true]);
    expect(rows('split')[3]).toEqual(['3 more comments', '2 removed', true]);
  });

  it('gives a depth that changes, unless it reads the same', () => {
    const at = (from_m: number, to_m: number) => outcome({ depth_changes: [{ station: ref(MAIN, 2), from_m, to_m }] });
    expect(read({ shift: at(5, 6.5), split: SPLIT }, 'shift')).toContainEqual(['Depth at M2', 'Changes from 5.0 to 6.5 m', true]);
    expect(read({ shift: at(5, 6.5), split: SPLIT }, 'split')).toContainEqual(['Depth at M2', 'Stays 5.0 m', false]);
    // Another line's station is named with its line.
    const far = outcome({ depth_changes: [{ station: ref(FAR, 1), from_m: 5, to_m: 6 }] });
    expect(read({ shift: far }, 'shift')).toContainEqual(['Depth at Far / F1', 'Changes from 5.0 to 6.0 m', true]);
    expect(read({ shift: at(5, 5.01) }, 'shift').some(([label]) => String(label).startsWith('Depth'))).toBe(false);
  });

  it('says what the choice does to station names on its own', () => {
    const identities = { lettered: [], restored: [], unarchived: [], hidden: [{ id: 5, name: 'A5', home_line: MAIN, comment: 'Sump' }] };
    const outcomes = { shift: SPLIT, split: outcome({ identities }) };
    expect(read(outcomes, 'split')).toContainEqual([
      'Station names',
      'Main Line / A5\'s comment ("Sump") is hidden: Undo brings it back.',
      true,
    ]);
    expect(read(outcomes, 'shift')).toContainEqual(['Station names', 'Stay as they are', false]);
  });

  it('an end of the line says what is left, on the side it is on', () => {
    const shift = outcome({ removed_stations: [ref(MAIN, 0)] });
    expect(read({ shift }, 'shift', { ...TARGET, start: 0, end: 0 })[0]).toEqual(['Stations M1 to M6', 'Stay where they are', false]);
    expect(read({ shift }, 'shift', { ...TARGET, start: 5, end: 5 })[0]).toEqual(['Stations M0 to M5', 'Stay where they are', false]);
    expect(read({ shift }, 'shift', { ...TARGET, start: 1, end: 5 })[0]).toEqual(['Stations M0 to M1', 'Stay where they are', false]);
  });

  it('gives nothing for a choice the backend did not answer', () => {
    expect(read({ split: SPLIT }, 'shift')).toEqual([]);
  });
});

describe('directionOf', () => {
  it.each([
    [1, 0, 'east'],
    [1, 1, 'northEast'],
    [0, 1, 'north'],
    [-1, 0, 'west'],
    [-1, -0.01, 'west'],
    [-1, -1, 'southWest'],
    [0, -1, 'south'],
    [1, -1, 'southEast'],
  ])('(%d, %d) is %s', (east_m, north_m, direction) => {
    expect(directionOf({ east_m, north_m })).toBe(direction);
  });
});

describe('deletesOnlyTheShot', () => {
  const zero = shot(1, { length: 0 }) as { length: number; depth_in: number; depth_out: number };

  it('holds for an exact zero whose station carries nothing', () => {
    expect(deletesOnlyTheShot(zero, outcome({ removed_stations: [ref(MAIN, 3)] }))).toBe(true);
  });

  it('never holds for a short tie, a depth change, or a gap that cannot close', () => {
    expect(deletesOnlyTheShot({ ...zero, length: 0.001 }, outcome())).toBe(false);
    expect(deletesOnlyTheShot({ ...zero, depth_out: 5.1 }, outcome())).toBe(false);
    expect(deletesOnlyTheShot(zero, undefined)).toBe(false);
  });

  it.each<[string, Parameters<typeof outcome>[0]]>([
    ['a move', { moves: [{ east_m: 1, north_m: 0, stations: [] }] }],
    ['a depth', { depth_changes: [{ station: ref(MAIN, 2), from_m: 1, to_m: 2 }] }],
    ['a connection', { removed_merges: [{ station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }] }],
    ['a closure', { removed_closures: [{ closure_id: 1n, station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }] }],
    ['a closure across one shot', { closures_across_one_shot: [{ closure_id: 1n, station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }] }],
    ['a closure joined', { closure_to_merge: [{ station_a: ref(MAIN, 3), station_b: ref(NORTH, 0) }] }],
    ['a zero datum', { removed_datums: [ref(MAIN, 3)] }],
    ['a comment', { removed_comments: [ref(MAIN, 3)] }],
    ['a name', { identities: { lettered: [], restored: [], unarchived: [], hidden: [] } }],
  ])('does not hold when the station takes %s with it', (_, over) => {
    expect(deletesOnlyTheShot(zero, outcome(over))).toBe(false);
  });
});

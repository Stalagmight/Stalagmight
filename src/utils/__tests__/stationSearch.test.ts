/**
 * Finding a station by what a diver types (#920): "23:12", a station name, a
 * line name, a Station ID. The New Line form lists the matches, and takes
 * `exact` without a pick from the list, so a wrong `exact` joins a line to the
 * wrong station.
 */
import { describe, expect, it } from 'vitest';
import '../../i18n';
import { surveyDataFromLegacy } from '../../types/survey-data';
import { LINES, STATIONS } from '../../components/DataWorkspace/__tests__/dataFixtures';
import { makeData, type LineSeed } from '../../components/DataWorkspace/model/__tests__/fixtures';
import { searchStations, stationById, stationByRef, stationIndexOf } from '../stationSearch';

const traverses: LineSeed[] = [2, 12, 21, 23].map((n) => ({
  id: n,
  name: `Traverse ${String(n).padStart(2, '0')}`,
  shots: Array.from({ length: 14 }, () => ({ length: 5 })),
}));
const data = makeData(traverses);
const index = stationIndexOf(data);
const find = (text: string, limit = 50) => searchStations(index, text, limit);
const names = (text: string, limit = 50) => find(text, limit).entries.map((s) => `${s.lineId}:${s.name}`);

describe('searchStations', () => {
  it('reads "23:1" as station 1 of line 23, then its stations that start with 1', () => {
    expect(names('23:1', 6)).toEqual(['23:1', '23:10', '23:11', '23:12', '23:13', '23:14']);
    expect(find('23:1').entries.every((s) => s.lineId === 23)).toBe(true);
  });

  it.each(['23:12', '23 12', '23/12', 'Traverse 23 / 12', 'traverse 23:12', ' 23 : 12 '])(
    'takes %j as one station outright',
    (text) => {
      expect(find(text).exact).toMatchObject({ lineId: 23, name: '12', ref: { line_id: 23, station_index: 12 } });
      expect(names(text)[0]).toBe('23:12');
    },
  );

  it('lists a station name on every line, and takes none of them for granted', () => {
    const found = find('12');
    expect(found.entries.slice(0, 4).map((s) => `${s.lineId}:${s.name}`)).toEqual(
      // The line called 12 has no whole-name match; station 12 of each comes first.
      ['2:12', '12:12', '21:12', '23:12'],
    );
    expect(found.exact).toBeNull();
  });

  it('lists a line along its stations when only the line is typed', () => {
    expect(names('traverse 21', 3)).toEqual(['21:0', '21:1', '21:2']);
    expect(find('traverse 21').exact).toBeNull();
  });

  it('lists partial line matches without silently joining the wrong traverse', () => {
    const partial = stationIndexOf(makeData(traverses.slice(0, 3)));
    // Typing 2 for Traverse 02 puts Traverse 21 first by prefix.
    const found = searchStations(partial, '2:1', 10);
    expect(found.entries[0]?.lineId).toBe(21);
    expect(found.exact).toBeNull();
    expect(find('02:1').exact?.lineId).toBe(2);
    expect(find('3:1').exact).toBeNull(); // only a substring of 23
  });

  it('prefers the line whose word it is over one that only contains it', () => {
    const own = stationIndexOf(makeData([
      { id: 1, name: 'Side 123', shots: [{ length: 5 }] },
      { id: 2, name: 'Side 23', shots: [{ length: 5 }] },
    ]));
    const found = searchStations(own, '23:1', 10);
    expect(found.entries.map((s) => s.lineId)).toEqual([2, 1]);
    expect(found.exact?.lineId).toBe(2);
  });

  it('reads a separator as the end of the line name', () => {
    // Without one, "23 1" could also be a line with both numbers in its name.
    expect(names('23:')).toEqual(traverses[3]!.shots.map((_, i) => `23:${i}`).concat('23:14'));
    expect(names(':12')).toEqual(['2:12', '12:12', '21:12', '23:12']);
  });

  it('still finds a station whose own name holds a separator', () => {
    const own = stationIndexOf(makeData([{ id: 1, name: 'Main', shots: [{ length: 5 }], stationNames: { 1: 'A/7' } } as LineSeed]));
    expect(searchStations(own, 'A/7', 5).exact?.name).toBe('A/7');
    expect(searchStations(own, 'main / a/7', 5).exact?.name).toBe('A/7');
  });

  it('takes a pasted block for no name, without ranking every way to read it', () => {
    expect(find(Array.from({ length: 25 }, () => '23').join(' ')).total).toBe(0);
    expect(find(`23${':'.repeat(500)}`).total).toBe(0);
    // A long line name with its station is still read.
    const own = stationIndexOf(makeData([{ id: 1, name: 'a b c d e f g h i j', shots: [{ length: 5 }] }]));
    expect(searchStations(own, 'a b c d e f g h i j / 1', 5).exact?.name).toBe('1');
  });

  it('counts what the limit leaves out', () => {
    const found = find('23:1', 2);
    expect(found.entries).toHaveLength(2);
    expect(found.total).toBe(6);
  });

  it('finds nothing for an empty or unknown text', () => {
    for (const text of ['', '   ', ':', 'gallery', '23:99', '#', '#x']) {
      expect(find(text)).toEqual({ entries: [], total: 0, exact: null });
    }
  });

  it('finds a station by its Station ID, the exact one first', () => {
    const id = index.stations.find((s) => s.entry.lineId === 12 && s.entry.name === '3')!.entry.id;
    const found = find(`#${id}`);
    expect(found.exact).toMatchObject({ lineId: 12, name: '3', id });
    expect(found.entries[0]).toBe(found.exact);
    expect(found.entries.every((s) => String(s.id).startsWith(String(id)))).toBe(true);
  });
});

describe('stationIndexOf', () => {
  const survey = surveyDataFromLegacy(LINES, STATIONS);
  const stations = stationIndexOf(survey, LINES);

  it('lists a junction and a loop end once, on the line the station belongs to', () => {
    const listed = stations.stations.map((s) => `${s.entry.lineId}:${s.entry.name}`);
    expect(listed.filter((s) => s === '1:2')).toHaveLength(1);
    expect(listed).not.toContain('2:2 (Main)');
    // Branch B's own stations, without its shared first one.
    expect(listed.filter((s) => s.startsWith('2:'))).toEqual(['2:1', '2:2']);
    expect(listed.filter((s) => s === '1:4')).toHaveLength(1);
    expect(listed.filter((s) => s.startsWith('3:'))).toEqual(['3:0', '3:1', '3:2']);
  });

  it('finds a shared station under every line through it', () => {
    const found = searchStations(stations, 'branch b', 10).entries.map((s) => `${s.lineId}:${s.name}`);
    expect(found).toEqual(['1:2', '2:1', '2:2']);
  });

  it('gives the depth the table shows and is built once', () => {
    expect(stations.byId.get(14)).toMatchObject({ name: '4', depth: 2 });
    expect(stationIndexOf(survey, LINES)).toBe(stations);
  });

  it('resolves any StationRef to its physical node, keeping loop-closure ends distinct from their kept end', () => {
    expect(stationByRef(stations, { line_id: 1, station_index: 2 })).toMatchObject({ id: 12, lineId: 1, name: '2' });
    // Branch B station 0 is a foreign slot sharing the same physical node as Main / 2 (#12).
    expect(stationByRef(stations, { line_id: 2, station_index: 0 })).toMatchObject({
      id: 12,
      ref: { line_id: 1, station_index: 2 },
      lineId: 1,
      name: '2',
    });
    // Loop-closure end 3:3 displays Main / 4 (#14) but is a separate physical node (#33 at depth 4.5).
    const loopEnd = stationByRef(stations, { line_id: 3, station_index: 3 });
    expect(loopEnd).toMatchObject({
      id: 33,
      shownId: 14,
      loopEndLineName: 'Downstream sump 1A',
      ref: { line_id: 3, station_index: 3 },
      lineId: 1,
      lineName: 'Main',
      name: '4',
      depth: 4.5,
    });
    expect(stationById(stations, 33)).toBe(loopEnd);
    expect(stationById(stations, 14)).toMatchObject({ id: 14, ref: { line_id: 1, station_index: 4 }, depth: 2 });
    expect(stationByRef(stations, { line_id: 999, station_index: 0 })).toBeUndefined();
  });
});

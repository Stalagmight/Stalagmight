import { describe, expect, it } from 'vitest';
import { buildDataRows, heldRowId, indexViewRows, lineRunPosition, shotRowKey, stationRowKey } from '../rows';
import { makeData } from '../../__tests__/dataFixtures';
import { shotMaterialization } from '../../../../types/survey-data';

describe('buildDataRows', () => {
  it('interleaves station 0, shot 1, station 1, ... per line in declaration order', () => {
    const rows = buildDataRows(makeData(), { showLineHeaders: false });
    expect(rows.slice(0, 9).map((r) => r.key)).toEqual([
      'st:1:0',
      'sh:1:101',
      'st:1:1',
      'sh:1:102',
      'st:1:2',
      'sh:1:103',
      'st:1:3',
      'sh:1:104',
      'st:1:4',
    ]);
    expect(rows[9]!.key).toBe('st:2:0');
    // 3 lines: 5 + 3 + 4 stations, 4 + 2 + 3 shots
    expect(rows).toHaveLength(21);
    expect(rows.map((r) => r.order)).toEqual(rows.map((_, i) => i));
  });

  it('adds a header row per line when enabled', () => {
    const rows = buildDataRows(makeData(), { showLineHeaders: true });
    expect(rows.filter((r) => r.kind === 'line').map((r) => r.key)).toEqual(['sec:1', 'sec:2', 'sec:3']);
    expect(rows[0]!.key).toBe('sec:1');
    expect(rows[1]!.key).toBe('st:1:0');
    expect(rows).toHaveLength(24);
  });

  it('carries the global indices, positions and line order', () => {
    const data = makeData();
    const rows = buildDataRows(data, { showLineHeaders: false });
    const shot = rows.find((r) => r.key === shotRowKey(2, 202));
    expect(shot).toMatchObject({ kind: 'shot', lineId: 2, lineOrder: 1, shotIndex: 1, position: 2, shotId: 202 });
    if (shot?.kind !== 'shot') throw new Error('shot row');
    expect(data.shotIds[shot.g]).toBe(202);
    const station = rows.find((r) => r.key === stationRowKey(3, 2));
    if (station?.kind !== 'station') throw new Error('station row');
    expect(data.stationLineIds[station.g]).toBe(3);
    expect(data.stationIndices[station.g]).toBe(2);
  });

  it('never materializes Shot objects', () => {
    const before = shotMaterialization.count;
    buildDataRows(makeData(), { showLineHeaders: true });
    expect(shotMaterialization.count).toBe(before);
  });

  it('a held paste calls a station by its Station ID, not by its place, and a shot by its key', () => {
    const data = makeData();
    const main = (d: typeof data) => buildDataRows(d, { showLineHeaders: false }).filter((r) => r.lineId === 1).map((r) => heldRowId(d, r));
    expect(main(data).slice(0, 4)).toEqual(['st:1:id10', 'sh:1:101', 'st:1:id11', 'sh:1:102']);
    // A line that comes back to its own first station shows it twice.
    const looped = { ...data, stationIds: Uint32Array.from(data.stationIds, (id) => (id === 14 ? 10 : id)) };
    expect(main(looped).filter((id) => id.startsWith('st:1:id10'))).toEqual(['st:1:id10', 'st:1:id10#2']);
  });

  it('positions rows inside their line run', () => {
    const rows = buildDataRows(makeData(), { showLineHeaders: true });
    const st = rows.find((r) => r.key === 'st:1:2');
    const sh = rows.find((r) => r.key === 'sh:1:103');
    if (st?.kind !== 'station' || sh?.kind !== 'shot') throw new Error('rows');
    expect(lineRunPosition(st)).toBe(4);
    expect(lineRunPosition(sh)).toBe(5);
  });
});

it('tracks displayed keys and order while ignoring staged append rows and value edits', () => {
  const rows = buildDataRows(makeData(), { showLineHeaders: true });
  const { rowsVersion } = indexViewRows(rows);
  const staged = indexViewRows([rows[0]!, { kind: 'append', slot: 'shot', lineId: 1, step: 1, key: 'draft:shot:1', from: 'A', to: 'B' }, ...rows.slice(1)]);
  expect(staged.rowsVersion).toBe(rowsVersion);
  expect(staged.rowIndexByKey.get(rows[1]!.key)).toBe(2);
  expect(indexViewRows([...rows].reverse()).rowsVersion).not.toBe(rowsVersion);
  const data = makeData();
  data.shotLength[0] = 90;
  expect(indexViewRows(buildDataRows(data, { showLineHeaders: true })).rowsVersion).toBe(rowsVersion);
  data.shotIds[0] = 999;
  expect(indexViewRows(buildDataRows(data, { showLineHeaders: true })).rowsVersion).not.toBe(rowsVersion);
  const mkDraft = (key: string) => ({
    kind: 'draft' as const,
    key,
    lineId: 1,
    lineOrder: 0,
    order: 0,
    draft: { key, lineId: 1, place: { kind: 'end' as const }, data: {}, carry: 'offered' as const, saving: false, origin: null },
    from: 'A',
    to: 'B',
    carriedDepth: null,
    nextDepth: null,
    creditFrom: null,
    first: true,
    follows: null,
  });
  const d1 = indexViewRows([rows[0]!, mkDraft('new:1'), mkDraft('custom-a')]).rowsVersion;
  const d2 = indexViewRows([rows[0]!, mkDraft('custom-a'), mkDraft('new:1')]).rowsVersion;
  const d3 = indexViewRows([rows[0]!, mkDraft('new:1'), mkDraft('custom-b')]).rowsVersion;
  expect(d1).not.toBe(d2);
  expect(d1).not.toBe(d3);
});

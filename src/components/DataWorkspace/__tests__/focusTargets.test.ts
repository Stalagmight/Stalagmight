/**
 * Where a focus request or an app selection for a LINE lands in the Data
 * grid: never on a header the view does not show (a header is never revealed,
 * so such a request would stay pending and block re-anchoring).
 */
import { describe, expect, it } from 'vitest';
import { buildDataRows } from '../model/rows';
import { rowBeforeLost, focusTargetKey, initialActiveCell } from '../DataGrid';
import { columnsInView } from '../gridView';
import { DATA_COLUMNS, DATA_DEFAULT_HIDDEN } from '../columnsMeta';
import { rowKeyForSelection } from '../useDataNavigation';
import type { DataModel } from '../DataModelContext';
import type { DataColumnKey, DataRow, DataView } from '../types';
import { makeCtx } from './dataFixtures';

const ctx = makeCtx();
const all = buildDataRows(ctx.data, { showLineHeaders: true });
const indexOf = (rows: readonly DataRow[]) => new Map(rows.map((r, i) => [r.key, i]));
const model = { rowByKey: new Map(all.map((r) => [r.key, r])) } as unknown as DataModel;
const viewOf = (rows: DataRow[]) => ({ rows }) as unknown as DataView;
const line = { type: 'line' as const, lineId: 2 };

describe('focusTargetKey', () => {
  it('keeps a displayed header and any non-line key', () => {
    expect(focusTargetKey('sec:2', all, indexOf(all))).toBe('sec:2');
    expect(focusTargetKey('st:9:9', all, indexOf(all))).toBe('st:9:9');
  });

  it('falls back to the line first displayed row, in display order', () => {
    const sorted = all.filter((r) => r.kind !== 'line').reverse();
    const expected = sorted.find((r) => r.lineId === 2)!.key;
    expect(focusTargetKey('sec:2', sorted, indexOf(sorted))).toBe(expected);
  });

  it('is null when nothing of the line is displayed', () => {
    const only1 = all.filter((r) => r.lineId === 1);
    expect(focusTargetKey('sec:2', only1, indexOf(only1))).toBeNull();
  });
});

describe('rowBeforeLost', () => {
  // Main without its last shot and station: what undoing an appended shot leaves.
  const left = all.filter((r) => r.key !== 'sh:1:104' && r.key !== 'st:1:4');
  const from = (key: string) => rowBeforeLost(key, all.findIndex((r) => r.key === key), left);

  it('is the shot, or station, above it on the same line', () => {
    expect(left[from('sh:1:104')!]!.key).toBe('sh:1:103');
    expect(left[from('st:1:4')!]!.key).toBe('st:1:3');
  });

  it('is none when the line has no such row above', () => {
    expect(rowBeforeLost('sh:9:1', 5, left)).toBeUndefined();
    expect(rowBeforeLost('sh:1:101', 1, left.slice(1))).toBeUndefined();
    expect(rowBeforeLost('sh:1:104', 5, [])).toBeUndefined();
  });
});

describe('rowKeyForSelection (line)', () => {
  it('maps to the header only when the view shows it', () => {
    expect(rowKeyForSelection(line, model, viewOf(all))).toBe('sec:2');
    const sorted = all.filter((r) => r.kind !== 'line').reverse();
    expect(rowKeyForSelection(line, model, viewOf(sorted))).toBe(sorted.find((r) => r.lineId === 2)!.key);
  });

  it('falls back to station 0 (revealable) when nothing of the line is displayed', () => {
    expect(rowKeyForSelection(line, model, viewOf(all.filter((r) => r.lineId === 1)))).toBe('st:2:0');
  });

  it('without a view keeps the model rule', () => {
    expect(rowKeyForSelection(line, model)).toBe('sec:2');
    expect(rowKeyForSelection(line, { rowByKey: new Map() } as unknown as DataModel)).toBe('st:2:0');
  });
});

describe('initialActiveCell', () => {
  const shown = DATA_COLUMNS.filter((c) => !DATA_DEFAULT_HIDDEN.includes(c.key));
  const columns = (...keys: DataColumnKey[]) => keys.map((k) => DATA_COLUMNS.find((c) => c.key === k)!);
  const kindAt = (start: ReturnType<typeof initialActiveCell>, rows: readonly DataRow[] = all) => rows[start!.row]!.kind;

  it('starts on the first shot, in the leading column: Length, not the distant Comment', () => {
    const start = initialActiveCell(all, shown);
    expect(start).toEqual({ row: 2, colKey: 'length' });
    expect(kindAt(start)).toBe('shot');
  });

  it('keeps the first station when Name leads', () => {
    const start = initialActiveCell(all, columns('name', 'length', 'comment'));
    expect(start).toEqual({ row: 1, colKey: 'name' });
    expect(kindAt(start)).toBe('station');
  });

  it('a column that applies to both starts on the first station', () => {
    expect(initialActiveCell(all, columns('comment', 'length'))).toEqual({ row: 1, colKey: 'comment' });
  });

  it('stations only, with Comment out of view: the first cell, blank and in view', () => {
    const stations = all.filter((r) => r.kind === 'station');
    expect(initialActiveCell(stations, columns('length', 'azimuth'))).toEqual({ row: 0, colKey: 'length' });
    // In view, Comment is the one that takes a value.
    expect(initialActiveCell(stations, columns('length', 'azimuth', 'comment'))).toEqual({ row: 0, colKey: 'comment' });
  });

  it('looks no further than the first page: never a scroll past the stations to a shot below', () => {
    const sorted = [...all.filter((r) => r.kind === 'station'), ...all.filter((r) => r.kind === 'shot')];
    expect(initialActiveCell(sorted, columns('length', 'comment'), 4)).toEqual({ row: 0, colKey: 'comment' });
    expect(initialActiveCell(sorted, columns('length'), 4)).toEqual({ row: 0, colKey: 'length' });
  });

  it('null when there is no entity row', () => {
    expect(initialActiveCell(all.filter((r) => r.kind === 'line'), DATA_COLUMNS)).toBeNull();
  });
});

describe('columnsInView', () => {
  const columns = [{ key: 'a', w: 92 }, { key: 'b', w: 63 }, { key: 'c', w: 100 }, { key: 'd', w: 280 }];
  const inView = (room: number, left: number) => columnsInView(columns, (c) => c.w, room, left).map((c) => c.key);

  it('is the columns whole on screen, with the grid scrolled to a position', () => {
    expect(inView(Infinity, 0)).toEqual(['a', 'b', 'c', 'd']);
    expect(inView(255, 0)).toEqual(['a', 'b', 'c']);
    expect(inView(254, 0)).toEqual(['a', 'b']);
    expect(inView(300, 92)).toEqual(['b', 'c']);
    expect(inView(300, 93)).toEqual(['c']);
  });

  it('is the first column when none fits', () => {
    expect(inView(50, 0)).toEqual(['a']);
  });
});

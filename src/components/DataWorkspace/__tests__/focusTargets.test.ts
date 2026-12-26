/**
 * Where a focus request or an app selection for a LINE lands in the Data
 * grid: never on a header the view does not show (a header is never revealed,
 * so such a request would stay pending and block re-anchoring).
 */
import { describe, expect, it } from 'vitest';
import { buildDataRows } from '../model/rows';
import { focusTargetKey, initialActiveCell, rowBeforeLost } from '../DataGrid';
import { DATA_COLUMNS, DATA_DEFAULT_HIDDEN } from '../columnsMeta';
import { rowKeyForSelection } from '../useDataNavigation';
import type { DataModel } from '../DataModelContext';
import type { DataRow, DataView } from '../types';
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
  it('starts on the first entity row, in the first shown column that applies to it', () => {
    const start = initialActiveCell(all, DATA_COLUMNS, DATA_DEFAULT_HIDDEN);
    expect(start).not.toBeNull();
    const row = all[start!.row]!;
    expect(row.kind).toBe('station');
    // A station row skips the shot-only Length and lands on the first shown
    // column that applies to it: Comment (Depth is hidden by default), never
    // a blank cell.
    expect(start!.colKey).toBe('comment');
    // With Depth shown, Depth.
    expect(initialActiveCell(all, DATA_COLUMNS, DATA_DEFAULT_HIDDEN.filter((k) => k !== 'depth'))!.colKey).toBe('depth');
  });

  it('a shots-only view starts on Length', () => {
    const shots = all.filter((r) => r.kind === 'shot');
    expect(initialActiveCell(shots, DATA_COLUMNS, DATA_DEFAULT_HIDDEN)?.colKey).toBe('length');
  });

  it('no shown column applies to the first row: the first shot instead, never a blank cell', () => {
    const start = initialActiveCell(all, DATA_COLUMNS, [...DATA_DEFAULT_HIDDEN, 'comment']);
    expect(all[start!.row]!.kind).toBe('shot');
    expect(start!.colKey).toBe('length');
  });

  it('null when there is no entity row', () => {
    expect(initialActiveCell(all.filter((r) => r.kind === 'line'), DATA_COLUMNS, [])).toBeNull();
  });
});

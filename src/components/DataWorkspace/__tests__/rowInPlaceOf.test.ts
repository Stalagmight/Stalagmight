import { describe, expect, it } from 'vitest';
import { rowInPlaceOf } from '../DataGrid';
import type { DataRow } from '../types';

const row = (key: string, lineId: number) => ({ key, lineId }) as DataRow;
// Line 1's rows, then line 2's.
const rows = [row('sec:1', 1), row('st:1:0', 1), row('sh:1:11', 1), row('st:1:1', 1), row('sec:2', 2), row('st:2:0', 2)];

describe('rowInPlaceOf', () => {
  it('is the row that moved up into the place: the next shot', () => {
    expect(rowInPlaceOf(rows, 2, 1)).toBe(2);
  });

  it("is the line's last row when its end went, or its rest became another line", () => {
    expect(rowInPlaceOf(rows, 4, 1)).toBe(3);
  });

  it('is what follows when the whole line went', () => {
    expect(rowInPlaceOf(rows, 4, 9)).toBe(4);
  });

  it('stays inside the table', () => {
    expect(rowInPlaceOf(rows, 40, 2)).toBe(5);
    expect(rowInPlaceOf([], 3, 1)).toBeNull();
  });
});

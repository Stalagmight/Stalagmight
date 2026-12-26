import { describe, expect, it } from 'vitest';
import { deleteActionFor } from '../gridDelete';

const base = { colCount: 4, rowsPicked: false, bandsOnly: false, rowDelete: { asks: true } };
const rect = (c0: number, c1: number) => ({ r0: 2, r1: 3, c0, c1 });

describe('deleteActionFor', () => {
  it('deletes whole rows however they were picked', () => {
    expect(deleteActionFor({ ...base, rect: rect(0, 3) })).toBe('rows');
    expect(deleteActionFor({ ...base, rect: rect(0, 3), rowsPicked: true })).toBe('rows');
  });

  it('takes only picked rows for rows where the delete asks nothing', () => {
    expect(deleteActionFor({ ...base, rowDelete: {}, rect: rect(0, 3) })).toBe('cells');
    expect(deleteActionFor({ ...base, rowDelete: {}, rect: rect(0, 3), rowsPicked: true })).toBe('rows');
  });

  it('clears anything narrower than its rows', () => {
    expect(deleteActionFor({ ...base, rect: rect(0, 2) })).toBe('cells');
    expect(deleteActionFor({ ...base, rect: rect(1, 3), rowsPicked: true })).toBe('cells');
  });

  it('with one column shown a cell is a cell, unless its row was picked', () => {
    expect(deleteActionFor({ ...base, colCount: 1, rect: rect(0, 0) })).toBe('cells');
    expect(deleteActionFor({ ...base, colCount: 1, rect: rect(0, 0), rowsPicked: true })).toBe('rows');
  });

  it('takes a header band for its row: it has no cells', () => {
    expect(deleteActionFor({ ...base, rect: rect(1, 1), bandsOnly: true })).toBe('rows');
  });

  it('clears when the host deletes no rows', () => {
    expect(deleteActionFor({ ...base, rowDelete: null, rect: rect(0, 3) })).toBe('cells');
  });
});

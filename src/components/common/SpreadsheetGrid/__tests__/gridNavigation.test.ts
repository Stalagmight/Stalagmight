import { describe, expect, it } from 'vitest';
import {
  dataEdge, dataRegion, enterTarget, insertKey, nextTabRun, rowFollower, tabRunStart, tabWithinRow, type TabRun,
} from '../gridNavigation';

const always = () => true;
const key = (k: string, mods: Partial<Record<'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey', boolean>> = {}) => ({
  key: k, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...mods,
});

describe('enterTarget', () => {
  // Rows alternate station / shot; column 0 applies to shots only.
  const shotOnly = (row: number, col: number) => col !== 0 || row % 2 === 1;

  it('goes to the next row that takes the column, either way', () => {
    expect(enterTarget({ row: 1, colIdx: 0 }, 1, 10, shotOnly, always)).toEqual({ row: 3, colIdx: 0 });
    expect(enterTarget({ row: 3, colIdx: 0 }, -1, 10, shotOnly, always)).toEqual({ row: 1, colIdx: 0 });
    expect(enterTarget({ row: 1, colIdx: 1 }, 1, 10, shotOnly, always)).toEqual({ row: 2, colIdx: 1 });
  });

  it('stays at the end of the run, however many rows follow it', () => {
    expect(enterTarget({ row: 3, colIdx: 0 }, 1, 10, shotOnly, (row) => row < 5)).toBeNull();
    expect(enterTarget({ row: 9, colIdx: 0 }, 1, 10, shotOnly, always)).toBeNull();
  });
});

describe('a Tab run', () => {
  const tab = (run: TabRun | null, from: string, to: string, back = false) => nextTabRun(run, 4, from, 4, to, back);

  it('remembers the cell its first Tab left', () => {
    const run = tab(tab(null, 'len', 'az'), 'az', 'depth');
    expect(tabRunStart(run, 4, 'depth')).toBe('len');
    // Shift+Tab goes back within the run.
    expect(tabRunStart(tab(run, 'depth', 'az', true), 4, 'az')).toBe('len');
  });

  it('ends when the active cell got anywhere else', () => {
    const run = tab(null, 'len', 'az');
    expect(tabRunStart(run, 4, 'len')).toBeNull();
    expect(tabRunStart(run, 5, 'az')).toBeNull();
    // A Tab from there starts a new one.
    expect(tabRunStart(tab(run, 'depth', 'left'), 4, 'left')).toBe('depth');
  });

  it('starts over on the row it wraps to', () => {
    const run = nextTabRun(tab(null, 'depth', 'comment'), 4, 'comment', 5, 'len', false);
    expect(tabRunStart(run, 5, 'len')).toBe('len');
    expect(nextTabRun(run, 5, 'len', 4, 'comment', true)).toBeNull();
  });
});

describe('tabWithinRow', () => {
  it('cycles through the cells of the one row', () => {
    const applies = (_row: number, col: number) => col !== 2;
    expect(tabWithinRow({ row: 7, colIdx: 1 }, 1, [0, 1, 2, 3], applies)).toEqual({ row: 7, colIdx: 3 });
    expect(tabWithinRow({ row: 7, colIdx: 3 }, 1, [0, 1, 2, 3], applies)).toEqual({ row: 7, colIdx: 0 });
    expect(tabWithinRow({ row: 7, colIdx: 0 }, -1, [0, 1, 2, 3], applies)).toEqual({ row: 7, colIdx: 3 });
    expect(tabWithinRow({ row: 7, colIdx: 0 }, 1, [2], applies)).toBeNull();
  });
});

describe('insertKey', () => {
  it('reads Insert and Alt with the vertical arrows', () => {
    expect(insertKey(key('Insert'))).toBe('after');
    expect(insertKey(key('ArrowDown', { altKey: true }))).toBe('after');
    expect(insertKey(key('ArrowUp', { altKey: true }))).toBe('before');
  });

  it('leaves the clipboard and the plain arrows alone', () => {
    expect(insertKey(key('Insert', { shiftKey: true }))).toBeNull();
    expect(insertKey(key('Insert', { ctrlKey: true }))).toBeNull();
    expect(insertKey(key('ArrowDown'))).toBeNull();
  });
});

describe('rowFollower', () => {
  it('finds a row again by key, and says when it is gone', () => {
    const follow = rowFollower(['a', 'b', 'c'], ['a', 'x', 'y', 'c'], (r) => r);
    expect([0, 1, 2, 9].map(follow)).toEqual([0, -1, 3, -1]);
  });
});

describe('dataEdge', () => {
  // . empty, x data, - does not apply
  const edge = (cells: string, start: number, step: number) =>
    dataEdge(start, step, cells.length, (i) => (cells[i] === '-' ? -1 : cells[i] === 'x' ? 1 : 0));

  it('runs to the end of a block, over cells that do not apply', () => {
    expect(edge('x-x-x..x', 0, 1)).toBe(4);
    expect(edge('x-x-x..x', 7, -1)).toBe(4);
  });

  it('jumps a gap to the next data, or to the boundary', () => {
    expect(edge('x...x', 0, 1)).toBe(4);
    expect(edge('x....', 0, 1)).toBe(4);
    expect(edge('x', 0, 1)).toBe(0);
  });

  it('gives the block around a cell', () => {
    const region = dataRegion(3, 2, (row, colIdx, dRow, dCol) => ({ row: row + dRow * 2, colIdx: colIdx + dCol }));
    expect(region).toEqual({ r0: 1, r1: 5, c0: 1, c1: 3 });
  });
});

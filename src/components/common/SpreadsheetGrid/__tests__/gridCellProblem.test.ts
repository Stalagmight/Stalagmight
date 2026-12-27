/** Where the words beside a refused value go. */
import { describe, expect, it } from 'vitest';
import { placeProblem } from '../GridCellProblem';

const cell = (row: number, left = 200) => ({ top: row * 33, bottom: row * 33 + 33, left, right: left + 100 });
const view = (top: number, height: number, left = 0) => ({ top, bottom: top + height, left, right: left + 900 });

describe('placeProblem', () => {
  it('goes under the cell, or above it when there is no room below', () => {
    expect(placeProblem(cell(2), view(0, 400), 72)).toEqual({ top: 103, left: 200, up: false });
    expect(placeProblem(cell(10), view(0, 363), 72)).toEqual({ top: 326, left: 200, up: true });
  });

  it('goes beside the cell in a table too short for either, inside the view', () => {
    // Under three rows on screen, as in the docked table under the strip.
    expect(placeProblem(cell(2), view(7, 92), 72)).toEqual({ top: 27, left: 304, up: false });
    expect(placeProblem(cell(2, 700), view(7, 92), 72)).toEqual({ top: 27, left: 426, up: false });
  });

  it('stays inside the view sideways, but with its own cell', () => {
    expect(placeProblem(cell(2, 780), view(0, 400), 72).left).toBe(626);
    expect(placeProblem(cell(2, 1500), view(0, 400), 72).left).toBe(1330);
  });
});

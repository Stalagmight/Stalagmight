/**
 * The measurement columns' default widths (#926): the compact numbers, trimmed
 * no further than a heading or a reading allows, and never for a column the
 * user has sized.
 */
import { describe, expect, it } from 'vitest';
import { DATA_COLUMNS, DATA_DEFAULT_HIDDEN } from '../columnsMeta';
import { CELL_CHROME, COMMENT_LEAST, SORT_BUTTON, fitMeasurements, leastWidths } from '../fitMeasurements';
import type { DataColumnKey } from '../types';
import { makeCtx } from './dataFixtures';

const shown = DATA_COLUMNS.filter((c) => !DATA_DEFAULT_HIDDEN.includes(c.key));
const byKey = (keys: DataColumnKey[]) => keys.map((k) => DATA_COLUMNS.find((c) => c.key === k)!);
/** What the English headings need, in the grid's font. */
const LEAST = new Map([['length', 82], ['azimuth', 53], ['depth_in', 87], ['depth_out', 97]]);
const FOUR = ['length', 'azimuth', 'depth_in', 'depth_out'];
const fit = (room: number, compact: boolean, dragged: Record<string, number> = {}, columns = shown, least: ReadonlyMap<string, number> = LEAST) =>
  fitMeasurements(columns, dragged, least, room, compact);
const four = (widths: ReadonlyMap<string, number>) => FOUR.map((k) => widths.get(k));
const total = (widths: ReadonlyMap<string, number>) => four(widths).reduce<number>((sum, w) => sum + w!, 0);

describe('fitMeasurements', () => {
  it('keeps the declared widths where there is room, and before the first layout', () => {
    expect(four(fit(449, false))).toEqual([92, 84, 100, 100]);
    expect(four(fit(Infinity, false))).toEqual([92, 84, 100, 100]);
  });

  it('is 92, 63, 100 and 100 in a narrow table', () => {
    expect(four(fit(355, true))).toEqual([92, 63, 100, 100]);
    expect(four(fit(372, true))).toEqual([92, 63, 100, 100]);
  });

  it.each([354, 347, 340, 324, 319])('fits all four in %i px without cutting any', (room) => {
    const widths = fit(room, true);
    expect(total(widths)).toBe(room);
    for (const key of FOUR) expect(widths.get(key)).toBeGreaterThanOrEqual(LEAST.get(key)!);
  });

  it('also trims the full widths, in a table just too wide to be narrow', () => {
    expect(total(fit(360, false))).toBe(360);
  });

  it('fits as many whole columns as it can when four are too many, then scrolls', () => {
    // 800 px wide with the map: three measurements.
    const [length, azimuth, depthIn, depthOut] = four(fit(243, true));
    expect(length! + azimuth! + depthIn!).toBe(243);
    expect(depthOut).toBe(100);
    // Not even one: nothing to gain, so nothing is trimmed.
    expect(four(fit(60, true))).toEqual([92, 63, 100, 100]);
  });

  it('never touches a width the user set, and fits the others around it', () => {
    const widths = fit(355, true, { length: 110 });
    expect(widths.has('length')).toBe(false);
    expect(widths.get('azimuth')! + widths.get('depth_in')! + widths.get('depth_out')!).toBe(245);
    // Too wide to leave room for the last one: the three before it stay whole.
    const wide = fit(355, true, { length: 200 });
    expect(200 + wide.get('azimuth')! + wide.get('depth_in')!).toBeLessThanOrEqual(355);
    expect(wide.get('depth_out')).toBe(100);
  });

  it('counts the columns shown before a measurement, in the order the user chose', () => {
    const columns = byKey(['name', 'length', 'azimuth', 'depth_in', 'depth_out', 'comment']);
    const widths = fit(430, true, {}, columns);
    expect(96 + total(widths)).toBe(430);
    expect(widths.has('name')).toBe(false);
    // Columns after them do not matter, and a hidden measurement asks for nothing.
    expect(four(fit(355, true, {}, byKey(['length', 'azimuth', 'depth_in', 'depth_out', 'surveyors'])))).toEqual([92, 63, 100, 100]);
    expect([...fit(200, true, {}, byKey(['length', 'left', 'depth_out'])).keys()]).toEqual(['length', 'depth_out']);
  });

  it('grows a column whose heading or readings need more than its default', () => {
    const least = new Map(LEAST).set('azimuth', 120);
    expect(fit(Infinity, false, {}, shown, least).get('azimuth')).toBe(120);
    expect(fit(355, true, {}, shown, least).get('azimuth')).toBe(120);
  });

  it('takes a little off Comment when that saves the scroll, and only then', () => {
    // 1440 px without the map: 922 px of room, 674 of it for the other columns.
    expect(fit(922, false).get('comment')).toBe(248);
    expect(fit(674 + COMMENT_LEAST, false).get('comment')).toBe(COMMENT_LEAST);
    expect(fit(673 + COMMENT_LEAST, false).has('comment')).toBe(false);
    expect(fit(2000, false).has('comment')).toBe(false);
    expect(fit(922, false, { comment: 280 }).has('comment')).toBe(false);
  });

  it('never makes Comment wider than the table, so it scrolls into view whole', () => {
    expect(fit(243, true).get('comment')).toBe(243);
    expect(fit(280, true).has('comment')).toBe(false);
    expect(fit(150, true).get('comment')).toBe(COMMENT_LEAST);
    expect(fit(243, true, { comment: 280 }).has('comment')).toBe(false);
  });
});

describe('leastWidths', () => {
  const ctx = makeCtx();
  const headings: Record<string, string> = { length: 'Len (m)', azimuth: 'Az', depth_in: 'Depth In', depth_out: 'Depth Out' };
  const tenPerLetter = (_font: string, text: string) => text.length * 10;

  it('fits the heading beside its sort button', () => {
    const least = leastWidths(ctx, shown, (k) => headings[k]!, '13px Arial', tenPerLetter);
    expect(least.get('depth_out')).toBe(90 + SORT_BUTTON + CELL_CHROME);
    // A translation twice as long asks for its own width.
    const longer = leastWidths(ctx, shown, (k) => headings[k]!.repeat(2), '13px Arial', tenPerLetter);
    expect(longer.get('depth_out')).toBe(180 + SORT_BUTTON + CELL_CHROME);
  });

  it('fits the widest reading when that is wider', () => {
    const least = leastWidths(ctx, shown, () => 'A', '13px Arial', tenPerLetter);
    // "300.0": any bearing, whatever the survey holds now.
    expect(least.get('azimuth')).toBe(50 + CELL_CHROME);
  });

  it('keeps the declared width where text cannot be measured', () => {
    const least = leastWidths(ctx, shown, (k) => headings[k]!, '13px Arial', () => null);
    expect([...least.values()]).toEqual([92, 84, 100, 100]);
  });

  it('asks only about the columns shown', () => {
    const least = leastWidths(ctx, byKey(['length', 'comment']), (k) => headings[k]!, '13px Arial', tenPerLetter);
    expect([...least.keys()]).toEqual(['length']);
  });
});

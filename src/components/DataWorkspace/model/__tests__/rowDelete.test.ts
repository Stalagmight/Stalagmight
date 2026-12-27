/** Delete in Data: what each kind of selection does, or why it can't. */
import { describe, expect, it } from 'vitest';
import '../../../../i18n';
import { makeCtx } from '../../__tests__/dataFixtures';
import { dataRowDelete } from '../rowDelete';
import { buildDataRows } from '../rows';

const ctx = makeCtx();
const rows = buildDataRows(ctx.data, { showLineHeaders: true });
const at = (key: string) => rows.findIndex((r) => r.key === key);
/** The rows from `first` to `last`, by key. */
const span = (first: string, last = first) => dataRowDelete(rows.slice(at(first), at(last) + 1), ctx);

describe('dataRowDelete', () => {
  it('one shot row opens Delete Shot, named by its stations', () => {
    expect(span('sh:1:102')).toEqual({
      label: 'Delete shot A1 → 2...',
      request: { dialog: 'delete-shot-choice', data: { lineId: 1, shotId: 102 } },
    });
  });

  it('a run of rows is its shots: the stations between and at the ends are implied', () => {
    const request = { dialog: 'bulk-delete', data: { lineId: 1, startShotId: 101, endShotId: 102 } };
    expect(span('sh:1:101', 'sh:1:102')).toEqual({ label: 'Delete 2 shots...', request });
    expect(span('sec:1', 'st:1:2')).toEqual({ label: 'Delete 2 shots...', request });
  });

  it('a station says it goes with a shot next to it, and is never emptied instead', () => {
    expect(span('st:1:2')).toEqual({ label: 'Delete station', refusal: 'A station goes when you delete a shot next to it' });
  });

  it("a line's header, or all of its rows, deletes the line", () => {
    const line = { label: 'Delete line Main...', request: { dialog: 'confirm-delete', data: { type: 'line', lineId: 1 } } };
    expect(span('sec:1')).toEqual(line);
    expect(span('sec:1', 'st:1:4')).toEqual(line);
    expect(span('st:1:0', 'st:1:4')).toEqual(line);
  });

  it('rows of two lines are refused', () => {
    expect(span('sh:1:104', 'sh:2:201')).toEqual({ label: 'Delete 2 shots...', refusal: 'Delete from one line at a time' });
    expect(span('st:1:4', 'sec:2')).toEqual({ label: 'Delete rows', refusal: 'Delete from one line at a time' });
  });

  it('shots that a filter or a sort put side by side are refused when others lie between', () => {
    const shots = [rows[at('sh:1:101')]!, rows[at('sh:1:103')]!];
    expect(dataRowDelete(shots, ctx)).toEqual({ label: 'Delete 2 shots...', refusal: 'The line has other shots between these' });
  });

  it('a locked shot is refused with the reason', () => {
    expect(span('sh:3:301')).toEqual({
      label: expect.stringMatching(/^Delete shot /),
      refusal: 'Its geometry is locked: it is part of an adjusted network',
    });
  });
});

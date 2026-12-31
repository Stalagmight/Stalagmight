import { describe, expect, it } from 'vitest';
import { makeCtx, makeData, COLUMNS } from '../../__tests__/dataFixtures';
import { EMPTY_FILTERS, EMPTY_SEARCH } from '../../store';
import type { DataRow, DraftPlace, DraftRow, ShotDraft } from '../../types';
import { draftCellText, draftCellValue, draftCellEditable } from '../draftCells';
import {
  draftRowOf, draftShotData, editDraft, isBlank, lineShotsOf, missingColumns, openRowBefore, requiredColumns, resolvePlace, showsCarriedDepth, withDrafts,
} from '../drafts';
import { railCellAt } from '../links';
import { buildDataRows } from '../rows';
import { buildDataView, type DataViewInput } from '../view';
import { buildRail } from './fixtures';

const ctx = makeCtx();
let n = 0;
const draft = (lineId: number, place: DraftPlace, over: Partial<ShotDraft> = {}): ShotDraft => ({
  key: `new:${++n}`, lineId, place, data: {}, carry: 'offered', saving: false, origin: null, ...over,
});
const rowOf = (d: ShotDraft, all: ShotDraft[] = [d]) => draftRowOf(ctx, all, d.key)!;

const INPUT: DataViewInput = { filterRun: 0, sortRun: 0,
  filters: EMPTY_FILTERS, sort: null, collapsedLines: [], search: EMPTY_SEARCH, hiddenColumns: [], columnOrder: [], revealRowKeys: [],
};
function shown(drafts: ShotDraft[], input: Partial<DataViewInput> = {}, showLineHeaders = true): DataRow[] {
  const rows = buildDataRows(ctx.data, { showLineHeaders });
  const view = buildDataView(rows, COLUMNS, ctx, { ...INPUT, ...input });
  return withDrafts(view, new Map(rows.map((r) => [r.key, r])), ctx, drafts).rows;
}
/** The rows around a draft: the key above it, and the one below. */
const around = (rows: DataRow[], key: string) => {
  const i = rows.findIndex((r) => r.key === key);
  return i < 0 ? null : [rows[i - 1]?.key ?? null, rows[i + 1]?.key ?? null];
};

describe('where a draft goes', () => {
  const line = lineShotsOf(makeData(), 1)!; // shots 101..104

  it('reads its place from the shots beside it, either one being enough', () => {
    expect(resolvePlace({ kind: 'between', after: 102, before: 103 }, line, [])).toEqual({ index: 2, position: 4.5 });
    expect(resolvePlace({ kind: 'between', after: 999, before: 103 }, line, [])).toEqual({ index: 2, position: 4.5 });
    expect(resolvePlace({ kind: 'between', after: 102, before: 999 }, line, [])).toEqual({ index: 2, position: 4.5 });
    expect(resolvePlace({ kind: 'between', after: 998, before: 999 }, line, [])).toBeNull();
  });

  it('is the start or the end of the line once nothing is left on that side', () => {
    expect(resolvePlace({ kind: 'between', after: 999, before: 101 }, line, [])).toEqual({ index: 0, position: -0.5 });
    expect(resolvePlace({ kind: 'between', after: 104, before: 999 }, line, [])).toEqual({ index: 4, position: 8.5 });
    expect(resolvePlace({ kind: 'start' }, { ...line, count: 0 }, [])).toEqual({ index: 0, position: 0.5 });
  });

  it('follows the draft it was opened behind', () => {
    const parent = draft(1, { kind: 'between', after: 102, before: 103 });
    const first = draft(1, { kind: 'start' });
    expect(resolvePlace({ kind: 'behind', draft: parent.key }, line, [parent])).toEqual({ index: 2, position: 4.5 });
    // Behind a shot before the first station: past that station.
    expect(resolvePlace({ kind: 'behind', draft: first.key }, line, [first])).toEqual({ index: 0, position: 0.5 });
    expect(resolvePlace({ kind: 'behind', draft: 'new:0' }, line, [])).toBeNull();
  });

  it('is past the shot its parent became as soon as that shot is in the survey, before its id is known', () => {
    const parent = draft(1, { kind: 'between', after: 102, before: 103 }, { saving: true, shotsWhenSent: 3 });
    expect(resolvePlace({ kind: 'behind', draft: parent.key }, line, [parent])).toEqual({ index: 3, position: 6.5 });
    const first = draft(1, { kind: 'start' }, { saving: true, shotsWhenSent: 3 });
    expect(resolvePlace({ kind: 'behind', draft: first.key }, line, [first])).toEqual({ index: 1, position: 2.5 });
  });
});

describe('a draft row', () => {
  it('goes on from the unsaved row above it: its depth, and it is saved after it', () => {
    const data = { length: 5, azimuth_in: 50, azimuth_out: 50, depth_in: 1, depth_out: 3 };
    for (const place of [{ kind: 'start' }, { kind: 'between', after: 102, before: 103 }] as const) {
      const above = draft(1, place, { data });
      const below = draft(1, { kind: 'behind', draft: above.key });
      const all = [above, below];
      expect(rowOf(below, all)).toMatchObject({ follows: above.key, carriedDepth: 3 });
      expect(openRowBefore(ctx, all, rowOf(below, all))?.key).toBe(above.key);
      expect(openRowBefore(ctx, all, rowOf(above, all))).toBeNull();
      // On its way already, the saves keep their order by themselves.
      const sending = [{ ...above, saving: true }, below];
      expect(openRowBefore(ctx, sending, rowOf(below, sending))).toBeNull();
    }
  });

  it('names its stations as the backend will: letters inside, the next number at the ends', () => {
    // Main is 0, A1, 2, 3, 4.
    const inside = rowOf(draft(1, { kind: 'between', after: 102, before: 103 }));
    expect([inside.from, inside.to]).toEqual(['2', '2a']);
    const end = rowOf(draft(1, { kind: 'end' }));
    expect([end.from, end.to]).toEqual(['4', '5']);
    const start = rowOf(draft(1, { kind: 'start' }));
    expect([start.from, start.to]).toEqual(['5', '0']);
    // After a named station; from another line's station, as its own row says it.
    expect(rowOf(draft(1, { kind: 'between', after: 101, before: 102 })).to).toBe('A1a');
    expect(rowOf(draft(3, { kind: 'end' })).from).toBe('4 (loop end on Downstream sump 1A)');
  });

  it('continues from the draft before it at the same place', () => {
    const a = draft(1, { kind: 'end' }, { data: { depth_out: 9.5 }, saving: true });
    const b = draft(1, { kind: 'end' });
    const row = rowOf(b, [a, b]);
    expect([row.from, row.to, row.carriedDepth, row.first]).toEqual(['5', '6', 9.5, false]);
  });

  it('carries the depth the shot above ends at, until it is typed over or cleared', () => {
    const d = draft(1, { kind: 'between', after: 102, before: 103 });
    const row = rowOf(d);
    expect([row.carriedDepth, row.nextDepth]).toEqual([2, 1]);
    expect(showsCarriedDepth(row)).toBe(true);
    expect(draftCellText('depth_in', row, ctx)).toBe('2.0');
    expect(isBlank(d)).toBe(true);

    const typed = rowOf(editDraft(d, [{ colKey: 'depth_in', value: 3 }]));
    expect([showsCarriedDepth(typed), draftCellValue('depth_in', typed, ctx)]).toEqual([false, 3]);
    const cleared = rowOf(editDraft(d, [{ colKey: 'depth_in', value: undefined }]));
    expect([showsCarriedDepth(cleared), draftCellText('depth_in', cleared, ctx)]).toEqual([false, '']);
    expect(missingColumns(cleared, requiredColumns(() => true))).toContain('depth_in');
    // Nothing is above a shot at the start.
    expect(rowOf(draft(1, { kind: 'start' })).carriedDepth).toBeNull();
  });

  it('is complete with a length, one azimuth and both depths', () => {
    const d = draft(1, { kind: 'end' });
    const required = requiredColumns((key) => key !== 'azimuth_in' && key !== 'azimuth_out');
    expect(required).toEqual(['length', 'azimuth', 'depth_in', 'depth_out']);
    expect(missingColumns(rowOf(d), required)).toEqual(['length', 'azimuth', 'depth_out']);
    expect(draftShotData(rowOf(d))).toBeNull();
    const done = rowOf(editDraft(d, [
      { colKey: 'length', value: 5.5 }, { colKey: 'azimuth', value: 258 }, { colKey: 'depth_out', value: 9.5 },
      { colKey: 'comment', value: 'tight' }, { colKey: 'temperature', value: 24 },
    ]));
    expect(missingColumns(done, required)).toEqual([]);
    expect(draftShotData(done)).toMatchObject({
      length: 5.5, azimuth_in: 258, azimuth_out: 258, depth_in: 2, depth_out: 9.5, comment: 'tight', temperature: 24, left: null, kind: 'Normal',
    });
  });

  it('asks for the azimuth in the columns that are shown', () => {
    expect(requiredColumns((key) => key !== 'azimuth')).toEqual(['length', 'azimuth_in', 'azimuth_out', 'depth_in', 'depth_out']);
    expect(requiredColumns(() => false)).toContain('azimuth');
    // One leg is a reading: neither column is missing then.
    const d = editDraft(draft(1, { kind: 'end' }), [{ colKey: 'azimuth_in', value: 40 }]);
    expect(missingColumns(rowOf(d), ['azimuth_in', 'azimuth_out'])).toEqual([]);
    expect(draftCellText('azimuth', rowOf(d), ctx)).toBe('40.0');
    expect(editDraft(d, [{ colKey: 'azimuth', value: undefined }]).data.azimuth_in).toBeUndefined();
  });

  it('is read-only while it is saved and while editing is blocked, and never takes a credit', () => {
    const d = draft(1, { kind: 'end' });
    expect(draftCellEditable('length', rowOf(d), ctx)).toBe(true);
    expect(draftCellEditable('surveyors', rowOf(d), ctx)).toBe(false);
    expect(draftCellEditable('length', rowOf({ ...d, saving: true }), ctx)).toBe(false);
    expect(draftCellEditable('length', rowOf(d), makeCtx({ editingBlocked: true }))).toBe(false);
  });
});

describe('drafts in the view', () => {
  const inside = draft(1, { kind: 'between', after: 102, before: 103 });
  const end = draft(1, { kind: 'end' });
  const start = draft(1, { kind: 'start' });

  it('sit after the station they leave, or before the first one', () => {
    const rows = shown([inside, end, start]);
    expect(around(rows, inside.key)).toEqual(['st:1:2', 'sh:1:103']);
    expect(around(rows, end.key)).toEqual(['st:1:4', 'sec:2']);
    expect(around(rows, start.key)).toEqual(['sec:1', 'st:1:0']);
    expect(rows.filter((r): r is DraftRow => r.kind === 'draft').every((r) => r.first)).toBe(true);
  });

  it('leave a view without drafts alone', () => {
    const rows = buildDataRows(ctx.data, { showLineHeaders: true });
    const view = buildDataView(rows, COLUMNS, ctx, INPUT);
    expect(withDrafts(view, new Map(), ctx, [])).toBe(view);
  });

  it('keep their place among the rows a filter leaves', () => {
    const shots = shown([inside, end], { filters: { ...EMPTY_FILTERS, rowTypes: 'shots' } });
    expect(around(shots, inside.key)).toEqual(['sh:1:102', 'sh:1:103']);
    expect(around(shots, end.key)).toEqual(['sh:1:104', 'sec:2']);
    const stations = shown([inside, end], { filters: { ...EMPTY_FILTERS, rowTypes: 'stations' } });
    expect(around(stations, inside.key)).toEqual(['st:1:2', 'st:1:3']);
  });

  it('show on a line that is collapsed or filtered out, under its header', () => {
    expect(around(shown([end], { collapsedLines: [1] }), end.key)).toEqual(['sec:1', 'sec:2']);
    const middle = draft(2, { kind: 'end' });
    const others = { ...EMPTY_FILTERS, scope: { groupIds: [], lineIds: [1, 3], heldLineIds: [] } };
    expect(around(shown([middle], { filters: others }), middle.key)).toEqual(['sec:2', 'sec:3']);
    expect(around(shown([middle], { filters: others }, false), middle.key)).toEqual(['st:1:4', 'st:3:0']);
    const last = draft(3, { kind: 'end' });
    expect(around(shown([last], { filters: { ...EMPTY_FILTERS, scope: { groupIds: [], lineIds: [1], heldLineIds: [] } } }), last.key)).toEqual(['sec:3', null]);
  });

  it('have no place in a sorted table', () => {
    expect(shown([end], { sort: { colKey: 'length', dir: 'asc' } }).some((r) => r.kind === 'draft')).toBe(false);
  });

  it('give way to the stored shot as soon as it is there', () => {
    expect(around(shown([{ ...end, saving: true, shotsWhenSent: 4 }]), end.key)).not.toBeNull();
    expect(around(shown([{ ...end, saving: true, shotsWhenSent: 3 }]), end.key)).toBeNull();
    // Unless a filter hides that one: the row stays until the shot is revealed.
    const only = { ...EMPTY_FILTERS, rowTypes: 'stations' as const };
    const stored = shown([{ ...end, saving: true, shotsWhenSent: 3 }], { filters: only });
    expect(around(stored, end.key)).toEqual(['st:1:3', 'st:1:4']);
    expect(stored.find((r): r is DraftRow => r.key === end.key)).toMatchObject({ from: '3', to: '4' });
  });

  it('keeps the branch elbow and stored edges across runs of drafts', () => {
    const drafts = Array.from({ length: 10 }, () => draft(2, { kind: 'start' }));
    const rows = shown(drafts);
    const at = (key: string) => railCellAt(rows, rows.findIndex((r) => r.key === key), ctx, true);
    expect(at('sec:2')?.elbow?.down).toBe(true);
    expect(at(drafts[0]!.key)?.above).toEqual({ style: 'dashed', edge: 'edge' });
    expect(at('st:2:0')).toMatchObject({ above: { style: 'solid', edge: 'edge' }, elbow: null });
    expect(railCellAt(rows, 1, ctx, false)).toBeNull();
  });

  it('are joined to the chain on the rail with a dashed line, past its ends too', () => {
    const rows = shown([inside, end]);
    const rail = buildRail(rows, ctx, true)!;
    const at = (key: string) => rail[rows.findIndex((r) => r.key === key)]!;
    expect([at(inside.key).above?.style, at(inside.key).below?.style, at(inside.key).node]).toEqual(['dashed', 'dashed', null]);
    expect([at(end.key).above?.style, at(end.key).below]).toEqual(['dashed', null]);
    expect(at('st:1:4').below?.style).toBe('dashed');
    expect(at('st:1:2').below?.style).toBe('solid');
    // Without drafts the last station ends the line.
    const plain = shown([]);
    expect(buildRail(plain, ctx, true)![plain.findIndex((r) => r.key === 'st:1:4')]!.below).toBeNull();
  });
});

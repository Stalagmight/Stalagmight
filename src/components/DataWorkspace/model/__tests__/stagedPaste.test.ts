/**
 * Where a paste that runs past its line can go, and what each place would do.
 * Fully synthetic (dataFixtures): Main (1) has 4 shots, Branch B (2) has 2,
 * "Downstream sump 1A" (3) has 3, the first one frozen.
 */
import { describe, expect, it, vi } from 'vitest';
import type { PasteOverflow } from '../../../common/SpreadsheetGrid/gridPasteOverflow';
import { COLUMNS, LINES, makeCtx, makeProject } from '../../__tests__/dataFixtures';
import { EMPTY_FILTERS } from '../../store';
import type { DataColumnKey, DataModelCtx, DataRow, DataView, RowTypeFilter } from '../../types';
import { buildDataRows, placedRowsVersion, rowsVersionOf } from '../rows';
import { buildDataView, type DataViewInput } from '../view';
import {
  buildStage,
  columnsToReveal,
  holdPaste,
  nextProblem,
  stageKey,
  withRowsAt,
  withTyped,
  type PasteMode,
  type Stage,
  type StagedPaste,
} from '../stagedPaste';
import { DATA_DEFAULT_HIDDEN } from '../../columnsMeta';
import { EMPTY_SEARCH } from '../../store';

const SHOWN = COLUMNS.map((c) => c.key).filter((k) => !DATA_DEFAULT_HIDDEN.includes(k));
const columnByKey = new Map(COLUMNS.map((c) => [c.key, c]));

function setup(over: Partial<DataViewInput> = {}, ctxOver: Partial<DataModelCtx> = {}) {
  const ctx = makeCtx(ctxOver);
  const all = buildDataRows(ctx.data, { showLineHeaders: true });
  const view = buildDataView(all, COLUMNS, ctx, {
    filterRun: 0, sortRun: 0, filters: EMPTY_FILTERS, sort: null, collapsedLines: [], search: EMPTY_SEARCH, hiddenColumns: [], columnOrder: [], revealRowKeys: [], ...over,
  });
  const rowByKey = new Map(all.map((r) => [r.key, r]));
  const rowTypes: RowTypeFilter = over.filters?.rowTypes ?? 'all';
  return { ctx, view, rowByKey, rowTypes };
}
type Setup = ReturnType<typeof setup>;

const rowOf = (view: DataView, key: string) => view.rows.findIndex((r) => r.key === key);

/** A paste as the grid hands it over: rows by key, texts by row. */
function overflow(s: Setup, start: string, cols: DataColumnKey[], inside: string[], outside: string[], lines: string[][], over: Partial<PasteOverflow> = {}): PasteOverflow {
  return {
    startRow: rowOf(s.view, start),
    colKeys: cols,
    lines: lines.map((cells) => cells.map((text) => ({ text }))),
    inside: inside.map((key, line) => ({ line, row: rowOf(s.view, key) })),
    outside: outside.map((key, i) => ({ line: inside.length + i, row: rowOf(s.view, key) })),
    fills: false,
    needs: null,
    settle: vi.fn(),
    ...over,
  };
}
const hold = (s: Setup, o: PasteOverflow): StagedPaste => holdPaste(o, s.view, s.ctx, s.rowTypes, 'v1')!;
const stageOf = (s: Setup, paste: StagedPaste, mode: PasteMode | null = paste.mode, shown = SHOWN): Stage =>
  buildStage({ paste: { ...paste, mode }, ctx: s.ctx, view: s.view, rowByKey: s.rowByKey, columnByKey, shown });
const cell = (stage: Stage, row: string, col: string) => stage.cells.get(stageKey(row, col));

/** 4 lengths on Main's 3rd shot: 2 fit, 2 would land on Branch B. */
const fourLengths = (s: Setup) =>
  overflow(s, 'sh:1:103', ['length'], ['sh:1:103', 'sh:1:104'], ['sh:2:201', 'sh:2:202'], [['1.1'], ['2.2'], ['3.3'], ['4.4']]);

describe('four lengths at the second-to-last shot', () => {
  it('starts with the rows that fit, writing on no other line', () => {
    const s = setup();
    const paste = hold(s, fourLengths(s));
    expect(paste.mode).toBe('fit');
    expect(paste.blocked).toEqual({ fit: null, append: null, spill: null });
    const stage = stageOf(s, paste);
    expect(stage.edits.map((e) => [e.row.key, e.value])).toEqual([['sh:1:103', 1.1], ['sh:1:104', 2.2]]);
    expect(stage).toMatchObject({ leftOut: 2, created: 0, creates: [], problems: [], otherLines: [], inserted: null });
    expect(cell(stage, 'sh:1:103', 'length')).toMatchObject({ from: '11.00', text: '1.10', state: 'set', outside: false });
    // The fence is under Main's last station, right above Branch B's header.
    expect(s.view.rows[stage.fenceAfterRow]!.key).toBe('st:1:4');
    expect(stage.rows).toBe(s.view.rows);
  });

  it('spill writes the rest on the other line, and says so', () => {
    const s = setup();
    const stage = stageOf(s, hold(s, fourLengths(s)), 'spill');
    expect(stage.edits.map((e) => [e.row.key, e.value])).toEqual([
      ['sh:1:103', 1.1], ['sh:1:104', 2.2], ['sh:2:201', 3.3], ['sh:2:202', 4.4],
    ]);
    expect(stage.otherLines).toEqual([{ lineId: 2, count: 2 }]);
    expect(stage.leftOut).toBe(0);
    expect(cell(stage, 'sh:2:201', 'length')).toMatchObject({ from: '4.50', text: '3.30', outside: true });
  });

  it('append puts new shots after the last station; each needs its other readings', () => {
    const s = setup();
    const stage = stageOf(s, hold(s, fourLengths(s)), 'append');
    expect(stage.created).toBe(2);
    const at = stage.inserted!.at;
    expect(stage.rows.slice(at - 1, at + 3).map((r) => r.key)).toEqual(['st:1:4', 'draft:shot:1', 'draft:shot:2', 'sec:2']);
    expect(stage.rows[at]).toMatchObject({ from: '4', to: '5' });
    expect(stage.rows[at + 1]).toMatchObject({ from: '5', to: '6' });
    expect(stage.problems.map((p) => [p.rowKey, p.colKey, p.state])).toEqual([
      ['draft:shot:1', 'azimuth', 'missing'], ['draft:shot:1', 'depth_in', 'missing'], ['draft:shot:1', 'depth_out', 'missing'],
      ['draft:shot:2', 'azimuth', 'missing'], ['draft:shot:2', 'depth_in', 'missing'], ['draft:shot:2', 'depth_out', 'missing'],
    ]);
    expect(stage.creates).toEqual([]);
    // Nothing on the next line.
    expect(stage.edits.every((e) => e.row.lineId === 1)).toBe(true);
  });

  it('typed readings complete the new shots, in line order', () => {
    const s = setup();
    const paste = { ...hold(s, fourLengths(s)), mode: 'append' as const };
    const reading = (step: number, colKey: DataColumnKey, value: number) => ({
      rowKey: `draft:shot:${step}`, colKey, input: { text: String(value), source: { value, colKey } },
    });
    const filled = withTyped(paste, [
      reading(1, 'azimuth', 270), reading(1, 'depth_in', 2), reading(1, 'depth_out', 3.5),
      reading(2, 'azimuth', 0), reading(2, 'depth_in', 3.5), reading(2, 'depth_out', 4),
    ]);
    const stage = stageOf(s, filled);
    expect(stage.problems).toEqual([]);
    expect(stage.creates).toMatchObject([
      { type: 'create_shot', line_id: 1, shot: { length: 3.3, azimuth_in: 270, azimuth_out: 270, depth_in: 2, depth_out: 3.5, left: null, kind: 'Normal' } },
      { type: 'create_shot', line_id: 1, shot: { length: 4.4, azimuth_in: 0, azimuth_out: 0, depth_in: 3.5, depth_out: 4 } },
    ]);
    // No anchor: the backend appends, and the credit is the neighbour's.
    expect(stage.creates[0]).not.toHaveProperty('after_shot_id');
    expect((stage.creates[0] as { shot: object }).shot).not.toHaveProperty('credit');
  });

  it('a correction to a pasted cell goes along into another mode; a new shot\'s other readings stay with it', () => {
    const s = setup();
    const paste = hold(s, fourLengths(s));
    const typed = withTyped({ ...paste, mode: 'append' }, [
      { rowKey: 'draft:shot:1', colKey: 'length', input: { text: '3.4', source: { value: 3.4, colKey: 'length' } } },
      { rowKey: 'draft:shot:1', colKey: 'azimuth', input: { text: '9', source: { value: 9, colKey: 'azimuth' } } },
    ]);
    const spill = stageOf(s, typed, 'spill');
    expect(cell(spill, 'sh:2:201', 'length')).toMatchObject({ value: 3.4 });
    expect(cell(spill, 'sh:2:201', 'azimuth')).toBeUndefined();
    expect(cell(stageOf(s, typed, 'append'), 'draft:shot:1', 'azimuth')).toMatchObject({ value: 9, state: 'set' });
  });

  it('emptying a new shot\'s reading makes it missing again', () => {
    const s = setup();
    const paste = { ...hold(s, fourLengths(s)), mode: 'append' as const };
    const stage = stageOf(s, withTyped(paste, [{ rowKey: 'draft:shot:1', colKey: 'length', input: { text: '' } }]));
    expect(cell(stage, 'draft:shot:1', 'length')).toMatchObject({ state: 'missing' });
  });
});

describe('what a mode can and cannot do', () => {
  it('starting on the last station there is nothing to fit: append is first', () => {
    const s = setup();
    const paste = hold(s, overflow(s, 'st:1:4', ['length'], [], ['sh:2:201'], [['3.3']]));
    expect(paste.blocked.fit).toBe('noFit');
    expect(paste.mode).toBe('append');
    expect(stageOf(s, paste).created).toBe(1);
  });

  it('sorted: no line end to append at; rows of other lines need a choice', () => {
    const s = setup({ sort: { colKey: 'length', dir: 'asc' } });
    const [a, b] = s.view.rows.filter((r) => r.kind === 'shot').map((r) => r.key);
    const paste = hold(s, overflow(s, a!, ['length'], [a!], [b!], [['1'], ['2']]));
    expect(paste.blocked.append).toBe('sorted');
    expect(paste.append).toEqual([]);
    const stage = stageOf(s, paste);
    expect(stage.edits.map((e) => e.row.key)).toEqual([a]);
    // The fence is where the paste leaves the line, not where the line ends.
    expect(stage.fenceAfterRow).toBe(rowOf(s.view, a!));
  });

  it('a selection filled across lines has no rows left to append', () => {
    const s = setup();
    const o = { ...fourLengths(s), fills: true };
    expect(hold(s, o).blocked.append).toBe('fills');
  });

  it('a hidden shot of the line blocks append: the row may be its reading', () => {
    // Only shots longer than 7 m: Main's shots 101, 103 and 104.
    const conditions = [{ id: 'c', colKey: 'length' as const, op: 'gt' as const, value: '7' }];
    const s = setup({ filters: { ...EMPTY_FILTERS, rowTypes: 'shots', conditions } });
    expect(s.view.rows.filter((r) => r.kind === 'shot' && r.lineId === 1)).toHaveLength(3);
    const from = (start: string, inside: string[]) => hold(s, overflow(s, start, ['length'], inside, ['sh:3:303'], [...inside.map(() => ['1']), ['2']]));
    expect(from('sh:1:101', ['sh:1:101', 'sh:1:103', 'sh:1:104']).blocked.append).toBe('hiddenShots');
    // Every shot from the start of the paste on is there.
    expect(from('sh:1:103', ['sh:1:103', 'sh:1:104']).blocked.append).toBeNull();
  });

  it('a collapsed next line is passed over, and named', () => {
    const s = setup({ collapsedLines: [2] });
    const paste = hold(s, overflow(s, 'sh:1:104', ['length'], ['sh:1:104'], ['sh:3:302'], [['1'], ['2']]));
    expect(paste.hiddenLines).toEqual([2]);
    expect(stageOf(s, paste, 'spill').otherLines).toEqual([{ lineId: 3, count: 1 }]);
  });

  it('at the end of the table there is no line to spill to, and rows past it are counted', () => {
    const s = setup();
    const o = overflow(s, 'sh:3:303', ['length'], ['sh:3:303'], [], [['1'], ['2'], ['3']]);
    const paste = hold(s, o);
    expect(paste.blocked.spill).toBe('noNextLine');
    expect(stageOf(s, paste).leftOut).toBe(2);
    const some = hold(s, overflow(s, 'sh:2:202', ['length'], ['sh:2:202'], ['sh:3:302'], [['1'], ['2'], ['3']]));
    expect(stageOf(s, some, 'spill').leftOut).toBe(1);
  });

  it('only stations shown: append is blocked; a column with no cell here is no paste', () => {
    const s = setup({ filters: { ...EMPTY_FILTERS, rowTypes: 'stations' } });
    expect(hold(s, overflow(s, 'st:1:4', ['comment'], ['st:1:4'], ['st:2:0'], [['a'], ['b']])).blocked.append).toBe('stationsOnly');
    expect(holdPaste(overflow(s, 'st:1:4', ['length'], [], [], [['1']]), s.view, s.ctx, 'stations', 'v')).toBeNull();
    // Sorted, on a station with no reading and nothing below it: nowhere to go.
    const sorted = setup({ sort: { colKey: 'length', dir: 'asc' } });
    const last = sorted.view.rows[sorted.view.rows.length - 1]!.key;
    expect(holdPaste(overflow(sorted, last, ['length'], [], [], [['1']]), sorted.view, sorted.ctx, 'all', 'v')).toBeNull();
    expect(holdPaste(overflow(s, 'st:1:4', ['x'], ['st:1:4'], ['st:2:0'], [['1'], ['2']]), s.view, s.ctx, 'stations', 'v')).toBeNull();
  });
});

describe('values that cannot be written', () => {
  it('a bad reading blocks the modes that use it, with its text and reason', () => {
    const s = setup();
    const o = fourLengths(s);
    o.lines[2] = [{ text: '7.9?' }];
    const paste = hold(s, o);
    expect(stageOf(s, paste, 'fit').problems).toEqual([]);
    const [p] = stageOf(s, paste, 'spill').problems;
    expect(p).toMatchObject({ rowKey: 'sh:2:201', state: 'invalid', text: '7.9?', reason: 'dataWorkspace.invalidValue' });
    o.lines[2] = [{ text: '0' }];
    expect(stageOf(s, hold(s, o), 'append').problems[0]).toMatchObject({ rowKey: 'draft:shot:1', colKey: 'length', state: 'invalid', reason: 'dataTable.validation.nonPositiveLength' });
  });

  it('a frozen shot is locked, not corrected', () => {
    const s = setup();
    const paste = hold(s, overflow(s, 'sh:2:202', ['length'], ['sh:2:202'], ['sh:3:301'], [['1'], ['2']]));
    const stage = stageOf(s, paste, 'spill');
    expect(stage.problems).toMatchObject([{ rowKey: 'sh:3:301', state: 'locked', reason: 'dataWorkspace.skipped.frozen' }]);
    expect(stage.edits.map((e) => e.row.key)).toEqual(['sh:2:202']);
  });

  it('nextProblem walks the cells to fix in reading order and wraps', () => {
    const s = setup();
    const stage = stageOf(s, hold(s, fourLengths(s)), 'append');
    const step = (after?: { rowKey: string; colKey: string }) => {
      const p = nextProblem(stage, SHOWN, after)!;
      return `${p.rowKey} ${p.colKey}`;
    };
    expect(step()).toBe('draft:shot:1 azimuth');
    expect(step({ rowKey: 'sh:1:103', colKey: 'length' })).toBe('draft:shot:1 azimuth');
    expect(step({ rowKey: 'draft:shot:1', colKey: 'depth_out' })).toBe('draft:shot:2 azimuth');
    expect(step({ rowKey: 'draft:shot:2', colKey: 'depth_out' })).toBe('draft:shot:1 azimuth');
  });
});

describe('whole rows, stations and credits', () => {
  it('a full row is a complete shot', () => {
    const s = setup();
    const cols: DataColumnKey[] = ['length', 'azimuth', 'depth_in', 'depth_out', 'left', 'right', 'up', 'down', 'kind', 'comment'];
    const line = ['6.5', '120', '2', '3', '0.5', '1', '', '2', 'J', 'silt'];
    const stage = stageOf(s, hold(s, overflow(s, 'sh:1:104', cols, ['sh:1:104'], ['sh:2:201'], [line, line])), 'append');
    expect(stage.problems).toEqual([]);
    expect(stage.creates).toEqual([
      { type: 'create_shot', line_id: 1, shot: {
        length: 6.5, azimuth_in: 120, azimuth_out: 120, depth_in: 2, depth_out: 3, pitch_in: null, pitch_out: null,
        left: 0.5, right: 1, up: null, down: 2, comment: 'silt', kind: 'Jump', marker_index: null, temperature: null,
      } },
    ]);
  });

  it('comments past the end alternate new shot, new station; the shots still need readings', () => {
    const s = setup();
    const paste = hold(s, overflow(s, 'st:1:4', ['comment'], ['st:1:4'], ['st:2:0', 'sh:2:201'], [['a'], ['b'], ['c']]));
    expect(paste.append).toEqual([{ line: 1, slot: 'shot', step: 1 }, { line: 2, slot: 'station', step: 1 }]);
    const stage = stageOf(s, paste, 'append');
    expect(stage.rows.filter((r) => r.kind === 'append').map((r) => r.key)).toEqual(['draft:shot:1', 'draft:station:1']);
    expect(stage.creates).toEqual([{ type: 'set_station_comment', station_ref: { line_id: 1, station_index: 5 }, comment: 'c' }]);
    expect(stage.problems).toHaveLength(4);
  });

  it('station names past the end name the new stations, and the ones after them', () => {
    const s = setup();
    const paste = hold(s, overflow(s, 'st:1:4', ['name'], ['st:1:4'], ['st:2:0', 'st:2:1'], [['T1'], ['T7'], ['']]));
    const names = (p: StagedPaste) =>
      stageOf(s, p, 'append').rows.flatMap((r) => (r.kind === 'append' ? [[r.key, r.from, r.to]] : []));
    // From T1 on: the paste renames the line's last station too.
    expect(names(paste)).toEqual([
      ['draft:shot:1', 'T1', 'T7'], ['draft:station:1', 'T1', 'T7'], ['draft:shot:2', 'T7', 'T8'], ['draft:station:2', 'T7', 'T8'],
    ]);
    const unnamed = hold(s, overflow(s, 'st:1:4', ['name'], ['st:1:4'], ['st:2:0', 'st:2:1'], [['T1'], [''], ['T2']]));
    expect(names(unnamed).slice(0, 2)).toEqual([['draft:shot:1', 'T1', 'T2'], ['draft:station:1', 'T1', 'T2']]);
  });

  it('a blank row among whole shots is a new shot to fill in, not the station between two', () => {
    const s = setup();
    const cols: DataColumnKey[] = ['length', 'comment'];
    const o = overflow(s, 'sh:1:104', cols, ['sh:1:104'], ['sh:2:201', 'sh:2:202'], [['1', 'a'], ['', ''], ['3', 'c']], { needs: [0, 1] });
    expect(hold(s, o).append).toEqual([{ line: 1, slot: 'shot', step: 1 }, { line: 2, slot: 'shot', step: 2 }]);
    // Copied with its station rows, it is that station.
    expect(hold(s, { ...o, needs: null }).append).toEqual([{ line: 1, slot: 'shot', step: 1 }, { line: 2, slot: 'shot', step: 2 }]);
    const own = overflow(s, 'sh:1:104', cols, ['sh:1:104'], ['st:2:0'], [['1', 'a'], ['', 'knot']]);
    expect(hold(s, own).append).toEqual([{ line: 1, slot: 'shot', step: 1 }]);
  });

  it('a leg pasted beside its average wins, and the average cell shows what the legs make', () => {
    const s = setup();
    const cols: DataColumnKey[] = ['length', 'azimuth', 'azimuth_in', 'azimuth_out', 'depth_in', 'depth_out'];
    const o = overflow(s, 'sh:1:104', cols, ['sh:1:104'], ['sh:2:201', 'sh:2:202'], [
      ['1', '1', '1', '1', '1', '1'], ['2', '100', '90', '', '1', '1'], ['3', '100', '90', '94', '1', '1'],
    ]);
    const stage = stageOf(s, hold(s, o), 'append');
    expect(stage.creates).toMatchObject([
      { shot: { azimuth_in: 90, azimuth_out: 90 } },
      { shot: { azimuth_in: 90, azimuth_out: 94 } },
    ]);
    expect([1, 2].map((n) => cell(stage, `draft:shot:${n}`, 'azimuth')?.text)).toEqual(['90.0', '92.0']);
  });

  it('a surveyor given for one new shot keeps the explorers and date of the shot before', () => {
    const lines = LINES.map((l) => (l.id !== 1 ? l : {
      ...l,
      shots: l.shots.map((shot) => ({ ...shot, credit: { surveyors: [{ name: 'Ana' }], explorers: [{ name: 'Ben' }], date: '2026-01-02' } })),
    })) as typeof LINES;
    const s = setup({}, { project: makeProject(lines) });
    const cols: DataColumnKey[] = ['length', 'azimuth', 'depth_in', 'depth_out', 'surveyors'];
    const o = overflow(s, 'sh:1:104', cols, ['sh:1:104'], ['sh:2:201'], [['1', '1', '1', '1', 'Ana'], ['1', '1', '1', '1', 'Cleo']]);
    const stage = stageOf(s, hold(s, o), 'append', [...SHOWN, 'surveyors', 'explorers']);
    expect((stage.creates[0] as { shot: { credit: unknown } }).shot.credit).toMatchObject({
      surveyors: [{ name: 'Cleo' }], explorers: [{ name: 'Ben' }], date: '2026-01-02',
    });
    expect(cell(stage, 'draft:shot:1', 'explorers')).toMatchObject({ state: 'inherited', text: 'Ben' });
    // The same people again is no change.
    expect(cell(stage, 'sh:1:104', 'surveyors')).toMatchObject({ state: 'same' });

    // The shot before gets its credit in this very paste: that is what is carried on.
    o.lines[0]![4] = { text: 'Dora' };
    o.lines[1]![4] = { text: '' };
    const carried = stageOf(s, hold(s, o), 'append', [...SHOWN, 'surveyors', 'explorers']);
    expect(cell(carried, 'draft:shot:1', 'surveyors')).toMatchObject({ state: 'inherited', text: 'Dora' });
    expect((carried.creates[0] as { shot: object }).shot).not.toHaveProperty('credit');
  });

  it('a very long paste is placed and laid out too', () => {
    const s = setup();
    const n = 200_000;
    const o = overflow(s, 'sh:1:104', ['length'], ['sh:1:104'], [], Array.from({ length: n }, () => ['1']));
    expect(hold(s, o).append).toHaveLength(n - 1);
    const [first, ...rest] = s.view.rows;
    const added = new Array<DataRow>(n).fill(first!);
    const rows = withRowsAt(s.view.rows, 1, added);
    expect(rows).toHaveLength(n + 1 + rest.length);
    expect([rows[0], rows[n], rows[n + 1]]).toEqual([first, first, rest[0]]);
  });

  it("the grid's own copy keeps full precision, and a cut empties the cells whose value has a place", () => {
    const s = setup();
    const o = overflow(s, 'sh:1:104', ['comment'], ['sh:1:104'], ['sh:2:201'], [['x'], ['y']]);
    o.lines = [
      [{ text: 'Entrance squeeze', source: { value: 'Entrance squeeze', colKey: 'comment' }, cut: { row: rowOf(s.view, 'sh:1:101'), colKey: 'comment' } }],
      [{ text: 'Junction', source: { value: 'Junction', colKey: 'comment' }, cut: { row: rowOf(s.view, 'st:1:2'), colKey: 'comment' } }],
    ];
    const paste = hold(s, o);
    expect(stageOf(s, paste, 'fit').cutSources).toEqual([{ rowKey: 'sh:1:101', colKey: 'comment' }]);
    expect(stageOf(s, paste, 'spill').cutSources).toHaveLength(2);

    const n = fourLengths(s);
    n.lines[0] = [{ text: '8.3', source: { value: 8.25125, colKey: 'length' } }];
    expect(stageOf(s, hold(s, n)).edits[0]!.value).toBe(8.25125);
  });
});

it('columnsToReveal: the hidden readings a new shot needs, one azimuth is enough', () => {
  expect(columnsToReveal([])).toEqual([]);
  expect(columnsToReveal(['depth_out', 'left', 'azimuth'])).toEqual(['depth_out']);
  expect(columnsToReveal(['azimuth', 'azimuth_in', 'azimuth_out'])).toEqual(['azimuth']);
});

it('placedRowsVersion: a reversed line keeps its row keys, not the stations they stand on', () => {
  const { ctx, view } = setup({ filters: { ...EMPTY_FILTERS, rowTypes: 'stations', scope: { groupIds: [], lineIds: [1], heldLineIds: [] } } });
  const reversed = { ...ctx.data, stationIds: ctx.data.stationIds.slice() };
  const own = view.rows.flatMap((r) => (r.kind === 'station' ? [r.g] : []));
  own.forEach((g, i) => (reversed.stationIds[g] = ctx.data.stationIds[own[own.length - 1 - i]!]!));
  const rows = buildDataRows(reversed, { showLineHeaders: true }).filter((r) => r.lineId === 1 && r.kind !== 'shot');
  expect(rowsVersionOf(rows)).toBe(rowsVersionOf(view.rows));
  expect(placedRowsVersion(rows, reversed)).not.toBe(placedRowsVersion(view.rows, ctx.data));
  expect(placedRowsVersion(view.rows, ctx.data)).toBe(placedRowsVersion([...view.rows], { ...ctx.data }));
});

/**
 * Edited rows stay: the filters, the find's narrowing and the sort run when
 * they are set or reapplied, and `buildDataView` carries the list it showed
 * over to each new state of the data.
 */
import { describe, expect, it } from 'vitest';
import { buildDataView, type DataViewInput } from '../view';
import { rowOrigins } from '../applied';
import { EMPTY_FILTERS, EMPTY_QUICK_FILTERS, EMPTY_SEARCH } from '../../store';
import type { DataView, FilterCondition, FilterState, SearchState } from '../../types';
import type { Project } from '../../../../types/project';
import { keys, makeColumns, makeCtx, makeData, makeRows, viewState, warning, type CtxOpts, type LineSeed } from './fixtures';

const COLUMNS = makeColumns();

/** Two lines; line 1 has the 320 m typo between 3->4, line 2 a real 60 m shot. */
const survey = (typo = 320): LineSeed[] => [
  {
    id: 1,
    name: 'Main',
    shots: [{ length: 10 }, { length: 9, comment: 'sump' }, { length: 8 }, { length: typo, comment: 'Check tie-off' }, { length: 7 }],
  },
  { id: 2, name: 'Side', shots: [{ length: 5 }, { length: 60 }] },
];

const longerThan = (value: string, colKey: FilterCondition['colKey'] = 'length'): FilterState => ({
  ...EMPTY_FILTERS,
  conditions: [{ id: 'c', colKey, op: 'gt', value }],
});
const search = (patch: Partial<SearchState>): SearchState => ({ ...EMPTY_SEARCH, open: true, ...patch });

/** The workspace's loop: each state of the survey is built on the last list. */
function table(initial: Partial<DataViewInput>, ctxOpts: CtxOpts = {}) {
  let input = viewState(initial);
  let lines = survey();
  let opts = ctxOpts;
  let basis = 'measured';
  let view: DataView | null = null;
  let project = {} as Project;
  let ctx = { ...makeCtx(makeData(lines), opts), basis, project };
  const build = () => {
    view = buildDataView(makeRows(ctx.data, { headers: true }), COLUMNS, ctx, input, view?.applied ?? null);
    return view;
  };
  const rebuild = () => {
    ctx = { ...makeCtx(makeData(lines), opts), basis, project };
    return build();
  };
  build();
  return {
    view: () => view!,
    set: (patch: Partial<DataViewInput>) => {
      input = { ...input, ...patch };
      return build();
    },
    edit: (next: LineSeed[] | ((l: LineSeed[]) => void), ctxNext: CtxOpts = opts) => {
      if (Array.isArray(next)) lines = next;
      else {
        lines = structuredClone(lines);
        next(lines);
      }
      opts = ctxNext;
      return rebuild();
    },
    /** Values that move because they are read another way, with or without an
     *  edit in the same step (a new project object). */
    readAs: (nextBasis: string, change: (l: LineSeed[]) => void, edited = false) => {
      basis = nextBasis;
      lines = structuredClone(lines);
      change(lines);
      if (edited) project = {} as Project;
      return rebuild();
    },
    reapplyFilters: () => {
      input = { ...input, filterRun: input.filterRun + 1 };
      return build();
    },
    reapplySort: () => {
      input = { ...input, sortRun: input.sortRun + 1 };
      return build();
    },
  };
}

const setLength = (line: number, shot: number, length: number) => (l: LineSeed[]) => {
  l[line]!.shots[shot]!.length = length;
};
const TYPO = 'sh:1:100004';
const LONG = ['sec:1', 'st:1:3', TYPO, 'st:1:4', 'sec:2', 'st:2:1', 'sh:2:200002', 'st:2:2'];

describe('an edit and the filters', () => {
  it('keeps the corrected shot and its two stations, and says what it was', () => {
    const t = table({ filters: longerThan('50') });
    expect(keys(t.view().rows)).toEqual(LONG);
    expect(t.view().editedRows.size).toBe(0);
    const v = t.edit(setLength(0, 3, 12));
    expect(keys(v.rows)).toEqual(LONG);
    expect(v.editedRows.get(TYPO)).toEqual({ unmatched: 'self', misplaced: false, was: [{ colKey: 'length', text: '320.0' }] });
    // The stations came with the shot and stay with it: no value of theirs changed.
    expect(v.editedRows.get('st:1:3')).toEqual({ unmatched: 'beside', misplaced: false, was: [] });
    expect(v.editedRows.get('st:1:4')?.unmatched).toBe('beside');
    expect(v.editedRows.has('sh:2:200002')).toBe(false);
    expect(v.filteredCount).toBe(6);
  });

  it('keeps the list when the last match is corrected; Reapply empties it', () => {
    const t = table({ filters: { ...longerThan('50'), scope: { groupIds: [], lineIds: [1], heldLineIds: [] } } });
    const list = keys(t.view().rows);
    expect(keys(t.edit(setLength(0, 3, 12)).rows)).toEqual(list);
    const v = t.reapplyFilters();
    expect(v.rows).toEqual([]);
    expect(v.editedRows.size).toBe(0);
    expect(v.filteredCount).toBe(0);
  });

  it('undo matches again and clears the note, redo brings it back', () => {
    const t = table({ filters: longerThan('50') });
    t.edit(setLength(0, 3, 12));
    expect(t.edit(setLength(0, 3, 320)).editedRows.size).toBe(0);
    const redone = t.edit(setLength(0, 3, 12));
    expect(redone.editedRows.get(TYPO)?.was).toEqual([{ colKey: 'length', text: '320.0' }]);
  });

  it('names the value it last matched with, through several corrections', () => {
    const t = table({ filters: longerThan('50') });
    t.edit(setLength(0, 3, 100));
    t.edit(setLength(0, 3, 12));
    const v = t.edit(setLength(0, 3, 1.2));
    expect(v.editedRows.get(TYPO)?.was).toEqual([{ colKey: 'length', text: '100.0' }]);
  });

  it('shows a row that starts to match at once', () => {
    const t = table({ filters: longerThan('50') });
    const v = t.edit(setLength(0, 0, 77));
    expect(keys(v.rows).slice(0, 4)).toEqual(['sec:1', 'st:1:0', 'sh:1:100001', 'st:1:1']);
    expect(v.editedRows.size).toBe(0);
  });

  it('setting the filters again runs them again; the same filters, a sort, a collapse do not', () => {
    const t = table({ filters: longerThan('50') });
    t.edit(setLength(0, 3, 12));
    expect(t.set({ filters: { ...longerThan('50') } }).editedRows.has(TYPO)).toBe(true);
    expect(t.set({ sort: { colKey: 'length', dir: 'desc' } }).editedRows.has(TYPO)).toBe(true);
    expect(t.set({ sort: null }).editedRows.has(TYPO)).toBe(true);
    const collapsed = t.set({ collapsedLines: [1] });
    expect(keys(collapsed.rows)).toEqual(['sec:1', ...LONG.slice(4)]);
    expect(collapsed.editedRows.size).toBe(0);
    expect(keys(t.set({ collapsedLines: [] }).rows)).toEqual(LONG);
    expect(keys(t.set({ filters: longerThan('55') }).rows)).toEqual(LONG.slice(4));
  });

  it('keeps rows other filters let in: a comment, an issue, a station value', () => {
    const comments = table({ filters: { ...EMPTY_FILTERS, quick: { ...EMPTY_QUICK_FILTERS, comments: true } } });
    const cleared = comments.edit((l) => { l[0]!.shots[3]!.comment = undefined; });
    expect(cleared.editedRows.get(TYPO)).toMatchObject({ unmatched: 'self', was: [{ colKey: 'comment', text: 'Check tie-off' }] });

    const issues = table(
      { filters: { ...EMPTY_FILTERS, quick: { ...EMPTY_QUICK_FILTERS, issues: true } } },
      { warnings: [warning(1, 100004)] },
    );
    const resolved = issues.edit(setLength(0, 3, 12), { warnings: [] });
    // No column holds the issue, so there is no old value to show.
    expect(resolved.editedRows.get(TYPO)).toEqual({ unmatched: 'self', misplaced: false, was: [] });

    const deep = table({ filters: longerThan('4', 'depth') });
    const shallow = deep.edit((l) => { l[0]!.z = [0, 1, 2, 3, 4, 2]; });
    expect(shallow.editedRows.get('st:1:5')).toMatchObject({ unmatched: 'self', was: [{ colKey: 'depth', text: '5.0' }] });
    expect(shallow.editedRows.get('sh:1:100005')?.unmatched).toBe('beside');
  });

  it('lists every value that fails, each as it last matched', () => {
    const filters = { ...EMPTY_FILTERS, conditions: [...longerThan('50').conditions, { id: 'd', colKey: 'comment' as const, op: 'contains' as const, value: 'tie' }] };
    const t = table({ filters });
    t.edit(setLength(0, 3, 12));
    const v = t.edit((l) => { l[0]!.shots[3]!.comment = 'Fixed'; });
    expect(v.editedRows.get(TYPO)?.was).toEqual([{ colKey: 'length', text: '320.0' }, { colKey: 'comment', text: 'Check tie-off' }]);
  });

  it('says so when the cell was empty before', () => {
    const t = table({ filters: { ...EMPTY_FILTERS, rowTypes: 'shots', conditions: [{ id: 'e', colKey: 'comment', op: 'empty', value: '' }] } });
    const v = t.edit((l) => { l[0]!.shots[0]!.comment = 'Now noted'; });
    expect(v.editedRows.get('sh:1:100001')?.was).toEqual([{ colKey: 'comment', text: '' }]);
  });

  it('follows a kept station when a shot before it is deleted, and drops a deleted shot', () => {
    const t = table({ filters: longerThan('50') });
    t.edit(setLength(0, 3, 12));
    // makeData numbers shots by position, so delete by re-keying: line 1 loses its first shot.
    const lines = survey(12);
    const data = makeData(lines);
    const rows = makeRows(data, { headers: true });
    const without = rows.filter((r) => r.key !== 'sh:1:100001' && r.key !== 'st:1:0').map((r) => (
      r.lineId !== 1 ? r
        : r.kind === 'station' ? { ...r, key: `st:1:${r.stationIndex - 1}`, stationIndex: r.stationIndex - 1 }
          : r.kind === 'shot' ? { ...r, shotIndex: r.shotIndex - 1 } : r));
    const v = buildDataView(without, COLUMNS, { ...makeCtx(data), basis: 'measured' }, viewState({ filters: longerThan('50') }), t.view().applied);
    expect(keys(v.rows).slice(0, 4)).toEqual(['sec:1', 'st:1:2', TYPO, 'st:1:3']);
    expect([...v.editedRows.keys()]).toEqual(['st:1:2', TYPO, 'st:1:3']);

    const gone = buildDataView(without.filter((r) => r.key !== TYPO), COLUMNS, { ...makeCtx(data), basis: 'measured' }, viewState({ filters: longerThan('50') }), v.applied);
    expect(keys(gone.rows)).toEqual(LONG.slice(4));
    expect(gone.editedRows.size).toBe(0);
  });

  it('does not call a change of geometry or decimals an edit, and keeps what an edit already held', () => {
    const t = table({ filters: longerThan('50') });
    t.edit(setLength(1, 1, 20));
    // Closure-adjusted coordinates, other decimals: values move, nobody edited.
    const v = t.readAs('adjusted', setLength(0, 3, 12));
    expect(keys(v.rows)).toEqual(LONG.slice(4));
    expect([...v.editedRows.keys()]).toEqual(LONG.slice(5));
  });

  it('an edit in the same step as such a change still keeps the row', () => {
    const t = table({ filters: longerThan('50'), sort: { colKey: 'length', dir: 'desc' } });
    const v = t.readAs('adjusted', setLength(0, 3, 12), true);
    expect(keys(v.rows)[0]).toBe(TYPO);
    expect(v.editedRows.get(TYPO)).toMatchObject({ unmatched: 'self', misplaced: true });
  });

  it('never lists a row that was not in the list: an unlisted one has nothing to keep', () => {
    const longWithNote = { ...longerThan('50'), quick: { ...EMPTY_QUICK_FILTERS, comments: true } };
    const t = table({ filters: longWithNote });
    expect(keys(t.view().rows)).toEqual(['sec:1', TYPO]);
    // 60 m without a comment: not listed. It is corrected first, commented after.
    t.edit(setLength(1, 1, 6));
    const v = t.edit((l) => { l[1]!.shots[1]!.comment = 'Measured again'; });
    expect(keys(v.rows)).toEqual(['sec:1', TYPO]);
  });

  it('keeps a commented station listed for the uncommented long shot beside it', () => {
    const t = table({ filters: { ...longerThan('50'), quick: { ...EMPTY_QUICK_FILTERS, comments: true } } });
    t.edit((l) => { l[1]!.stationComments = { 1: 'Silt' }; });
    expect(keys(t.view().rows)).toEqual(['sec:1', TYPO, 'sec:2', 'st:2:1']);
    const v = t.edit(setLength(1, 1, 6));
    expect(keys(v.rows)).toEqual(['sec:1', TYPO, 'sec:2', 'st:2:1']);
    expect(v.editedRows.get('st:2:1')?.unmatched).toBe('beside');
  });

  it('remembers nothing while nothing filters, narrows or sorts', () => {
    const t = table({});
    expect(t.view().applied).toBeNull();
    expect(t.edit(setLength(0, 3, 12)).editedRows.size).toBe(0);
  });
});

describe('an edit and the find', () => {
  it('keeps a row "only rows with matches" listed; a new query, or Reapply, lets it go', () => {
    const t = table({ search: search({ query: 'sump', onlyMatchingRows: true }) });
    expect(keys(t.view().rows)).toEqual(['sec:1', 'sh:1:100002']);
    const v = t.edit((l) => { l[0]!.shots[1]!.comment = 'siphon'; });
    expect(keys(v.rows)).toEqual(['sec:1', 'sh:1:100002']);
    expect(v.matches).toEqual([]);
    expect(v.editedRows.get('sh:1:100002')).toEqual({ unmatched: 'self', misplaced: false, was: [{ colKey: 'comment', text: 'sump' }] });
    expect(t.reapplyFilters().rows).toEqual([]);

    const typed = table({ search: search({ query: 'sump', onlyMatchingRows: true }) });
    typed.edit((l) => { l[0]!.shots[1]!.comment = 'siphon'; });
    expect(typed.set({ search: search({ query: 'sum', onlyMatchingRows: true }) }).rows).toEqual([]);
  });

  it('keeps it when a column is moved or an unrelated one hidden; hiding the matching column is no edit', () => {
    const t = table({ search: search({ query: 'sump', onlyMatchingRows: true }) });
    t.edit((l) => { l[0]!.shots[1]!.comment = 'siphon'; l[1]!.shots[0]!.comment = 'sump'; });
    const listed = ['sec:1', 'sh:1:100002', 'sec:2', 'sh:2:200001'];
    expect(keys(t.set({ columnOrder: ['comment', 'length'] }).rows)).toEqual(listed);
    expect(keys(t.set({ hiddenColumns: ['azimuth'] }).rows)).toEqual(listed);
    // The match on line 2 is no longer searched; nobody edited it.
    const v = t.set({ hiddenColumns: ['azimuth', 'comment'] });
    expect(keys(v.rows)).toEqual(listed.slice(0, 2));
  });

  it('keeps a filtered-out row that "search all rows" showed', () => {
    const t = table({ filters: { ...EMPTY_FILTERS, scope: { groupIds: [], lineIds: [2], heldLineIds: [] } }, search: search({ query: 'tie-off', rowScope: 'all' }) });
    expect(t.view().revealedRowKeys.has(TYPO)).toBe(true);
    const v = t.edit((l) => { l[0]!.shots[3]!.comment = 'Fixed'; });
    expect(keys(v.rows)).toContain(TYPO);
    expect(v.editedRows.get(TYPO)?.unmatched).toBe('self');
  });

  it('does not hold rows by a find that narrows nothing', () => {
    const t = table({ filters: longerThan('50'), search: search({ query: 'tie-off' }) });
    expect(t.edit((l) => { l[0]!.shots[3]!.comment = 'Fixed'; }).editedRows.size).toBe(0);
  });
});

describe('an edit and the sort', () => {
  const byLength = { rowTypes: 'shots' as const };
  const sorted = () => table({ filters: { ...EMPTY_FILTERS, ...byLength }, sort: { colKey: 'length', dir: 'desc' } });
  const ORDER = [TYPO, 'sh:2:200002', 'sh:1:100001', 'sh:1:100002', 'sh:1:100003', 'sh:1:100005', 'sh:2:200001'];

  it('keeps the edited row where it was, with the old value; Reapply moves it', () => {
    const t = sorted();
    expect(keys(t.view().rows)).toEqual(ORDER);
    const v = t.edit(setLength(0, 3, 9.5));
    expect(keys(v.rows)).toEqual(ORDER);
    expect([...v.editedRows]).toEqual([[TYPO, { unmatched: null, misplaced: true, was: [{ colKey: 'length', text: '320.0' }] }]]);
    const again = t.reapplySort();
    expect(keys(again.rows)).toEqual(['sh:2:200002', 'sh:1:100001', TYPO, ...ORDER.slice(3)]);
    expect(again.editedRows.size).toBe(0);
  });

  it('says nothing about an edit that leaves the row in its place', () => {
    const t = sorted();
    expect(t.edit(setLength(0, 3, 300)).editedRows.size).toBe(0);
  });

  it('names only the rows that are out of place among several edited ones', () => {
    const t = sorted();
    // 60 -> 61 stays second; 10 -> 6 belongs further down.
    const v = t.edit((l) => { setLength(1, 1, 61)(l); setLength(0, 0, 6)(l); });
    expect([...v.editedRows.keys()]).toEqual(['sh:1:100001']);
    // Two edited neighbours that only changed places with each other.
    const swap = sorted().edit((l) => { setLength(0, 0, 9)(l); setLength(0, 1, 10)(l); });
    expect([...swap.editedRows.keys()]).toEqual(['sh:1:100001', 'sh:1:100002']);
    // Both at once.
    const all = sorted().edit((l) => { setLength(0, 0, 9)(l); setLength(0, 1, 10)(l); setLength(0, 3, 1)(l); });
    expect([...all.editedRows.keys()].sort()).toEqual(['sh:1:100001', 'sh:1:100002', TYPO]);
  });

  it('gives a row edited while a filter hid it its sorted place when it shows', () => {
    const t = table({ filters: { ...EMPTY_FILTERS, rowTypes: 'shots', scope: { groupIds: [], lineIds: [2], heldLineIds: [] } }, sort: { colKey: 'length', dir: 'desc' } });
    t.edit(setLength(0, 3, 1));
    const v = t.set({ filters: { ...EMPTY_FILTERS, rowTypes: 'shots' } });
    expect(keys(v.rows).pop()).toBe(TYPO);
    expect(v.editedRows.size).toBe(0);
  });

  it('undo clears the note; another column or direction sorts afresh', () => {
    const t = sorted();
    t.edit(setLength(0, 3, 9.5));
    expect(t.edit(setLength(0, 3, 320)).editedRows.size).toBe(0);
    t.edit(setLength(0, 3, 9.5));
    const v = t.set({ sort: { colKey: 'length', dir: 'asc' } });
    expect(keys(v.rows).indexOf(TYPO)).toBe(4);
    expect(v.editedRows.size).toBe(0);
  });

  it('a kept row under a filter and a sort has both notes and one old value', () => {
    const t = table({ filters: longerThan('50'), sort: { colKey: 'length', dir: 'desc' } });
    const v = t.edit(setLength(0, 3, 12));
    expect(keys(v.rows)[0]).toBe(TYPO);
    expect(v.editedRows.get(TYPO)).toEqual({ unmatched: 'self', misplaced: true, was: [{ colKey: 'length', text: '320.0' }] });
    // Reapplying one leaves the other alone.
    const resorted = t.reapplySort();
    expect(keys(resorted.rows).indexOf(TYPO)).toBe(1);
    expect(resorted.editedRows.get(TYPO)).toMatchObject({ unmatched: 'self', misplaced: false });
  });
});

describe('rowOrigins', () => {
  const rows = (ids: number[]) => {
    const list = makeRows(makeData([{ id: 1, name: 'A', shots: ids.map(() => ({ length: 1 })) }]));
    return list.map((r) => (r.kind === 'shot' ? { ...r, key: `sh:1:${ids[r.shotIndex]}`, shotId: ids[r.shotIndex]! } : r));
  };
  const map = (before: number[], after: number[]) => {
    const [b, a] = [rows(before), rows(after)];
    const from = rowOrigins(b, a);
    return a.map((r, i) => `${r.key}<${b[from(i)]?.key ?? 'new'}`);
  };

  it('is the identity for the same rows', () => {
    expect(map([1, 2], [1, 2])).toEqual(['st:1:0<st:1:0', 'sh:1:1<sh:1:1', 'st:1:1<st:1:1', 'sh:1:2<sh:1:2', 'st:1:2<st:1:2']);
  });

  it('follows stations past an inserted or removed shot by the shots they join', () => {
    // Shot 9 splits shot 1 -> 2: one station is new, none is claimed twice.
    expect(map([1, 2], [1, 9, 2])).toEqual([
      'st:1:0<st:1:0', 'sh:1:1<sh:1:1', 'st:1:1<new', 'sh:1:9<new', 'st:1:2<st:1:1', 'sh:1:2<sh:1:2', 'st:1:3<st:1:2',
    ]);
    expect(map([1, 2, 3], [2, 3])).toEqual(['st:1:0<st:1:1', 'sh:1:2<sh:1:2', 'st:1:1<st:1:2', 'sh:1:3<sh:1:3', 'st:1:2<st:1:3']);
    expect(map([1], [1, 2])).toEqual(['st:1:0<st:1:0', 'sh:1:1<sh:1:1', 'st:1:1<st:1:1', 'sh:1:2<new', 'st:1:2<new']);
  });
});

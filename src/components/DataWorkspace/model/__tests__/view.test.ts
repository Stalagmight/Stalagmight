import { describe, expect, it, vi } from 'vitest';
import { buildDataView } from '../view';
import { sortRows } from '../sort';
import { EMPTY_FILTERS, EMPTY_QUICK_FILTERS, EMPTY_SEARCH } from '../../store';
import { ROW_NAME_KEY, type DataColumnDef, type DataEntityRow, type SearchState, type StationRow } from '../../types';
import { rowNameSearchText } from '../search';
import { rowFullName } from '../rowNames';
import { keys, makeColumns, makeCtx, makeData, makeRows, viewState, type LineSeed } from './fixtures';
import { linesOnly } from '../lineScope';

const LINES: LineSeed[] = [
  {
    id: 1,
    name: 'Main',
    shots: [
      { length: 10, azimuth: 0, comment: 'sump entrance' },
      { length: 35, azimuth: 90 },
      { length: 5, azimuth: 180 },
    ],
    stationComments: { 2: 'Sump two' },
    stationNames: { 0: 'ENT' },
  },
  {
    id: 2,
    name: 'Side',
    shots: [{ length: 12, comment: 'sump' }, { length: 50 }],
  },
];

function setup(opts: { headers?: boolean; ctx?: Parameters<typeof makeCtx>[1] } = {}) {
  const data = makeData(LINES);
  const rows = makeRows(data, { headers: opts.headers ?? true });
  const ctx = makeCtx(data, opts.ctx);
  const columns = makeColumns();
  return { data, rows, ctx, columns };
}

const search = (query: string, patch: Partial<SearchState> = {}): SearchState => ({
  ...EMPTY_SEARCH,
  open: true,
  query,
  ...patch,
});

describe('buildDataView - filters and collapse', () => {
  it('no state: every row in survey order, counts, survey order', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState());
    expect(keys(v.rows)).toEqual(keys(rows));
    expect(v.totalCount).toBe(12);
    expect(v.filteredCount).toBe(12);
    expect(v.surveyOrder).toBe(true);
    expect(v.matches).toEqual([]);
    expect(v.revealedRowKeys.size).toBe(0);
  });

  it('keeps a header only when its line shows a row', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) } }));
    expect(keys(v.rows)).toEqual(['sec:2', 'st:2:0', 'sh:2:200001', 'st:2:1', 'sh:2:200002', 'st:2:2']);
    expect(v.filteredCount).toBe(5);
    expect(v.totalCount).toBe(12);
  });

  it('a collapsed line shows only its header; filteredCount is unchanged', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ collapsedLines: [1] }));
    expect(keys(v.rows).slice(0, 2)).toEqual(['sec:1', 'sec:2']);
    expect(v.filteredCount).toBe(12);
  });

  it('collapse is ignored when there are no headers to expand from', () => {
    const { rows, ctx, columns } = setup({ headers: false });
    const v = buildDataView(rows, columns, ctx, viewState({ collapsedLines: [1] }));
    expect(v.rows).toHaveLength(12);
  });

  it('collapse is ignored while sorted (the headers are gone)', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ collapsedLines: [1], sort: { colKey: 'length', dir: 'asc' } }));
    expect(v.rows).toHaveLength(12);
  });

  it('a collapsed line whose rows all fail the filters loses its header', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ collapsedLines: [1], filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) } }),
    );
    expect(keys(v.rows)[0]).toBe('sec:2');
  });

  it('navigation reveals show hidden rows and list them as revealed', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) }, revealRowKeys: ['st:1:1', 'sh:2:200001'] }),
    );
    expect(keys(v.rows)).toEqual([
      'sec:1',
      'st:1:1',
      'sec:2',
      'st:2:0',
      'sh:2:200001',
      'st:2:1',
      'sh:2:200002',
      'st:2:2',
    ]);
    expect([...v.revealedRowKeys]).toEqual(['st:1:1']);
  });
});

describe('buildDataView - row name search', () => {
  const nameMatches = (v: ReturnType<typeof buildDataView>) =>
    v.matches.filter((m) => m.colKey === ROW_NAME_KEY).map((m) => [m.rowKey, m.start, m.end]);

  it('finds a line by name through its rows, read-only, with the Line column hidden', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('side'), hiddenColumns: ['line'] }));
    // The gutter shows only the name ("0"): the hit is in the name with its line after it.
    const at = (key: string) => rowNameSearchText(ctx, rows.find((r) => r.key === key) as DataEntityRow).indexOf('Side');
    expect(nameMatches(v)).toEqual(
      ['st:2:0', 'sh:2:200001', 'st:2:1', 'sh:2:200002', 'st:2:2'].map((key) => [key, at(key), at(key) + 4]),
    );
    expect(v.matches.every((m) => m.colKey !== ROW_NAME_KEY || m.lockReason === 'computed')).toBe(true);
    expect(v.matchIndex.get('st:2:1')!.get(ROW_NAME_KEY)).toHaveLength(1);
    // Never a revealed column: the gutter is always shown.
    expect(v.revealedColumns.size).toBe(0);
  });

  it('matches the name, else the Station ID, else the name with its line, once per row', () => {
    const { rows, ctx, columns } = setup();
    const row = (key: string) => rows.find((r) => r.key === key) as DataEntityRow;
    const id = ctx.data.stationIds[(row('st:2:1') as StationRow).g]!;
    expect(rowNameSearchText(ctx, row('st:2:1'))).toBe(`1\n#${id}\nSide / 1`);
    // A shot has no Station ID: its part is empty.
    expect(rowNameSearchText(ctx, row('sh:2:200002'))).toBe('1 → 2\n\nSide: 1 → 2');
    const find = (query: string) =>
      nameMatches(buildDataView(rows, columns, ctx, viewState({ search: search(query), hiddenColumns: ['line'] })));
    expect(find(`#${id}`)).toEqual([['st:2:1', 2, 2 + `#${id}`.length]]);
    // "1" is in all three parts: one match, in the shown name.
    expect(find('1').filter(([key]) => key === 'st:2:1')).toEqual([['st:2:1', 0, 1]]);
  });

  it('a copied row name finds its row', () => {
    const { rows, ctx, columns } = setup();
    for (const key of ['st:2:1', 'sh:2:200002']) {
      const copied = rowFullName(ctx, rows.find((r) => r.key === key)!);
      const v = buildDataView(rows, columns, ctx, viewState({ search: search(copied), hiddenColumns: ['line'] }));
      expect(nameMatches(v).map(([k]) => k)).toEqual([key]);
    }
  });

  it('a separator alone is no match: the table does not show it', () => {
    const { rows, ctx, columns } = setup();
    for (const query of ['/', ':', ' ']) {
      const v = buildDataView(rows, columns, ctx, viewState({ search: search(query), hiddenColumns: ['line'] }));
      expect(nameMatches(v).filter(([k]) => String(k).startsWith('st:')), `"${query}"`).toEqual([]);
    }
  });

  it('a separator inside the name of the line is a match', () => {
    const { rows, ctx, columns } = setup();
    ctx.data.lines[1]!.name = 'A/B';
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('/'), hiddenColumns: ['line'] }));
    expect(nameMatches(v).map(([k]) => k)).toEqual(['st:2:0', 'sh:2:200001', 'st:2:1', 'sh:2:200002', 'st:2:2']);
  });

  it('comes first in its row, before the cell matches', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('side') }));
    expect(v.matches.filter((m) => m.rowKey === 'st:2:0').map((m) => m.colKey)).toEqual([ROW_NAME_KEY, 'line']);
  });

  it("is searched under the 'visible' and 'all' column scopes, not 'custom'", () => {
    const { rows, ctx, columns } = setup();
    const scoped = (patch: Partial<SearchState>) =>
      nameMatches(buildDataView(rows, columns, ctx, viewState({ search: search('main', patch), hiddenColumns: ['line'] })));
    expect(scoped({ columnScope: 'all' }).length).toBeGreaterThan(0);
    expect(scoped({ columnScope: 'custom', columns: ['comment'] })).toEqual([]);
  });

  it('respects the row scope: a hidden row is searched only under "all rows"', () => {
    const { rows, ctx, columns } = setup();
    const filters = { ...EMPTY_FILTERS, scope: linesOnly([1]) };
    const visible = buildDataView(rows, columns, ctx, viewState({ filters, search: search('side'), hiddenColumns: ['line'] }));
    expect(nameMatches(visible)).toEqual([]);
    const all = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ filters, search: search('side', { rowScope: 'all' }), hiddenColumns: ['line'] }),
    );
    expect(nameMatches(all)).toHaveLength(5);
    expect(all.revealedRowKeys.has('st:2:1')).toBe(true);
  });
});

describe('buildDataView - search', () => {
  it('finds matches in display order with lock reasons and an index', () => {
    const { rows, ctx, columns } = setup({ ctx: { frozen: ['2:0'] } });
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ search: search('sump'), hiddenColumns: [] }),
    );
    expect(v.matches.map((m) => [m.rowKey, m.colKey, m.start, m.end])).toEqual([
      ['sh:1:100001', 'comment', 0, 4],
      ['st:1:2', 'comment', 0, 4],
      ['sh:2:200001', 'comment', 0, 4],
    ]);
    expect(v.matches.every((m) => m.lockReason === null)).toBe(true);
    expect(v.matchIndex.get('st:1:2')!.get('comment')).toEqual([1]);
  });

  it('several matches in a cell are listed by offset; columns follow the column order', () => {
    const { rows, ctx, columns } = setup();
    const cells = (v: ReturnType<typeof buildDataView>, rowKey: string) =>
      v.matches.filter((m) => m.rowKey === rowKey).map((m) => [m.colKey, m.start]);
    const byOffset = buildDataView(rows, columns, ctx, viewState({ search: search('e') }));
    expect(cells(byOffset, 'sh:1:100001')).toEqual([
      // The shot's name says its stations, "ENT → 1".
      [ROW_NAME_KEY, 0],
      ['comment', 5],
      ['comment', 12],
    ]);
    const defaultOrder = buildDataView(rows, columns, ctx, viewState({ search: search('s') }));
    expect(cells(defaultOrder, 'st:1:2')).toEqual([
      ['type', 0],
      ['comment', 0],
    ]);
    const reordered = buildDataView(rows, columns, ctx, viewState({ search: search('s'), columnOrder: ['comment'] }));
    expect(cells(reordered, 'st:1:2')).toEqual([
      ['comment', 0],
      ['type', 0],
    ]);
  });

  it('takes the lock reason from the column (computed column, frozen shot)', () => {
    const { rows, ctx, columns } = setup({ ctx: { frozen: ['1:1'] } });
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('35') }));
    expect(v.matches.map((m) => [m.rowKey, m.colKey, m.lockReason])).toEqual([['sh:1:100002', 'length', 'frozen']]);
    const v2 = buildDataView(rows, columns, ctx, viewState({ search: search('Main') }));
    expect(new Set(v2.matches.map((m) => m.lockReason))).toEqual(new Set(['computed']));
  });

  it('never matches line headers and searches nothing while the find bar is closed', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('Main') }));
    expect(v.matches.some((m) => m.rowKey.startsWith('sec:'))).toBe(false);
    const closed = buildDataView(rows, columns, ctx, viewState({ search: { ...search('sump'), open: false } }));
    expect(closed.matches).toEqual([]);
  });

  it('an invalid regex finds nothing', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('su(mp', { regex: true }) }));
    expect(v.matches).toEqual([]);
    expect(v.rows).toHaveLength(rows.length);
  });

  it('column scope visible skips hidden columns; all reveals hidden columns holding a match', () => {
    const { rows, ctx, columns } = setup();
    const hidden = { hiddenColumns: ['comment' as const] };
    const visible = buildDataView(rows, columns, ctx, viewState({ ...hidden, search: search('sump') }));
    expect(visible.matches).toEqual([]);
    const all = buildDataView(rows, columns, ctx, viewState({ ...hidden, search: search('sump', { columnScope: 'all' }) }));
    expect(all.matches).toHaveLength(3);
    expect([...all.revealedColumns]).toEqual(['comment']);
    const noHit = buildDataView(rows, columns, ctx, viewState({ hiddenColumns: ['x'], search: search('sump', { columnScope: 'all' }) }));
    expect(noHit.revealedColumns.size).toBe(0);
  });

  it('custom column scope searches exactly the chosen columns, hidden or not', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ hiddenColumns: ['comment'], search: search('s', { columnScope: 'custom', columns: ['comment'] }) }),
    );
    expect(new Set(v.matches.map((m) => m.colKey))).toEqual(new Set(['comment']));
    expect([...v.revealedColumns]).toEqual(['comment']);
  });

  it('row scope visible searches only rows on screen', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) }, search: search('sump') }),
    );
    expect(v.matches.map((m) => m.rowKey)).toEqual(['sh:2:200001']);
    expect(v.revealedRowKeys.size).toBe(0);
  });

  it('row scope all reveals filtered-out and collapsed rows that match', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({
        filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) },
        collapsedLines: [2],
        search: search('sump', { rowScope: 'all' }),
      }),
    );
    expect(keys(v.rows)).toEqual(['sec:1', 'sh:1:100001', 'st:1:2', 'sec:2', 'sh:2:200001']);
    expect([...v.revealedRowKeys].sort()).toEqual(['sh:1:100001', 'sh:2:200001', 'st:1:2']);
    expect(v.filteredCount).toBe(5);
  });

  it('navigation-revealed rows are searched in the visible scope', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ filters: { ...EMPTY_FILTERS, scope: linesOnly([2]) }, revealRowKeys: ['st:1:2'], search: search('sump') }),
    );
    expect(v.matches.map((m) => m.rowKey)).toEqual(['st:1:2', 'sh:2:200001']);
  });

  it('only matching rows narrows to rows with a match and keeps their headers', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ search: search('sump', { onlyMatchingRows: true }), revealRowKeys: ['st:2:2'] }),
    );
    expect(keys(v.rows)).toEqual(['sec:1', 'sh:1:100001', 'st:1:2', 'sec:2', 'sh:2:200001', 'st:2:2']);
    expect(v.searchNarrowing).toBe(true);
    // no query: the option does nothing
    const idle = buildDataView(rows, columns, ctx, viewState({ search: search('', { onlyMatchingRows: true }) }));
    expect(idle.rows).toHaveLength(rows.length);
    expect(idle.searchNarrowing).toBe(false);
  });

  it('only matching rows with no match shows nothing (no orphan headers)', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ search: search('zzz', { onlyMatchingRows: true }), collapsedLines: [1] }));
    expect(v.rows).toEqual([]);
  });

  it('matches follow the sorted order', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ search: search('sump'), sort: { colKey: 'comment', dir: 'desc' } }),
    );
    expect(v.matches.map((m) => m.rowKey)).toEqual(['st:1:2', 'sh:1:100001', 'sh:2:200001']);
  });
});

describe('buildDataView / sortRows - sort', () => {
  it('drops headers, sorts numerically, keeps blanks last in both directions, ties stable', () => {
    const { rows, ctx, columns } = setup();
    const asc = buildDataView(rows, columns, ctx, viewState({ sort: { colKey: 'length', dir: 'asc' } }));
    expect(asc.surveyOrder).toBe(false);
    expect(asc.rows.some((r) => r.kind === 'line')).toBe(false);
    expect(keys(asc.rows).slice(0, 5)).toEqual(['sh:1:100003', 'sh:1:100001', 'sh:2:200001', 'sh:1:100002', 'sh:2:200002']);
    // the stations (no length) follow in survey order
    expect(keys(asc.rows).slice(5)).toEqual(['st:1:0', 'st:1:1', 'st:1:2', 'st:1:3', 'st:2:0', 'st:2:1', 'st:2:2']);
    const desc = buildDataView(rows, columns, ctx, viewState({ sort: { colKey: 'length', dir: 'desc' } }));
    expect(keys(desc.rows).slice(0, 5)).toEqual(['sh:2:200002', 'sh:1:100002', 'sh:2:200001', 'sh:1:100001', 'sh:1:100003']);
    expect(keys(desc.rows).slice(5)).toEqual(keys(asc.rows).slice(5));
  });

  it('text sorts with numeric collation, case-insensitively', () => {
    const { ctx } = setup();
    const values = ['A10', 'a2', null, 'A1', '', 'b'];
    const rows = values.map((_, i) => ({ kind: 'station', key: `k${i}`, lineId: 1, lineOrder: 0, order: i, stationIndex: i, g: i }) as DataEntityRow);
    const col = { ...makeColumns()[0]!, value: (r: DataEntityRow) => values[r.order] ?? null } as DataColumnDef;
    expect(sortRows(rows, col, 'asc', ctx).map((r) => values[r.order])).toEqual(['A1', 'a2', 'A10', 'b', null, '']);
    expect(sortRows(rows, col, 'desc', ctx).map((r) => values[r.order])).toEqual(['b', 'A10', 'a2', 'A1', null, '']);
  });

  it('puts numbers before text and NaN with the blanks', () => {
    const { ctx } = setup();
    const values: (number | string | null)[] = ['x', 3, Number.NaN, 1, null];
    const rows = values.map((_, i) => ({ kind: 'station', key: `k${i}`, lineId: 1, lineOrder: 0, order: i, stationIndex: i, g: i }) as DataEntityRow);
    const col = { ...makeColumns()[0]!, value: (r: DataEntityRow) => values[r.order] ?? null } as DataColumnDef;
    expect(sortRows(rows, col, 'asc', ctx).map((r) => r.order)).toEqual([3, 1, 0, 2, 4]);
    expect(sortRows(rows, col, 'desc', ctx).map((r) => r.order)).toEqual([1, 3, 0, 2, 4]);
  });

  it('an unknown sort column leaves survey order', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(rows, columns, ctx, viewState({ sort: { colKey: 'nope' as never, dir: 'asc' } }));
    expect(v.surveyOrder).toBe(true);
    expect(keys(v.rows)).toEqual(keys(rows));
  });

  it('sorting keeps the filter and the reveals', () => {
    const { rows, ctx, columns } = setup();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({
        filters: { ...EMPTY_FILTERS, quick: { ...EMPTY_QUICK_FILTERS, comments: true } },
        revealRowKeys: ['sh:2:200002'],
        sort: { colKey: 'length', dir: 'desc' },
      }),
    );
    expect(keys(v.rows)).toEqual(['sh:2:200002', 'sh:2:200001', 'sh:1:100001', 'st:1:2']);
    expect([...v.revealedRowKeys]).toEqual(['sh:2:200002']);
  });
});

describe('buildDataView - performance', () => {
  it('filters + searches 100k entity rows x 12 searchable columns within budget', () => {
    const shotsPer = 500;
    const lines: LineSeed[] = Array.from({ length: 100 }, (_, s) => ({
      id: s + 1,
      name: `Line ${s + 1}`,
      shots: Array.from({ length: shotsPer }, (_, i) => ({
        length: (i % 97) + 0.5,
        azimuth: (i * 7) % 360,
        comment: i % 50 === 0 ? `note ${i} sump` : undefined,
      })),
    }));
    const data = makeData(lines);
    const rows = makeRows(data, { headers: true });
    const ctx = makeCtx(data);
    const base = makeColumns();
    // 12 searchable columns: the fixture set plus cheap clones.
    const columns = [...base, ...base.slice(3, 6)];
    expect(rows.length).toBeGreaterThan(100_000);
    const t0 = performance.now();
    const v = buildDataView(
      rows,
      columns,
      ctx,
      viewState({ search: search('sump'), filters: { ...EMPTY_FILTERS, rowTypes: 'all' } }),
    );
    const plain = performance.now() - t0;
    expect(v.matches.length).toBe(1000);
    const t1 = performance.now();
    buildDataView(rows, columns, ctx, viewState({ search: search('s.mp|\\d+5', { regex: true, rowScope: 'all' }) }));
    const regex = performance.now() - t1;
    // Generous CI budget; the target on a typical machine is < 150 ms.
    if (process.env.DATA_VIEW_PERF_LOG) console.log({ plain, regex });
    expect(plain).toBeLessThan(2000);
    expect(regex).toBeLessThan(3000);
  });
});

it('formats numeric cells only for possible hits and checks locks only on matching cells', () => {
  const { rows, ctx, columns } = setup();
  const length = columns.find((col) => col.key === 'length')!;
  const text = vi.spyOn(length, 'text');
  const lock = vi.spyOn(length, 'lockReason');
  const find = (query: string, regex = false) =>
    buildDataView(rows, [length], ctx, viewState({ search: search(query, { regex, columnScope: 'custom', columns: ['length'] }) }));
  expect(find('sump').matches).toHaveLength(0);
  expect(text).not.toHaveBeenCalled();
  expect(find('999').matches).toHaveLength(0);
  expect(text).toHaveBeenCalled();
  expect(lock).not.toHaveBeenCalled();
  expect(find('^3\\d', true).matches).toHaveLength(1);
  expect(lock).toHaveBeenCalledTimes(1);
  ctx.locale = 'de-DE';
  text.mockReturnValue('-1.234,5');
  for (const query of ['-', '.', ',', '234,5']) expect(find(query).matches).toHaveLength(5);
});

it('reuses the numeric search characters for each locale across queries', () => {
  const { rows, ctx, columns } = setup();
  const format = vi.spyOn(Intl, 'NumberFormat');
  try {
    for (const [locale, query] of [['en-CA', 's'], ['fr-CA', 'su'], ['en-CA', 'sum']] as const) {
      ctx.locale = locale;
      buildDataView(rows, columns, ctx, viewState({ search: search(query) }));
    }
    expect(format.mock.calls).toEqual([['en-CA'], ['fr-CA']]);
  } finally {
    format.mockRestore();
  }
});

it('still searches numeric columns when Intl rejects the locale', () => {
  const { rows, ctx, columns } = setup();
  ctx.locale = 'invalid_locale';
  const state = viewState({ search: search('35', { columnScope: 'custom', columns: ['length'] }) });
  expect(buildDataView(rows, columns, ctx, state).matches).toMatchObject([{ colKey: 'length' }]);
});

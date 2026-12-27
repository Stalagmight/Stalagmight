/**
 * The find's pseudo-columns besides the row name: a station's links as the
 * chips list them (ROW_LINKS_KEY) and a row's issues as the gutter icon says
 * them (ROW_ISSUES_KEY) - their text, their scope, where their matches sit,
 * and that a replace never touches them.
 */
import { describe, expect, it } from 'vitest';
import { buildDataRows } from '../rows';
import { buildDataView, linksColumnPosition } from '../view';
import { itemsHit, linkItemLabel, linksSearchText, slotPartner, stationLinkItems, type LinkItem } from '../linkItems';
import { planReplace } from '../replace';
import { EMPTY_SEARCH } from '../../store';
import { ROW_ISSUES_KEY, ROW_LINKS_KEY, ROW_NAME_KEY, type DataRow, type SearchState, type StationRow } from '../../types';
import { COLUMNS, makeCtx } from '../../__tests__/dataFixtures';
import { viewState } from './fixtures';
import { focusColumn } from '../../toolbar/useFindNavigation';

const ctx = makeCtx();
const rows = buildDataRows(ctx.data, { showLineHeaders: true });
const station = (key: string): StationRow => {
  const r = rows.find((x: DataRow) => x.key === key);
  if (!r || r.kind !== 'station') throw new Error(`no station ${key}`);
  return r;
};
const text = (key: string) => linksSearchText(stationLinkItems(ctx, station(key)));
const search = (query: string, patch: Partial<SearchState> = {}): SearchState => ({ ...EMPTY_SEARCH, open: true, query, ...patch });

describe('stationLinkItems', () => {
  it('lists zero datum, merges, branch start and closures with their misclosure', () => {
    expect(text('st:1:0')).toBe('Zero datum');
    expect(text('st:1:2')).toBe('Shared with Branch B');
    expect(text('st:2:0')).toBe('Shared with Main');
    expect(text('st:1:4')).toBe('Closes to Downstream sump 1A / 3 #33 · Δ 0.70 m · 1.3 %');
    expect(text('st:1:3')).toBe('');
  });

  it('names only the other line of a shared station, as a line pill', () => {
    const [branch] = stationLinkItems(ctx, station('st:2:0'));
    expect(branch).toMatchObject({ kind: 'branch', before: 'Shared with ', after: '', target: { line_id: 1, station_index: 2 } });
    expect(branch!.partner).toEqual({ text: 'Main', lineId: 1, context: null, name: 'Main', stationId: null });
    const [zero] = stationLinkItems(ctx, station('st:1:0'));
    expect(zero).toMatchObject({ kind: 'zero', partner: null, target: null });
  });

  it('names both ends of a closure by their own station', () => {
    // The loop end 3:3 shows Main's "4": from Main / 4 it goes by its own name.
    const [toLoopEnd] = stationLinkItems(ctx, station('st:1:4'));
    expect(toLoopEnd!.target).toEqual({ line_id: 3, station_index: 3 });
    expect(toLoopEnd!.partner).toEqual({
      text: 'Downstream sump 1A / 3',
      lineId: 3,
      context: 'Downstream sump 1A',
      name: '3',
      stationId: 33,
    });
    const [toKept] = stationLinkItems(ctx, station('st:3:3'));
    expect(toKept!.partner).toEqual({ text: 'Main / 4', lineId: 1, context: 'Main', name: '4', stationId: 14 });
  });

  it('a branch start names its parent line, and whose station it is when that is a third line', () => {
    expect(slotPartner(ctx, { line_id: 1, station_index: 2 })).toMatchObject({ text: 'Main / 2', lineId: 1, homeLineId: null });
    const third = makeCtx();
    third.data.stationShown.set(station('st:1:2').g, { id: 30, home_line: 3, foreign: true, loop_end: false });
    expect(slotPartner(third, { line_id: 1, station_index: 2 })).toMatchObject({
      text: 'Main / 2 (Downstream sump 1A)',
      lineId: 1,
      context: 'Main',
      stationId: 30,
      homeLineId: 3,
    });
  });

  it('lists a closure once when its other station is on several lines', () => {
    const shared = makeCtx();
    const g = station('st:3:3').g;
    const [direct] = shared.data.stationClosuresWith.get(g)!;
    // Main / 4 is also on Branch B: the same station, reached through it.
    const viaBranch = { ...direct!, station_ref: { line_id: 2, station_index: 2 }, via_station: { line_id: 1, station_index: 4 }, is_transitive: true };
    shared.data.stationClosuresWith.set(g, [viaBranch, direct!]);
    const at = station('st:2:2').g;
    shared.data.stationIds[at] = 14;
    shared.data.stationNames.set(at, '4');
    shared.data.stationShown.set(at, { id: 14, home_line: 1, foreign: true, loop_end: false });
    const closures = stationLinkItems(shared, station('st:3:3'));
    expect(closures.map((i) => [i.partner!.text, i.target])).toEqual([['Main / 4', { line_id: 1, station_index: 4 }]]);
  });

  it('maps match ranges in the search text to the chips they fall in', () => {
    const items: LinkItem[] = ['⇄ A', 'Closes to B / 2'].map((label, i) => ({
      key: `k${i}`,
      kind: 'merge',
      before: label,
      partner: null,
      after: '',
      misclosure: '',
      target: null,
      closure: null,
    }));
    const all = linksSearchText(items);
    expect(all).toBe('⇄ A\nCloses to B / 2');
    expect([...itemsHit(items, [[2, 3]])]).toEqual([0]);
    expect([...itemsHit(items, [[all.indexOf('B / 2'), all.length]])]).toEqual([1]);
    expect([...itemsHit(items, [[2, 10]])]).toEqual([0, 1]);
    expect(linkItemLabel(items[1]!)).toBe('Closes to B / 2');
  });
});

describe('find in the links (ROW_LINKS_KEY)', () => {
  const linkMatches = (v: ReturnType<typeof buildDataView>) =>
    v.matches.filter((m) => m.colKey === ROW_LINKS_KEY).map((m) => [m.rowKey, m.start, m.end]);

  it('finds a station by its links, never editable, under the visible / all scopes', () => {
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('with branch b') }));
    expect(linkMatches(v)).toEqual([['st:1:2', 7, 20]]);
    expect(v.matches.find((m) => m.colKey === ROW_LINKS_KEY)!.lockReason).toBe('computed');
    expect(v.revealedColumns.size).toBe(0);
    expect(linkMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('with branch b', { columnScope: 'all' }) })))).toHaveLength(1);
    expect(
      linkMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('with branch b', { columnScope: 'custom', columns: ['comment'] }) }))),
    ).toEqual([]);
  });

  it('lists a station links match after the row name and the columns before the shot-only block', () => {
    // st:1:2 is in "Main", is shared with "Branch B" and has the comment
    // "Junction" (after the shot-only block).
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('Main|Branch|Junction', { regex: true }), hiddenColumns: [] }));
    const st = v.matches.filter((m) => m.rowKey === 'st:1:2').map((m) => m.colKey);
    // Row name ("Main"), the line column (before the block), the links
    // (at the block), the comment (after it).
    expect(st).toEqual([ROW_NAME_KEY, 'line', ROW_LINKS_KEY, 'comment']);
  });

  it('a replace counts links matches as locked and never plans them', () => {
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('with branch b') }));
    const model = {
      rowByKey: new Map(rows.map((r) => [r.key, r])),
      columnByKey: new Map(COLUMNS.map((c) => [c.key, c])),
    } as unknown as Parameters<typeof planReplace>[1];
    const links = v.matches.filter((m) => m.colKey === ROW_LINKS_KEY);
    const plan = planReplace(links, model, ctx, { ...search('with branch b'), replacement: 'x' });
    expect(plan.edits).toEqual([]);
    expect(plan.lockedMatches).toBe(1);
  });
});

describe('find in the issues (ROW_ISSUES_KEY)', () => {
  const issueMatches = (v: ReturnType<typeof buildDataView>) =>
    v.matches.filter((m) => m.colKey === ROW_ISSUES_KEY).map((m) => [m.rowKey, m.start, m.end]);

  it('finds a shot by its unresolved warning text or code, not by a resolved one', () => {
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('depth jump') }));
    expect(issueMatches(v)).toEqual([['sh:3:303', 0, 10]]);
    expect(v.matches.find((m) => m.colKey === ROW_ISSUES_KEY)!.lockReason).toBe('computed');
    expect(issueMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('SHORT_SHOT') })))).toHaveLength(1);
    // "Long shot" is resolved (ignored): not on the icon, not found.
    expect(issueMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('long shot') })))).toEqual([]);
  });

  it('is searched under the visible / all scopes, not custom', () => {
    expect(issueMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('depth jump', { columnScope: 'all' }) })))).toHaveLength(1);
    expect(
      issueMatches(buildDataView(rows, COLUMNS, ctx, viewState({ search: search('depth jump', { columnScope: 'custom', columns: ['comment'] }) }))),
    ).toEqual([]);
  });

  it('sits right after the row name, before the cells', () => {
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('Downstream|depth jump|2', { regex: true }) }));
    const keysOf = v.matches.filter((m) => m.rowKey === 'sh:3:303').map((m) => m.colKey);
    expect(keysOf.slice(0, 2)).toEqual([ROW_NAME_KEY, ROW_ISSUES_KEY]);
  });

  it('a replace counts issue matches as locked', () => {
    const v = buildDataView(rows, COLUMNS, ctx, viewState({ search: search('depth jump') }));
    const model = {
      rowByKey: new Map(rows.map((r) => [r.key, r])),
      columnByKey: new Map(COLUMNS.map((c) => [c.key, c])),
    } as unknown as Parameters<typeof planReplace>[1];
    const plan = planReplace(v.matches, model, ctx, { ...search('depth jump'), replacement: 'x' });
    expect(plan.edits).toEqual([]);
    expect(plan.lockedMatches).toBe(1);
  });
});

describe('find navigation over the pseudo-columns', () => {
  it('a links match scrolls to the first shown shot-only column; the gutter ones keep the column', () => {
    expect(focusColumn(ROW_LINKS_KEY, 'length')).toEqual({ colKey: 'length' });
    expect(focusColumn(ROW_LINKS_KEY, undefined)).toEqual({});
    expect(focusColumn(ROW_ISSUES_KEY, 'length')).toEqual({});
    expect(focusColumn(ROW_NAME_KEY, 'length')).toEqual({});
    expect(focusColumn('comment', 'length')).toEqual({ colKey: 'comment' });
  });

  it('places the links where the shot-only block starts', () => {
    const keys = COLUMNS.map((c) => c.key);
    expect(linksColumnPosition(COLUMNS)).toBe(keys.indexOf('fromTo'));
    expect(linksColumnPosition(COLUMNS.filter((c) => c.appliesTo !== 'shot'))).toBe(COLUMNS.filter((c) => c.appliesTo !== 'shot').length);
  });
});

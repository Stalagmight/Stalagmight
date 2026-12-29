/**
 * The view pipeline: filters -> collapse -> search (matches, reveal) ->
 * navigation reveals -> "only rows with matches" -> sort.
 *
 * Definitions the toolbar, the grid and the status bar rely on:
 * - The filters, the find's say in which rows show, and the sort run when they
 *   are set (or reapplied), not after each edit: a row an edit takes out stays,
 *   listed in `editedRows` (model/applied.ts).
 * - A line is collapsed only while it has a header row (`showLineHeaders`)
 *   and the view is in survey order; with no header on screen there is nothing
 *   to expand it from, so collapse is ignored (headers off, or sorted).
 * - The find searches only while the find bar is open (`search.open`) and the
 *   query compiles. Row scope 'visible' searches the rows on screen (filters,
 *   collapse and navigation reveals applied); 'all' searches every entity row
 *   and shows the hidden ones that match (`revealedRowKeys`).
 * - Navigation reveals (`revealRowKeys`, and every row of the line just added,
 *   `addedLineId`) are shown even under "only rows with matches": the user
 *   asked to see that row.
 * - The rows of a line that has left the line scope (`PASS_LEFT_SCOPE`) stay on
 *   screen like the others - searched, collapsed, counted in no total - and
 *   their lines are listed in `leftLineIds`.
 * - A line header is kept (survey order only) when its line shows at
 *   least one row, or when it is collapsed and has rows passing the filters
 *   (so it can be expanded again).
 * - `filteredCount` counts the entity rows the filters show (a kept edited row
 *   is one); collapse, reveals and search narrowing don't change it.
 * - Matches are listed in display order: row, then column display order, then
 *   offset. Hidden columns holding a match under the 'all' / 'custom' column
 *   scopes are listed in `revealedColumns` and sit at their place in the
 *   column order.
 * - The row name (`ROW_NAME_KEY`: the gutter's name and Station ID + the name
 *   with its line) is searched like an always-shown first column under the
 *   'visible' and 'all' column scopes (not 'custom', which lists real
 *   columns): at most one read-only match per row, before its cell matches.
 * - A row's issues (`ROW_ISSUES_KEY`: its unresolved warnings, the gutter's
 *   issue icon) are searched under the same scopes, right after the row name.
 * - A station's links (`ROW_LINKS_KEY`: its chip labels, one per line) are
 *   searched under the same scopes, and listed where the shot-only block
 *   starts (`linksColumnPosition`): their chips span it.
 */
import type {
  DataColumnDef,
  DataColumnKey,
  DataEntityRow,
  DataModelCtx,
  StoredRow,
  DataView,
  EditedRow,
  EditedValue,
  SearchColKey,
  SearchMatch,
  SearchState,
} from '../types';
import { ROW_ISSUES_KEY, ROW_LINKS_KEY, ROW_NAME_KEY } from '../types';
import type { DataWorkspaceState } from '../store';
import { PASS_LEFT_SCOPE, filtersActive, runFilters, sameFilters } from './filter';
import { carryOver, holdSortValues, holdVerdicts, misplacedRows, valuesBefore, type AppliedList } from './applied';
import { compileSearch, findInText, MAX_SEARCH_MATCHES, orderColumns, rowNameMatch, searchColumnsInScope } from './search';
import { sortRows } from './sort';
import { linksSearchText, stationLinkItems } from './linkItems';
import { issuesText, rowWarnings } from './columns';

export type DataViewInput = Pick<
  DataWorkspaceState,
  'filters' | 'sort' | 'collapsedLines' | 'hiddenColumns' | 'columnOrder' | 'revealRowKeys' | 'filterRun' | 'sortRun'
> &
  Partial<Pick<DataWorkspaceState, 'addedLineId'>> & { search: Omit<SearchState, 'replacement' | 'replaceOpen'> };

/** The view depends only on the find options, even while the user is typing a replacement. */
export function matchingSearch(search: SearchState): DataViewInput['search'] {
  const { open, query, matchCase, wholeWord, regex, rowScope, columnScope, columns, onlyMatchingRows } = search;
  return { open, query, matchCase, wholeWord, regex, rowScope, columnScope, columns, onlyMatchingRows };
}

const numericCharsByLocale = new Map<string, ReadonlySet<string> | null>();

/** Fixed-point measurements use locale digits, signs and separators. Station IDs use ASCII. */
function canMatchNumber(search: DataViewInput['search'], locale: string): boolean {
  if (search.regex) return true;
  let chars = numericCharsByLocale.get(locale);
  if (chars === undefined) {
    try {
      chars = new Set('0123456789' + new Intl.NumberFormat(locale).format(-9876543210.1));
    } catch {
      // Without a known alphabet we cannot rule out a numeric match.
      chars = null;
    }
    numericCharsByLocale.set(locale, chars);
  }
  if (chars === null) return true;
  for (const ch of search.query) if (!chars.has(ch)) return false;
  return true;
}

const appliesTo = (col: DataColumnDef, row: DataEntityRow): boolean =>
  col.appliesTo === 'both' || col.appliesTo === row.kind;

/**
 * Where a station's links sit among the columns, as a display index: just
 * before the first shot-only column (their chips span the shot-only block),
 * or after every column when there is none. Find lists and steps through
 * the links matches there.
 */
export function linksColumnPosition(ordered: readonly Pick<DataColumnDef, 'appliesTo'>[]): number {
  const at = ordered.findIndex((c) => c.appliesTo === 'shot');
  return at < 0 ? ordered.length : at;
}

export function buildDataView(
  rows: readonly StoredRow[],
  columns: readonly DataColumnDef[],
  ctx: DataModelCtx,
  state: DataViewInput,
  /** The list shown before (`DataView.applied`): what an edit must not move. */
  before: AppliedList | null = null,
): DataView {
  const n = rows.length;
  const carry = carryOver(before, rows, ctx);
  const columnByKey = new Map(columns.map((c) => [c.key, c]));

  // 1. Filters.
  const filterRun = runFilters(rows, columns, ctx, state.filters);
  const lastFilters =
    before?.filters?.run === state.filterRun && sameFilters(before.filters.state, state.filters) ? before.filters : null;
  const verdicts = { now: filterRun.verdicts, held: holdVerdicts(filterRun.verdicts, lastFilters, carry) };
  const passNow = filterRun.rowsPassing(verdicts.now);
  const pass = verdicts.held === verdicts.now ? passNow : filterRun.rowsPassing(verdicts.held);
  let totalCount = 0;
  let filteredCount = 0;
  const headerLines = new Set<number>();
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    if (row.kind === 'line') headerLines.add(row.lineId);
    else {
      totalCount++;
      if (pass[i] === 1) filteredCount++;
    }
  }

  // 2. Collapse: only lines that have a header to expand from, and never
  // while sorted (the headers are dropped then, so nothing could expand them).
  const sortCol = state.sort ? columns.find((c) => c.key === state.sort!.colKey) : undefined;
  const sorted = state.sort !== null && sortCol !== undefined;
  const collapsed = new Set(sorted ? [] : state.collapsedLines.filter((id) => headerLines.has(id)));
  const shown = new Uint8Array(n);
  const leftLineIds = new Set<number>();
  for (let i = 0; i < n; i++) {
    if (pass[i] && !collapsed.has(rows[i]!.lineId)) shown[i] = 1;
    if (pass[i] === PASS_LEFT_SCOPE) leftLineIds.add(rows[i]!.lineId);
  }

  // Navigation reveals (applied before search so a revealed row is searched
  // like any other row on screen).
  const navKeys = new Set(state.revealRowKeys);
  const addedLineId = state.addedLineId ?? null;
  // Collapsing the added line is the user's own doing, so it still collapses.
  const askedFor = (row: StoredRow): boolean =>
    navKeys.has(row.key) || (row.lineId === addedLineId && !collapsed.has(row.lineId));
  const navReveal = new Uint8Array(n);
  if (navKeys.size > 0 || addedLineId !== null) {
    for (let i = 0; i < n; i++) {
      const row = rows[i]!;
      if (row.kind !== 'line' && !shown[i] && askedFor(row)) navReveal[i] = 1;
    }
  }

  // 3. Search.
  const search = state.search;
  const compiled = search.open ? compileSearch(search) : null;
  const searching = compiled !== null && compiled.regex !== null;
  const ordered = orderColumns(columns, state.columnOrder);
  const scopeCols = searching ? searchColumnsInScope(ordered, search, state.hiddenColumns) : [];
  const hidden = new Set(state.hiddenColumns);
  const revealedColumns = new Set<DataColumnKey>();
  const rowMatches: (SearchMatch[] | undefined)[] = new Array<SearchMatch[] | undefined>(n);
  let matchTotal = 0;
  let matchLimitReached = false;
  if (searching) {
    const searchable = canMatchNumber(search, ctx.locale) ? scopeCols : scopeCols.filter((c) => c.valueType !== 'number');
    const spans: number[] = [];
    // The gutter's row name and a station's link chips are always on screen
    // (no column to hide): searched like shown columns, but not under the
    // 'custom' scope, which lists real columns.
    const searchPseudo = search.columnScope !== 'custom';
    // A station's links sit where the shot-only block starts (the chips span
    // it): before the first column at or after it in display order.
    const linksAt = linksColumnPosition(ordered);
    const orderIndex = new Map(ordered.map((c, k) => [c.key, k]));
    /** Push the matches of one text; true when the limit is reached. */
    const collect = (i: number, row: DataEntityRow, colKey: SearchColKey, text: string, col?: DataColumnDef) => {
      spans.length = 0;
      const found = findInText(text, compiled, spans, MAX_SEARCH_MATCHES - matchTotal);
      if (found === 0) return false;
      const lockReason = col ? col.lockReason(row, ctx) : 'computed';
      let list = rowMatches[i];
      if (!list) rowMatches[i] = list = [];
      for (let k = 0; k < spans.length; k += 2) {
        list.push({ rowKey: row.key, colKey, start: spans[k]!, end: spans[k + 1]!, lockReason });
      }
      matchTotal += found;
      return matchTotal >= MAX_SEARCH_MATCHES;
    };
    outer: for (let i = 0; i < n; i++) {
      const row = rows[i]!;
      if (row.kind === 'line') continue;
      if (search.rowScope === 'visible' && !shown[i] && !navReveal[i]) continue;
      if (searchPseudo) {
        const hit = rowNameMatch(ctx, row, compiled);
        if (hit) {
          rowMatches[i] = [{ rowKey: row.key, colKey: ROW_NAME_KEY, start: hit[0], end: hit[1], lockReason: 'computed' }];
          if (++matchTotal >= MAX_SEARCH_MATCHES) {
            matchLimitReached = true;
            break outer;
          }
        }
        // The issue icon at the end of the gutter name.
        if (ctx.warningsByShot.size && collect(i, row, ROW_ISSUES_KEY, issuesText(rowWarnings(ctx, row)))) {
          matchLimitReached = true;
          break outer;
        }
      }
      let linksText = searchPseudo && row.kind === 'station' ? linksSearchText(stationLinkItems(ctx, row)) : '';
      for (const col of searchable) {
        if (linksText !== '' && orderIndex.get(col.key)! >= linksAt) {
          const full = collect(i, row, ROW_LINKS_KEY, linksText);
          linksText = '';
          if (full) {
            matchLimitReached = true;
            break outer;
          }
        }
        if (!appliesTo(col, row)) continue;
        const before = matchTotal;
        const full = collect(i, row, col.key, col.text(row, ctx), col);
        if (matchTotal > before && hidden.has(col.key)) revealedColumns.add(col.key);
        if (full) {
          matchLimitReached = true;
          break outer;
        }
      }
      if (linksText !== '' && collect(i, row, ROW_LINKS_KEY, linksText)) {
        matchLimitReached = true;
        break outer;
      }
    }
  }

  // Rows the find lets in, while it has a say in that.
  const narrow = searching && search.onlyMatchingRows;
  const findDecides = narrow || (searching && search.rowScope === 'all');
  // Not the columns shown: moving or hiding one is no new search, and it is no
  // edit either, so it holds nothing by itself.
  const findKey = findDecides
    ? JSON.stringify([
        search.query, search.matchCase, search.wholeWord, search.regex, search.rowScope, search.columnScope, narrow,
        search.columnScope === 'custom' ? [...search.columns].sort() : null,
      ])
    : '';
  const foundNow = new Uint8Array(n);
  if (findDecides) for (let i = 0; i < n; i++) if (rowMatches[i]) foundNow[i] = 1;
  // At the match limit the rest was not searched: no saying what an edit took.
  const lastFind =
    findDecides && !matchLimitReached && before?.find?.run === state.filterRun && before.find.key === findKey
      ? before.find
      : null;
  const found = { now: foundNow, held: holdVerdicts(foundNow, lastFind, carry) };

  // Which entity rows display, which only because of a reveal, and which only
  // because an edit does not take them away.
  const display = new Uint8Array(n);
  const revealedRowKeys = new Set<string>();
  const unmatched = new Map<string, 'self' | 'beside'>();
  const shows = (row: StoredRow, inFilter: number, inFind: number): boolean => {
    if (inFind === 0 && narrow) return askedFor(row);
    if (inFilter !== 0 && !collapsed.has(row.lineId)) return true;
    return (inFind === 1 && search.rowScope === 'all') || askedFor(row);
  };
  const keepsRows = pass !== passNow || found.held !== foundNow;
  const lineShowsRow = new Set<number>();
  const lineHasPassing = new Set<number>();
  for (let i = 0; i < n; i++) {
    const row = rows[i]!;
    if (row.kind === 'line') continue;
    if (pass[i] || row.lineId === addedLineId) lineHasPassing.add(row.lineId);
    if (!shows(row, pass[i]!, found.held[i]!)) continue;
    display[i] = 1;
    lineShowsRow.add(row.lineId);
    if (!shown[i]) revealedRowKeys.add(row.key);
    if (keepsRows && !shows(row, passNow[i]!, foundNow[i]!)) {
      const own = verdicts.held[i] !== verdicts.now[i] || found.held[i] !== foundNow[i];
      unmatched.set(row.key, own ? 'self' : 'beside');
    }
  }
  const filterWas = valuesBefore(rows, ctx, columnByKey, verdicts, lastFilters, carry, filterRun.failingColumns);
  const findWas = valuesBefore(rows, ctx, columnByKey, found, lastFind, carry, () => scopeCols.map((c) => c.key));

  // 6. Order: survey order with headers, or sorted entity rows.
  let viewRows: StoredRow[];
  let sortApplied: AppliedList['sort'] = null;
  let misplaced: ReadonlySet<string> = new Set();
  if (sorted && state.sort) {
    const { sort, sortRun: run } = state;
    const entity: DataEntityRow[] = [];
    for (let i = 0; i < n; i++) if (display[i]) entity.push(rows[i] as DataEntityRow);
    const last = before?.sort;
    const same = last?.run === run && last.state.colKey === sort.colKey && last.state.dir === sort.dir;
    const pins = holdSortValues(rows, ctx, sortCol!, same ? last : null, carry);
    viewRows = sortRows(entity, sortCol!, sort.dir, ctx, pins);
    if (pins.size > 0) misplaced = misplacedRows(viewRows, sortRows(entity, sortCol!, sort.dir, ctx), pins);
    sortApplied = { state: sort, run, pins, listed: display };
  } else {
    viewRows = [];
    for (let i = 0; i < n; i++) {
      const row = rows[i]!;
      if (row.kind === 'line') {
        const keep =
          lineShowsRow.has(row.lineId) ||
          (!narrow && collapsed.has(row.lineId) && lineHasPassing.has(row.lineId));
        if (keep) viewRows.push(row);
      } else if (display[i]) viewRows.push(row);
    }
  }

  // 7. Matches in display order + index.
  const matches: SearchMatch[] = [];
  const matchIndex = new Map<string, Map<SearchColKey, number[]>>();
  if (matchTotal > 0) {
    const indexOfRow = new Map<string, number>();
    for (let i = 0; i < n; i++) if (rowMatches[i]) indexOfRow.set(rows[i]!.key, i);
    for (const row of viewRows) {
      const i = indexOfRow.get(row.key);
      if (i === undefined) continue;
      const byCol = new Map<SearchColKey, number[]>();
      for (const m of rowMatches[i]!) {
        let list = byCol.get(m.colKey);
        if (!list) byCol.set(m.colKey, (list = []));
        list.push(matches.length);
        matches.push(m);
      }
      matchIndex.set(row.key, byCol);
    }
  }

  // Rows a fresh run would hide or move, with the values that did it.
  const editedRows = new Map<string, EditedRow>();
  for (const row of viewRows) {
    if (row.kind === 'line' || (!unmatched.has(row.key) && !misplaced.has(row.key))) continue;
    const { key } = row;
    const pin = misplaced.has(key) ? sortApplied?.pins.get(key) : undefined;
    const values: EditedValue[] = [
      ...(unmatched.has(key) ? [...(filterWas.get(key) ?? []), ...(findWas.get(key) ?? [])] : []),
      ...(pin && sortCol && pin.text !== sortCol.text(row, ctx) ? [{ colKey: sortCol.key, text: pin.text }] : []),
    ];
    const was = values.filter((v, i) => values.findIndex((w) => w.colKey === v.colKey) === i);
    editedRows.set(key, { unmatched: unmatched.get(key) ?? null, misplaced: misplaced.has(key), was });
  }
  const filtering = filtersActive(state.filters);
  /** Listed, or beside a listed row of its line (which may show because of it). */
  const usedByFilters = () => {
    const used = pass.slice();
    for (let i = 1; i < n; i++) {
      if (rows[i]!.lineId !== rows[i - 1]!.lineId) continue;
      if (pass[i]) used[i - 1] = 1;
      if (pass[i - 1]) used[i] = 1;
    }
    return used;
  };
  const applied: AppliedList | null =
    filtering || findDecides || sortApplied
      ? {
          rows,
          ctx,
          filters: filtering
            ? { ...verdicts, used: usedByFilters(), was: filterWas, state: state.filters, run: state.filterRun }
            : null,
          find: findDecides ? { ...found, used: display, was: findWas, key: findKey, run: state.filterRun } : null,
          sort: sortApplied,
        }
      : null;

  return {
    rows: viewRows,
    matches,
    matchIndex,
    editedRows,
    applied,
    revealedRowKeys,
    leftLineIds,
    revealedColumns,
    filteredCount,
    totalCount,
    surveyOrder: !sorted,
    matchLimitReached,
    searchNarrowing: narrow,
  };
}

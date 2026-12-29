/**
 * Shared contract for the Data workspace (the full-project data table that
 * `appMode === 'data'` shows over the map area).
 *
 * Every Data-workspace module codes against these types. Change them only
 * deliberately: the row model, the column registry, the view pipeline and the
 * toolbar all meet here.
 */
import type { SurveyData, LineMetadata } from '../../types/survey-data';
import type { ShotData } from '../../types/project';
import type { Project } from '../../types/project';
import type { ProjectWarning, BatchCommand } from '../../types/commands';
import type { DecimalPrecision } from '../../types/config';
import type { TFunction } from 'i18next';
import type { AppliedList } from './model/applied';

// ─── Rows ──────────────────────────────────────────────────────────────────

export type DataRowKind = 'line' | 'station' | 'shot' | 'draft';

interface DataRowBase {
  /** Unique across kinds and stable while the topology is unchanged:
   *  `sec:<lineId>`, `st:<lineId>:<stationIndex>`, `sh:<lineId>:<shotId>`,
   *  `new:<n>` for an unsaved shot. */
  key: string;
  kind: DataRowKind;
  lineId: number;
  /** Index of the line in `SurveyData.lines` (declaration order). */
  lineOrder: number;
  /** Position in the full, unfiltered, unsorted survey-order row list. Used as
   *  the stable tiebreak when sorting and to decide rail adjacency. */
  order: number;
}

/** Optional group header that opens each line (toggle `showLineHeaders`).
 *  Not editable; carries the collapse chevron and line-level facts. */
export interface LineHeaderRow extends DataRowBase {
  kind: 'line';
}

export interface StationRow extends DataRowBase {
  kind: 'station';
  /** 0-based station index within the line (station i = start of shot i). */
  stationIndex: number;
  /** Global station index into the SurveyData station arrays. */
  g: number;
}

export interface ShotRow extends DataRowBase {
  kind: 'shot';
  /** 0-based index of the shot within its line (from station shotIndex to shotIndex+1). */
  shotIndex: number;
  /** 1-based position in the line: part of the row's test id, never shown. */
  position: number;
  shotId: number;
  /** Global shot index into the SurveyData shot arrays. */
  g: number;
}

/** Where an unsaved shot goes in its line. The shots beside it are named by id,
 *  so it keeps its place when others are added or removed. */
export type DraftPlace =
  /** Before the line's first station. */
  | { kind: 'start' }
  /** After the line's last station. */
  | { kind: 'end' }
  /** Between two stored shots; one of the two is enough to find the place. */
  | { kind: 'between'; after: number | null; before: number | null }
  /** Right after a new shot that is still being saved, so has no id yet. */
  | { kind: 'behind'; draft: string };

/** A new shot typed into the grid and not saved yet (model/drafts.ts). */
export interface ShotDraft {
  /** Its row key, `new:<n>`; never reused. */
  key: string;
  lineId: number;
  place: DraftPlace;
  /** What was typed. A field that is absent is still empty. */
  data: Partial<ShotData>;
  /** Depth In starts at the depth the shot above ends at: shown muted until the
   *  user goes past it, gone once they clear it. */
  carry: 'offered' | 'accepted' | 'cleared';
  /** Sent to the backend: the row is locked until it comes back. */
  saving: boolean;
  /** How many shots the line had when it was sent. Once it has more, the stored
   *  shot is in the table and this row is no longer drawn. */
  shotsWhenSent?: number;
  /** Where the cursor goes back to when the row is given up. */
  origin: { rowKey: string; colKey?: DataColumnKey } | null;
}

/** An unsaved shot in the grid. Only a view holds these (`withDrafts`); the
 *  model, the filters and the find know stored rows only. */
export interface DraftRow extends DataRowBase {
  kind: 'draft';
  draft: ShotDraft;
  /** The two stations it will run between, named as the backend will name them. */
  from: string;
  to: string;
  /** The depth its Depth In starts at, null when there is no shot above. */
  carriedDepth: number | null;
  /** Where the shot below it starts, null when there is none. */
  nextDepth: number | null;
  /** The stored shot whose survey credit it will take. */
  creditFrom: { shotId: number; shotIndex: number } | null;
  /** First of a run of unsaved rows. */
  first: boolean;
  /** On the two ends of a displayed run, how many drafts the stored rail crosses. */
  runLength?: number;
  /** Key of the unsaved row this one goes on from, null when it is a stored shot. */
  follows: string | null;
}

/** A row of the survey itself: what the model holds. */
export type StoredRow = LineHeaderRow | StationRow | ShotRow;
/** A row the grid shows: a stored one, or an unsaved shot. */
export type DataRow = StoredRow | DraftRow;
export type DataEntityRow = StationRow | ShotRow;

/**
 * A shot (or the station it makes) that a staged paste would add after a
 * line's last one. In the grid only: never in the model or the view, so no
 * filter, search, count or map selection meets one.
 */
export interface AppendRow {
  kind: 'append';
  /** `draft:<slot>:<step>`. */
  key: string;
  lineId: number;
  slot: 'shot' | 'station';
  /** 1 = the first new shot of the line. */
  step: number;
  /** The stations the new shot runs between, by the names they will get. */
  from: string;
  to: string;
}

/** What the grid shows: the view's rows, and a staged paste's drafts. */
export type DataGridRow = DataRow | AppendRow;

// ─── Columns ───────────────────────────────────────────────────────────────

export type DataColumnKey =
  | 'type'
  | 'line'
  | 'name'
  | 'stationId'
  | 'fromTo'
  | 'length'
  | 'azimuth'
  | 'azimuth_in'
  | 'azimuth_out'
  | 'inclination'
  | 'pitch_in'
  | 'pitch_out'
  | 'depth_in'
  | 'depth_out'
  | 'depth'
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'kind'
  | 'comment'
  | 'x'
  | 'y'
  | 'lat'
  | 'long'
  | 'temperature'
  | 'surveyors'
  | 'explorers'
  | 'date';

export type DataColumnGroup = 'identity' | 'shot' | 'angles' | 'lrud' | 'station' | 'position' | 'notes' | 'credit';

export type DataValueType = 'number' | 'text' | 'enum' | 'date';

/** Why a cell can't take an edit right now. */
export type DataLockReason =
  /** The column does not apply to this row kind (a shot field on a station row). */
  | 'na'
  /** Computed / derived column (X, Y, depth...), or the find's pseudo-columns. */
  | 'computed'
  /** Geometry field of a frozen shot. */
  | 'frozen'
  /** The whole workspace is read-only (closure-adjusted view, SpeleoDB lock). */
  | 'blocked';

/** Static metadata about a column (no logic): the columns menu, the filter
 *  builder and the search scope picker read this. */
export interface DataColumnMeta {
  key: DataColumnKey;
  /** i18n key of the header text (under `dataWorkspace.columns.*`). */
  labelKey: string;
  group: DataColumnGroup;
  appliesTo: 'station' | 'shot' | 'both';
  valueType: DataValueType;
  align: 'left' | 'right' | 'center';
  width: number;
  /** The default width in a narrow table, when it differs (`fitMeasurements`). */
  compactWidth?: number;
  /** Can a user ever edit this column (some row kind, some state)? */
  editable: boolean;
  sortable: boolean;
  /** Searchable through find / replace. */
  searchable: boolean;
}

/** A column with its pure logic. Implemented in `model/columns.ts`. */
export interface DataColumnDef extends DataColumnMeta {
  /** Raw value for sort / filter: a number, a string, or null when empty /
   *  not applicable. Numbers stay numbers (sort numerically). */
  value(row: DataEntityRow, ctx: DataModelCtx): number | string | null;
  /** Direct float32 storage for a shot measurement, when its order agrees with value(). */
  shotValues?(ctx: DataModelCtx): Float32Array;
  /** Display text. This is what the cell shows AND what search matches, so the
   *  two can never disagree. '' when empty or not applicable. */
  text(row: DataEntityRow, ctx: DataModelCtx): string;
  /** null when the cell takes an edit now; otherwise why not. */
  lockReason(row: DataEntityRow, ctx: DataModelCtx): DataLockReason | null;
  /** Coerce user text (typed, pasted, or a find/replace result) into the value
   *  an edit writes. `undefined` = invalid -> the write is skipped and reported.
   *  Present on editable columns only. */
  parse?(raw: string, row: DataEntityRow, ctx: DataModelCtx): unknown;
}

// ─── Model context ─────────────────────────────────────────────────────────

/** Everything a column needs to compute a cell. Built once per data change by
 *  the workspace shell; cheap lookups only (no per-cell scans). */
export interface DataModelCtx {
  /** Active geometry (measured or closure-adjusted) - coordinates come from here. */
  data: SurveyData;
  project: Project;
  linesById: Map<number, LineMetadata>;
  /** Display name per line (`lineDisplayName`). */
  lineNames: Map<number, string>;
  /** Unresolved + resolved warnings keyed `${lineId}:${shotId}`. */
  warningsByShot: Map<string, ProjectWarning[]>;
  /** Frozen shots keyed `${lineId}:${shotIndex}`. */
  frozenShots: Set<string>;
  /** Decimal places for lengths / depths / coordinates. */
  precision: number;
  /** BCP-47 locale for number formatting / parsing. */
  locale: string;
  /** useEditingBlocked() at build time. */
  editingBlocked: boolean;
  /** Per-category decimal places (`useDecimalPrecision`). Optional for
   *  backward compatibility: absent = `precision` everywhere, 6 for GPS. */
  decimals?: DecimalPrecision;
  /** What the values are read through (geometry, decimal places, locale). When
   *  it changes, values change without an edit (see model/applied.ts). */
  basis?: string;
  /** Translator for the few localized cell texts (row type, links, issues).
   *  Optional: absent = English fallbacks. */
  t?: TFunction;
}

// ─── Edits ─────────────────────────────────────────────────────────────────

export interface DataCellEdit {
  row: DataEntityRow;
  colKey: DataColumnKey;
  /** Already-parsed value (from `DataColumnDef.parse`). */
  value: unknown;
}

export interface DataEditPlan {
  /** Commands for one `executeBatch` call (one undo step). */
  commands: BatchCommand[];
  /** Edits dropped, with why (frozen, invalid, not applicable...).
   *  'conflict': an averaged-angle edit (azimuth / inclination) whose shot also
   *  had an in or out leg edited in the same batch - the explicit leg wins. */
  skipped: { edit: DataCellEdit; reason: DataLockReason | 'invalid' | 'conflict' }[];
}

// ─── View state (store) ────────────────────────────────────────────────────

export type TintMode = 'none' | 'line' | 'issues' | 'depth' | 'distance' | 'type';
export const TINT_MODES: readonly TintMode[] = ['none', 'line', 'issues', 'depth', 'distance', 'type'];

export type RowTypeFilter = 'all' | 'stations' | 'shots';

export type FilterOp = 'contains' | 'notContains' | 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'empty' | 'notEmpty';

export interface FilterCondition {
  id: string;
  colKey: DataColumnKey;
  op: FilterOp;
  /** Raw user text; numeric ops parse it with the locale. */
  value: string;
}

export interface QuickFilters {
  /** Rows with an unresolved warning / error (shots) or touching one (stations). */
  issues: boolean;
  /** Rows with a non-empty comment. */
  comments: boolean;
  /** Stations with a merge or a closure; shots ending at one. */
  links: boolean;
  /** Frozen shots. */
  frozen: boolean;
  /** Jump / Reference shots. */
  virtualShots: boolean;
}

/**
 * Which lines show (`model/lineScope.ts`): those of the groups in `groupIds` -
 * a Section's id, or `UNGROUPED_GROUP_ID` for the unassigned lines - read live,
 * plus the ones in `lineIds`. Both empty: none.
 */
export interface LineScope {
  groupIds: number[];
  lineIds: number[];
  /** Every line the groups have held since the scope was set: one that has left
   *  its group still shows, marked, until the scope changes. */
  heldLineIds: number[];
}

export interface FilterState {
  rowTypes: RowTypeFilter;
  /** null = every line. */
  scope: LineScope | null;
  quick: QuickFilters;
  /** ANDed. */
  conditions: FilterCondition[];
}

export interface SortState {
  colKey: DataColumnKey;
  dir: 'asc' | 'desc';
}

export interface SearchState {
  /** The find bar is shown. */
  open: boolean;
  /** The replace row is shown under it. */
  replaceOpen: boolean;
  query: string;
  replacement: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
  /** 'visible': only rows the filters show. 'all': every row; matching rows the
   *  filters / collapse hide are revealed temporarily (and marked as such). */
  rowScope: 'visible' | 'all';
  /** 'visible': only shown columns. 'all': every searchable column; hidden
   *  columns that hold a match are revealed temporarily. 'custom': `columns`. */
  columnScope: 'visible' | 'all' | 'custom';
  columns: DataColumnKey[];
  /** Narrow the view to rows that hold a match. */
  onlyMatchingRows: boolean;
}

/**
 * The find's row-name pseudo-column (`rowNameSearchText`): the name the gutter
 * shows (`5`, `4 → 5`), the Station ID beside it (`#512`), then the name with
 * its line (`Main Line / 5`), so a search for a line's name finds its rows and
 * a copied row name finds the row it came from. Searched under the 'visible'
 * and 'all' column scopes (the gutter is always shown), not under 'custom';
 * read-only (`lockReason: 'computed'`); never a grid column - a match
 * highlights the row name in the gutter. At most one match per row.
 */
export const ROW_NAME_KEY = 'row-name' as const;

/**
 * The find's links pseudo-column: a station's link chips (`linksSearchText`:
 * the chip labels, one per line). Like the row name it is no grid column (the
 * chips span the station row's shot-only cells, or sit in the gutter as a
 * count when no shot column is shown), is searched under the 'visible' and
 * 'all' column scopes only, never takes an edit (`lockReason: 'computed'`),
 * and a match outlines the chip(s) it falls in.
 */
export const ROW_LINKS_KEY = 'row-links' as const;

/**
 * The find's issues pseudo-column: a row's unresolved warnings ("message
 * [CODE]; ...", `issuesText`), shown as the issue icon at the end of its
 * gutter name. Searched and locked like the row name; a match outlines the
 * icon.
 */
export const ROW_ISSUES_KEY = 'row-issues' as const;

/** Find keys that are not grid columns (the row name, the issues, the links). */
export type PseudoSearchKey = typeof ROW_NAME_KEY | typeof ROW_ISSUES_KEY | typeof ROW_LINKS_KEY;

export function isPseudoSearchKey(key: string): key is PseudoSearchKey {
  return key === ROW_NAME_KEY || key === ROW_ISSUES_KEY || key === ROW_LINKS_KEY;
}

/** Where a find match can sit: a column, the row name, the issues or the links. */
export type SearchColKey = DataColumnKey | PseudoSearchKey;

/** One match: a substring of one cell's display text (or of the row name,
 *  `colKey === ROW_NAME_KEY`, offsets into `rowNameSearchText`). */
export interface SearchMatch {
  rowKey: string;
  colKey: SearchColKey;
  /** [start, end) into `DataColumnDef.text(row)`. */
  start: number;
  end: number;
  /** null = can be replaced; otherwise why not. */
  lockReason: DataLockReason | null;
}

/** A request for the grid to bring a row (and optionally a column) into view
 *  and make it active. `nonce` lets the same target be requested twice. */
export interface FocusRequest {
  rowKey: string;
  colKey?: DataColumnKey;
  align?: 'auto' | 'center';
  /** false: scroll to and activate the cell WITHOUT moving DOM focus into the
   *  grid (the find box keeps the keyboard while the user types). Default true.
   *  Optional, so older requests keep their meaning. */
  takeFocus?: boolean;
  /** Open the cell's editor too (a staged paste's next reading). */
  edit?: boolean;
  nonce: number;
}

// ─── View pipeline output ──────────────────────────────────────────────────

/** A cell as it read before an edit. '' = it was empty. */
export interface EditedValue {
  colKey: DataColumnKey;
  text: string;
}

/** Why a row still shows, or still stands where it does, after an edit. */
export interface EditedRow {
  /** It no longer matches the filters or the find. 'self': its own values say
   *  so; 'beside': it shows only with the edited row next to it. */
  unmatched: 'self' | 'beside' | null;
  /** Sorted: it keeps the place its old value gave it. */
  misplaced: boolean;
  /** The values that changed, the filtered ones first. */
  was: readonly EditedValue[];
}

export interface DataView {
  /** The rows the grid shows, in display order. */
  rows: DataRow[];
  /** All matches in display order (row order, then column order, then offset). */
  matches: SearchMatch[];
  /** rowKey -> colKey -> indexes into `matches` (for cell highlighting; the
   *  row name under `ROW_NAME_KEY`). */
  matchIndex: Map<string, Map<SearchColKey, number[]>>;
  /** Rows shown only because they hold a match (filtered out / collapsed). */
  revealedRowKeys: Set<string>;
  /** Lines that show although they have left the line scope since it was set
   *  (some of their rows pass the other filters). Their rows are no filter
   *  result: `filteredCount` leaves them out. */
  leftLineIds: Set<number>;
  /** Hidden columns shown only because they hold a match. */
  revealedColumns: Set<DataColumnKey>;
  /** Entity rows the filters show, kept edited ones included, before search
   *  narrowing (for "N of M rows" in the status bar). */
  filteredCount: number;
  /** Entity rows in the project. */
  totalCount: number;
  /** True when the order is survey order (no sort) - the link rail is drawn only then. */
  surveyOrder: boolean;
  /** The search stopped at `MAX_SEARCH_MATCHES` (model/search.ts): `matches` is
   *  the first that many in survey order. Optional for older producers. */
  matchLimitReached?: boolean;
  /** "Show only rows with matches" is narrowing the rows now (the find bar is
   *  open with a valid query and the option on). Optional for older producers. */
  searchNarrowing?: boolean;
  /** Rows shown that running the filters, the find or the sort again would hide
   *  or move, by row key. */
  editedRows: ReadonlyMap<string, EditedRow>;
  /** What this list was run on: `buildDataView`'s `before` for the next data.
   *  null when nothing filters, narrows or sorts. */
  applied: AppliedList | null;
}

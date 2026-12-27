/**
 * A paste that runs past the end of the line it started on, held back until the
 * user says where the extra rows go. Pure: the grid hands over the paste
 * (`PasteOverflow`), `holdPaste` works out the three places it can go, and
 * `buildStage` says what one of them would do, cell by cell, without writing.
 *
 *   fit     the first rows, on the starting line; the rest is left out
 *   append  the rest as new shots after the line's last one
 *   spill   the rest over the next rows of the table, on other lines
 *
 * Placement is by row key, a place in a line: it holds while the table shows
 * the same rows, standing on the same stations, whatever their values become.
 * The caller drops the stage when `viewVersion` (`placedRowsVersion`) changes.
 */
import type { BatchCommand } from '../../../types/commands';
import type { ShotData } from '../../../types/project';
import type { SurveyCredit } from '../../../types/ipc.generated';
import type { PasteInput, PasteOverflow } from '../../common/SpreadsheetGrid/gridPasteOverflow';
import type { InsertedRows } from '../../common/SpreadsheetGrid/types';
import { formatEditValue } from '../../common/SpreadsheetGrid/gridInput';
import { completeDraftData } from '../../SingleSystemView/dataTableDrafts';
import { buildShotUpdates, creditEditForCells } from '../../SingleSystemView/dataTableEdits';
import { meanOrLoneLeg } from '../../../utils/angles';
import { nameAfterEnd } from '../../../utils/importStationNames';
import { DATA_COLUMN_BY_KEY } from '../columnsMeta';
import type {
  DataCellEdit,
  DataColumnDef,
  DataColumnKey,
  DataGridRow,
  DataEntityRow,
  DataModelCtx,
  DataRow,
  DataView,
  AppendRow,
  RowTypeFilter,
} from '../types';
import { coerceCell, stationDisplayName, validationError, valueText } from './columns';
import { shotCredit } from './ctx';
import { AVERAGED_LEGS, CREDIT_FIELD, SHOT_FIELD } from './edits';
import { isEntityRow, stationGlobalIndex } from './rows';

export type PasteMode = 'fit' | 'append' | 'spill';
export const PASTE_MODES: readonly PasteMode[] = ['fit', 'append', 'spill'];

/** Why a mode cannot be chosen (`dataWorkspace.staged.blocked.*`). */
export type ModeBlock = 'noFit' | 'sorted' | 'fills' | 'stationsOnly' | 'hiddenShots' | 'noNextLine';

/** One pasted (or typed) cell. */
export type StagedInput = Omit<PasteInput, 'cut'> & { cut?: { rowKey: string; colKey: DataColumnKey } };

/** Clipboard line `line` goes to an existing row. */
export interface StagedPlace {
  line: number;
  rowKey: string;
}

/** Clipboard line `line` goes to the `step`-th new shot, or the station it makes. */
interface AppendPlace {
  line: number;
  slot: AppendRow['slot'];
  step: number;
}

export interface StagedPaste {
  /** The line the paste started on, and the cell. */
  lineId: number;
  start: { rowKey: string; colKey: DataColumnKey };
  colKeys: DataColumnKey[];
  lines: (StagedInput | null)[][];
  fit: StagedPlace[];
  spill: StagedPlace[];
  append: AppendPlace[];
  blocked: Record<PasteMode, ModeBlock | null>;
  /** Lines between the starting one and the last one a spill reaches whose rows
   *  the view hides: a spill passes over them. */
  hiddenLines: number[];
  /** Corrections, by {@link cellId}. */
  typed: Readonly<Record<string, StagedInput>>;
  /** null: no mode is safe to start with, the user has to choose. */
  mode: PasteMode | null;
  /** Counts what the user should be shown: a new stage, another mode. */
  nonce: number;
  /** Being written. */
  applying: boolean;
  /** The rows it was placed on (`placedRowsVersion`). */
  viewVersion: string;
  settle: () => void;
}

const appliesTo = (key: DataColumnKey, kind: 'station' | 'shot'): boolean => {
  const applies = DATA_COLUMN_BY_KEY.get(key)?.appliesTo;
  return applies === 'both' || applies === kind;
};

const isBlank = (input: StagedInput | null | undefined): boolean => !input || input.text.trim() === '';

/** Lay the leftover lines on the rows that would follow the line's last station:
 *  shot, station, shot, ... passing over a kind the columns have no cell on, or
 *  that this line's values do not fit, as a paste on existing rows does. */
function placeAppend(
  paste: Pick<StagedPaste, 'lines' | 'colKeys'>,
  from: number,
  stationsShown: boolean,
  needs: readonly number[] | null,
): AppendPlace[] {
  const { lines, colKeys } = paste;
  const takes = (kind: AppendRow['slot']) => (kind === 'shot' || stationsShown) && colKeys.some((k) => appliesTo(k, kind));
  const fits = (line: number, kind: AppendRow['slot']) =>
    takes(kind) && colKeys.every((k, j) => appliesTo(k, kind) || (needs ? !needs.includes(j) : isBlank(lines[line]![j])));
  const out: AppendPlace[] = [];
  let at = 0; // 0 = the first new shot, 1 = its station, 2 = the second shot ...
  for (let line = from; line < lines.length; line++) {
    const slotAt = (p: number): AppendRow['slot'] => (p % 2 === 0 ? 'shot' : 'station');
    const anywhere = fits(line, 'shot') || fits(line, 'station');
    while (!(anywhere ? fits(line, slotAt(at)) : takes(slotAt(at)))) at++;
    out.push({ line, slot: slotAt(at), step: Math.floor(at / 2) + 1 });
    at++;
  }
  return out;
}

/** What blocks adding shots at the end of the line, if anything does. */
function appendBlock(o: PasteOverflow, view: DataView, ctx: DataModelCtx, rowTypes: RowTypeFilter, start: DataRow): ModeBlock | null {
  if (o.fills) return 'fills';
  if (!view.surveyOrder) return 'sorted';
  if (rowTypes === 'stations') return 'stationsOnly';
  // The extra rows may be readings of shots the view hides: every shot from the
  // start of the paste to the end of the line has to be on screen.
  const from = start.kind === 'shot' ? start.shotIndex : start.kind === 'station' ? start.stationIndex : 0;
  const shown = view.rows.reduce((n, r) => n + (r.kind === 'shot' && r.lineId === start.lineId && r.shotIndex >= from ? 1 : 0), 0);
  return shown < (ctx.linesById.get(start.lineId)?.shotCount ?? 0) - from ? 'hiddenShots' : null;
}

/** The paste to hold, or null when none of it has a place to go. */
export function holdPaste(
  o: PasteOverflow,
  view: DataView,
  ctx: DataModelCtx,
  rowTypes: RowTypeFilter,
  viewVersion: string,
): StagedPaste | null {
  const start = view.rows[o.startRow];
  const colKeys = o.colKeys as DataColumnKey[];
  const kinds = rowTypes === 'stations' ? (['station'] as const) : rowTypes === 'shots' ? (['shot'] as const) : (['shot', 'station'] as const);
  if (!start || !colKeys.some((k) => DATA_COLUMN_BY_KEY.get(k)?.editable && kinds.some((kind) => appliesTo(k, kind)))) return null;
  const lines = o.lines.map((cells) =>
    cells.map((cell): StagedInput | null => {
      if (!cell) return null;
      const { cut, ...input } = cell;
      const source = cut && view.rows[cut.row];
      return source ? { ...input, cut: { rowKey: source.key, colKey: cut.colKey as DataColumnKey } } : input;
    }),
  );
  const place = ({ line, row }: { line: number; row: number }): StagedPlace => ({ line, rowKey: view.rows[row]!.key });
  const fit = o.inside.map(place);
  const spill = o.outside.map(place);
  const block = appendBlock(o, view, ctx, rowTypes, start);
  const blocked: StagedPaste['blocked'] = {
    fit: fit.length > 0 ? null : 'noFit',
    append: block,
    spill: spill.length > 0 ? null : 'noNextLine',
  };
  if (blocked.fit && blocked.append && blocked.spill) return null;

  const reached = new Set(o.outside.map(({ row }) => view.rows[row]!.lineId));
  const last = o.outside.reduce((n, { row }) => Math.max(n, view.rows[row]!.lineOrder), -1);
  const hiddenLines = view.surveyOrder
    ? ctx.data.lines.slice(start.lineOrder + 1, Math.max(start.lineOrder + 1, last)).flatMap((l) => (l.shotCount > 0 && !reached.has(l.id) ? [l.id] : []))
    : [];
  return {
    lineId: start.lineId,
    start: { rowKey: start.key, colKey: colKeys[0]! },
    colKeys,
    lines,
    fit,
    spill,
    append: block ? [] : placeAppend({ lines, colKeys }, fit.length, rowTypes === 'all', o.needs),
    blocked,
    hiddenLines,
    typed: {},
    // Never the one that writes on other lines: that takes a choice.
    mode: blocked.fit === null ? 'fit' : blocked.append === null ? 'append' : null,
    nonce: 0,
    applying: false,
    viewVersion,
    settle: o.settle,
  };
}

// ─── One mode, cell by cell ───────────────────────────────────────────────

export type StageCellState =
  /** Would be written. */
  | 'set'
  /** Already holds it. */
  | 'same'
  /** A reading a new shot needs. */
  | 'missing'
  /** Text the column cannot take. */
  | 'invalid'
  /** The cell takes no value. */
  | 'locked'
  /** A new shot's credit, taken from the shot before it. */
  | 'inherited';

export interface StageCell {
  rowKey: string;
  colKey: DataColumnKey;
  state: StageCellState;
  /** What it would show; the pasted text when it cannot be used. */
  text: string;
  /** What it shows now. Absent on a new row. */
  from?: string;
  value?: unknown;
  /** i18n key of what is wrong. */
  reason?: string;
  /** On another line than the paste started on. */
  outside: boolean;
}

export interface Stage {
  mode: PasteMode | null;
  /** The grid's rows, the drafts among them. */
  rows: DataGridRow[];
  inserted: InsertedRows | null;
  /** The last row of the part that stays on the starting line. */
  fenceAfterRow: number;
  /** The last row worth scrolling to when the mode is chosen. */
  revealRow: number;
  /** By {@link stageKey}. */
  cells: ReadonlyMap<string, StageCell>;
  /** Cells that keep it from being applied, in reading order. */
  problems: StageCell[];
  /** New shots. */
  created: number;
  /** Rows written on each other line, in table order. */
  otherLines: { lineId: number; count: number }[];
  /** Clipboard rows this mode does not use. */
  leftOut: number;
  edits: DataCellEdit[];
  /** The commands that make the new shots, in line order. */
  creates: BatchCommand[];
  /** Cut cells whose value has a new place, to empty with the same step. */
  cutSources: { rowKey: string; colKey: DataColumnKey }[];
}

export const stageKey = (rowKey: string, colKey: string): string => `${rowKey}|${colKey}`;

/** Where a correction to a staged cell is kept: with the clipboard line for a
 *  pasted cell, so it goes along into another mode; with the draft otherwise. */
export function cellId(paste: StagedPaste, line: number | null, rowKey: string, colKey: DataColumnKey): string {
  return line !== null && paste.colKeys.includes(colKey) ? `${line}|${colKey}` : stageKey(rowKey, colKey);
}

const draftKey = (slot: AppendRow['slot'], step: number) => `draft:${slot}:${step}`;

/** Every row the paste fills in its mode, with the clipboard line it takes. */
function placesOf(paste: StagedPaste): StagedPlace[] {
  switch (paste.mode) {
    case 'fit':
      return paste.fit;
    case 'spill':
      return [...paste.fit, ...paste.spill];
    case 'append':
      return [...paste.fit, ...paste.append.map((p) => ({ line: p.line, rowKey: draftKey(p.slot, p.step) }))];
    default:
      return [];
  }
}

/** The paste with a cell corrected (`text` '' empties it). */
export function withTyped(
  paste: StagedPaste,
  cells: readonly { rowKey: string; colKey: DataColumnKey; input: StagedInput }[],
): StagedPaste {
  const lineOf = new Map(placesOf(paste).map((p) => [p.rowKey, p.line]));
  const typed = { ...paste.typed };
  for (const { rowKey, colKey, input } of cells) typed[cellId(paste, lineOf.get(rowKey) ?? null, rowKey, colKey)] = input;
  return { ...paste, typed };
}

const REQUIRED: readonly DataColumnKey[] = ['length', 'depth_in', 'depth_out'];
const AZIMUTHS: readonly DataColumnKey[] = ['azimuth', 'azimuth_in', 'azimuth_out'];

/** The hidden columns new shots cannot be filled in without. */
export function columnsToReveal(hidden: readonly DataColumnKey[]): DataColumnKey[] {
  const needed = REQUIRED.filter((k) => hidden.includes(k));
  return AZIMUTHS.every((k) => hidden.includes(k)) ? [...needed, 'azimuth'] : needed;
}

type Verdict = { value: unknown } | { reason: string };

/** Read a pasted cell for a column. A number or a list of people copied from the
 *  same column goes over as it is; anything else is read as text. */
function readInput(input: StagedInput, key: DataColumnKey, row: DataEntityRow | null, ctx: DataModelCtx): Verdict {
  const held = input.source?.value;
  let value: unknown;
  // Numbers and lists of people: their text is rounded, or loses a detail.
  if (input.source?.colKey === key && !isBlank(input) && (typeof held === 'number' || Array.isArray(held))) value = held;
  else value = coerceCell(key, typeof held === 'number' ? formatEditValue(held, ctx.locale) : input.text, row, ctx);
  if (value === undefined) return { reason: 'dataWorkspace.invalidValue' };
  const refused = validationError(key, value, row, ctx);
  return refused ? { reason: refused } : { value };
}

/** The survey holds float32 numbers, so equality is asked at that precision;
 *  an empty text, list or kind is told apart by its text. */
const sameValue = (a: unknown, b: number | string | null): boolean =>
  typeof a === 'number' && typeof b === 'number' ? Math.fround(a) === Math.fround(b) : (a ?? null) === b;

export interface StageInput {
  paste: StagedPaste;
  ctx: DataModelCtx;
  view: DataView;
  rowByKey: ReadonlyMap<string, DataRow>;
  columnByKey: ReadonlyMap<DataColumnKey, DataColumnDef>;
  /** The shown columns, in display order. */
  shown: readonly DataColumnKey[];
}

export function buildStage({ paste, ctx, view, rowByKey, columnByKey, shown }: StageInput): Stage {
  const { mode } = paste;
  const cells = new Map<string, StageCell>();
  const edits: DataCellEdit[] = [];
  const add = (cell: StageCell) => cells.set(stageKey(cell.rowKey, cell.colKey), cell);
  const inputAt = (line: number | null, rowKey: string, colKey: DataColumnKey): StagedInput | null => {
    const typed = paste.typed[cellId(paste, line, rowKey, colKey)];
    if (typed) return typed;
    return line === null ? null : (paste.lines[line]![paste.colKeys.indexOf(colKey)] ?? null);
  };

  // Existing rows (a draft is not in the model).
  const places = placesOf(paste);
  for (const { line, rowKey } of places) {
    const row = rowByKey.get(rowKey);
    if (!isEntityRow(row)) continue;
    const outside = row.lineId !== paste.lineId;
    for (const colKey of paste.colKeys) {
      const input = inputAt(line, rowKey, colKey);
      if (!input) continue;
      const def = columnByKey.get(colKey)!;
      const lock = def.lockReason(row, ctx);
      const cell = { rowKey, colKey, from: def.text(row, ctx), outside };
      if (lock) {
        if (!isBlank(input)) add({ ...cell, state: 'locked', text: input.text, reason: `dataWorkspace.skipped.${lock}` });
        continue;
      }
      const read = readInput(input, colKey, row, ctx);
      if ('reason' in read) add({ ...cell, state: 'invalid', text: input.text, reason: read.reason });
      else if (colKey === 'name' && read.value === null) continue; // a station keeps its name
      else {
        const text = valueText(colKey, read.value, ctx);
        const same = Array.isArray(read.value) ? text === cell.from : sameValue(read.value, def.value(row, ctx));
        add({ ...cell, state: same ? 'same' : 'set', text, value: read.value });
        edits.push({ row, colKey, value: read.value });
      }
    }
  }

  const drafts = mode === 'append' ? draftRows(paste, edits, ctx) : [];
  const lineOf = new Map(places.map((p) => [p.rowKey, p.line]));
  const creates =
    mode === 'append' ? stageDrafts({ paste, ctx, shown, drafts, credit: lastCredit(paste.lineId, edits, ctx), lineOf, inputAt, add }) : [];

  // Where the starting line ends on screen; in a sorted table, where the paste
  // leaves it (its other rows are anywhere).
  const indexOf = new Map(view.rows.map((r, i) => [r.key, i]));
  const startRow = indexOf.get(paste.start.rowKey) ?? 0;
  let fenceAfterRow = Math.max(startRow, indexOf.get(paste.fit[paste.fit.length - 1]?.rowKey ?? '') ?? 0);
  if (view.surveyOrder) while (view.rows[fenceAfterRow + 1]?.lineId === paste.lineId) fenceAfterRow++;
  const at = fenceAfterRow + 1;
  const rows: DataGridRow[] = drafts.length > 0 ? withRowsAt(view.rows, at, drafts) : view.rows;

  const spilled = mode === 'spill' ? paste.spill : [];
  const firstSpill = indexOf.get(spilled[0]?.rowKey ?? '') ?? fenceAfterRow;
  // A few of the rows past the fence, and the one after them: a scrollbar can
  // lie over the last one in view.
  const past = mode === 'spill' ? 2 * Math.min(spilled.length, 3) : Math.max(1, Math.min(drafts.length, 5)) + 1;
  const revealRow = Math.min(rows.length - 1, (mode === 'spill' ? firstSpill : fenceAfterRow) + past);
  const perLine = new Map<number, number>();
  for (const { rowKey } of spilled) {
    const lineId = rowByKey.get(rowKey)?.lineId;
    if (lineId !== undefined) perLine.set(lineId, (perLine.get(lineId) ?? 0) + 1);
  }

  const rank = new Map(shown.map((k, i) => [k, i]));
  const rowRank = new Map(rows.map((r, i) => [r.key, i]));
  const problems = [...cells.values()]
    .filter((c) => c.state === 'missing' || c.state === 'invalid' || c.state === 'locked')
    .sort((a, b) => rowRank.get(a.rowKey)! - rowRank.get(b.rowKey)! || (rank.get(a.colKey) ?? 0) - (rank.get(b.colKey) ?? 0));

  return {
    mode,
    rows,
    inserted: drafts.length > 0 ? { at, count: drafts.length, home: startRow } : null,
    fenceAfterRow,
    revealRow,
    cells,
    problems,
    created: drafts.filter((d) => d.slot === 'shot').length,
    otherLines: [...perLine].map(([lineId, count]) => ({ lineId, count })),
    leftOut: paste.lines.length - places.length,
    edits,
    creates,
    cutSources: cutSources(paste, cells, places),
  };
}

/** `rows` with `added` at `at`. Not a `splice(at, 0, ...added)`: a long paste is
 *  more arguments than a call can take. */
export function withRowsAt(rows: readonly DataGridRow[], at: number, added: readonly DataGridRow[]): DataGridRow[] {
  return rows.slice(0, at).concat(added, rows.slice(at));
}

/** The new shots, and a station row only where the paste has something for it.
 *  Their stations are named as the backend will: after the names the line has
 *  once the paste's own renames (`edits`) are in. */
function draftRows(paste: StagedPaste, edits: readonly DataCellEdit[], ctx: DataModelCtx): AppendRow[] {
  const last = ctx.linesById.get(paste.lineId)?.shotCount ?? 0;
  const names = new Map([...(stationGlobalIndex(ctx.data).get(paste.lineId) ?? [])].map(([i, g]) => [i, stationDisplayName(ctx, g)]));
  for (const { row, colKey, value } of edits) {
    if (colKey === 'name' && row.kind === 'station' && row.lineId === paste.lineId && typeof value === 'string') names.set(row.stationIndex, value);
  }
  const taken = new Set(names.values());
  // Bare names: the drafts stand under the line's own last station.
  let from = names.get(last) ?? '';

  const rows: AppendRow[] = [];
  const steps = paste.append.reduce((n, p) => Math.max(n, p.step), 0);
  const stationLines = new Map(paste.append.flatMap((p) => (p.slot === 'station' ? [[p.step, p.line] as const] : [])));
  const nameAt = paste.colKeys.indexOf('name');
  for (let step = 1; step <= steps; step++) {
    const station = stationLines.get(step);
    const input = station === undefined ? null : (paste.typed[`${station}|name`] ?? paste.lines[station]![nameAt]);
    const given = input?.text.trim() ?? '';
    const to = given || nameAfterEnd(from, taken);
    taken.add(to);
    const row = { kind: 'append', lineId: paste.lineId, step, from, to } as const;
    rows.push({ ...row, slot: 'shot', key: draftKey('shot', step) });
    if (station !== undefined) rows.push({ ...row, slot: 'station', key: draftKey('station', step) });
    from = to;
  }
  return rows;
}

/** Fill in the drafts' cells; returns the commands that make them (complete
 *  only when no cell is a problem). */
function stageDrafts(o: {
  paste: StagedPaste;
  ctx: DataModelCtx;
  shown: readonly DataColumnKey[];
  drafts: readonly AppendRow[];
  /** The credit of the shot the first new one continues. */
  credit: SurveyCredit | undefined;
  lineOf: ReadonlyMap<string, number>;
  inputAt: (line: number | null, rowKey: string, colKey: DataColumnKey) => StagedInput | null;
  add: (cell: StageCell) => void;
}): BatchCommand[] {
  const { paste, ctx, shown, drafts, lineOf, inputAt, add } = o;
  const { lineId } = paste;
  const shotCount = ctx.linesById.get(lineId)?.shotCount ?? 0;
  const commands: BatchCommand[] = [];
  let { credit } = o;
  for (const row of drafts) {
    const line = lineOf.get(row.key) ?? null;
    const values = new Map<DataColumnKey, unknown>();
    const refused = new Set<DataColumnKey>();
    for (const [colKey, meta] of DATA_COLUMN_BY_KEY) {
      const input = inputAt(line, row.key, colKey);
      if (isBlank(input)) continue;
      const cell = { rowKey: row.key, colKey, outside: false };
      const applies = appliesTo(colKey, row.slot);
      const read: Verdict = !applies || !meta.editable
        ? { reason: `dataWorkspace.skipped.${applies ? 'computed' : 'na'}` }
        : readInput(input!, colKey, null, ctx);
      if ('reason' in read) {
        refused.add(colKey);
        add({ ...cell, state: applies && meta.editable ? 'invalid' : 'locked', text: input!.text, reason: read.reason });
      } else {
        values.set(colKey, read.value);
        add({ ...cell, state: 'set', text: valueText(colKey, read.value, ctx), value: read.value });
      }
    }

    // An average beside one of its legs: the legs win, as in an edit, and the
    // cell shows the average they make.
    for (const [avg, legs] of AVERAGED_LEGS) {
      const given = legs.map((k) => values.get(k)).filter((v): v is number => typeof v === 'number');
      if (given.length === 0 || !values.delete(avg)) continue;
      const mean = avg === 'azimuth' ? meanOrLoneLeg(given[0]!, given[1] ?? NaN) : given.reduce((a, b) => a + b, 0) / given.length;
      add({ rowKey: row.key, colKey: avg, state: 'set', text: valueText(avg, mean, ctx), value: mean, outside: false });
    }

    if (row.slot === 'station') {
      const station_ref = { line_id: lineId, station_index: shotCount + row.step };
      const name = values.get('name');
      const comment = values.get('comment');
      if (typeof name === 'string') commands.push({ type: 'set_station_name', station_ref, name });
      if (typeof comment === 'string') commands.push({ type: 'set_station_comment', station_ref, comment });
      continue;
    }

    const missing = REQUIRED.filter((k) => !values.has(k));
    if (!AZIMUTHS.some((k) => values.has(k))) {
      const cols = shown.includes('azimuth') ? (['azimuth'] as const) : AZIMUTHS.filter((k) => shown.includes(k));
      missing.push(...cols);
    }
    for (const colKey of missing) {
      if (!refused.has(colKey)) add({ rowKey: row.key, colKey, state: 'missing', text: '', reason: 'dataWorkspace.staged.required', outside: false });
    }
    const made = draftShot(values, credit);
    if (made) {
      commands.push({ type: 'create_shot', line_id: lineId, shot: made });
      credit = made.credit ?? credit;
    }
    // A new shot was surveyed with the one it continues, unless told otherwise.
    for (const colKey of shown) {
      const field = CREDIT_FIELD[colKey];
      if (!field || values.has(colKey) || refused.has(colKey)) continue;
      const text = valueText(colKey, colKey === 'date' ? credit?.date : credit?.[colKey as 'surveyors' | 'explorers'], ctx);
      if (text !== '') add({ rowKey: row.key, colKey, state: 'inherited', text, outside: false });
    }
  }
  return commands;
}

/** The credit of the line's last shot, once the paste's own edits are in. */
function lastCredit(lineId: number, edits: readonly DataCellEdit[], ctx: DataModelCtx): SurveyCredit | undefined {
  const line = ctx.linesById.get(lineId);
  if (!line || line.shotCount === 0) return undefined;
  const shotIndex = line.shotCount - 1;
  const stored = shotCredit(ctx, { lineId, shotIndex, shotId: ctx.data.shotIds[line.shotOffset + shotIndex]! });
  const cells = edits.flatMap(({ row, colKey, value }) => {
    const field = CREDIT_FIELD[colKey];
    return field && row.kind === 'shot' && row.lineId === lineId && row.shotIndex === shotIndex ? [{ colKey: field, value }] : [];
  });
  return withCredit(stored, cells);
}

/** `credit` with the given cells set; as it is when they change nothing. */
function withCredit(credit: SurveyCredit | undefined, cells: { colKey: string; value: unknown }[]): SurveyCredit | undefined {
  const edit = creditEditForCells(credit ? { credit } : {}, cells);
  if (!edit) return credit;
  return {
    surveyors: edit.set_surveyors ?? credit?.surveyors ?? [],
    explorers: edit.set_explorers ?? credit?.explorers ?? [],
    date: edit.set_date !== undefined ? edit.set_date : (credit?.date ?? null),
  };
}

/** The new shot, or null while a reading is missing. */
function draftShot(values: ReadonlyMap<DataColumnKey, unknown>, previous: SurveyCredit | undefined): ShotData | null {
  const fields: { colKey: string; value: unknown }[] = [];
  const credits: { colKey: string; value: unknown }[] = [];
  for (const [key, value] of values) {
    const field = SHOT_FIELD[key];
    const creditField = CREDIT_FIELD[key];
    if (field) fields.push({ colKey: field, value });
    else if (creditField) credits.push({ colKey: creditField, value });
  }
  const data = buildShotUpdates({ azimuth_in: NaN, azimuth_out: NaN, pitch_in: null, pitch_out: null }, fields) as Partial<ShotData>;
  const shot = completeDraftData({ key: 0, anchor: 'end', data });
  if (!shot) return null;
  shot.temperature = data.temperature ?? null;
  // Without one of its own the backend gives it the credit of the shot before.
  const credit = credits.length > 0 ? withCredit(previous, credits) : undefined;
  if (credit) shot.credit = credit;
  return shot;
}

/** The cut cells to empty: those whose value has a place in this mode, minus
 *  the ones the paste itself writes on. */
function cutSources(
  paste: StagedPaste,
  cells: ReadonlyMap<string, StageCell>,
  places: readonly StagedPlace[],
): Stage['cutSources'] {
  const out = new Map<string, { rowKey: string; colKey: DataColumnKey }>();
  for (const { line, rowKey } of places) {
    paste.colKeys.forEach((colKey, j) => {
      const cut = paste.lines[line]![j]?.cut;
      const state = cells.get(stageKey(rowKey, colKey))?.state;
      if (!cut || (state !== 'set' && state !== 'same') || cells.has(stageKey(cut.rowKey, cut.colKey))) return;
      out.set(stageKey(cut.rowKey, cut.colKey), cut);
    });
  }
  return [...out.values()];
}

/** The problem to go to after a cell (the first one without it): readings to
 *  type or correct. A locked cell cannot be corrected, so it is the last resort. */
export function nextProblem(stage: Stage, shown: readonly DataColumnKey[], after?: { rowKey: string; colKey: string }): StageCell | null {
  const fixable = stage.problems.filter((p) => p.state !== 'locked');
  if (fixable.length === 0) return stage.problems[0] ?? null;
  if (!after) return fixable[0]!;
  const rowRank = new Map(stage.rows.map((r, i) => [r.key, i]));
  const at = [rowRank.get(after.rowKey) ?? -1, shown.indexOf(after.colKey as DataColumnKey)] as const;
  return (
    fixable.find((p) => {
      const r = rowRank.get(p.rowKey)!;
      return r > at[0] || (r === at[0] && shown.indexOf(p.colKey) > at[1]);
    }) ?? fixable[0]!
  );
}

/**
 * What a paste would do, cell by cell, decided before anything is written.
 *
 * Every pasted value gets a verdict against the cell it lands on. The grid then
 * does one of three things with a plan that holds a problem (#917):
 *   - `pastePreview` (Data, Survey): nothing is written; the values are shown in
 *     place until the problems are fixed or the paste is cancelled;
 *   - `refusedText` (a form: Add line, the shot editor): the good values go into
 *     the form and refused text stays in its cell, to be fixed there;
 *   - neither (Plan's tables): the good values are written and the rest counted.
 *
 * Pure: no React, no DOM. A cell of a row the paste passed over, or of a column
 * that has no meaning on its row and got no text, is not in the plan at all.
 */
import type { CellEdit, GridColumn } from './types';
import type { GridLabels } from './gridLabels';
import type { PasteTarget, Rect } from './gridGeometry';
import { parseLocaleNumber } from './gridClipboard';
import { NOT_APPLICABLE } from './gridApplicable';

/** One pasted value: the text as it was on the clipboard, and for the grid's
 *  own copy the raw value behind it (full precision). */
export interface PasteInput {
  text: string;
  source?: { value: unknown; colKey: string };
  /** Typed into the cell, so it is meant to the last digit; see `judgeCell`. */
  typed?: true;
}

/** What a pasted value would do to its cell. */
export type CellVerdict =
  /** A value the column takes. */
  | { state: 'ok'; value: unknown }
  /** What the cell already holds: nothing to write, never an error. */
  | { state: 'same' }
  /** Not a value the column takes (`blank`: a required reading is missing). */
  | { state: 'invalid'; reason: string; hint: string | null; blank: boolean }
  /** The cell cannot change and the pasted value differs. */
  | { state: 'locked'; reason: string };

export const isProblem = (v: { state: string }): boolean => v.state === 'invalid' || v.state === 'locked';

export interface JudgeDeps<Row> {
  unsavedAt?: (rowIdx: number) => boolean;
  rowAt: (rowIdx: number) => Row | undefined;
  /** The column applies to this row at all. */
  applicable: (rowIdx: number, col: GridColumn<Row>) => boolean;
  editable: (rowIdx: number, col: GridColumn<Row>) => boolean;
  locale: string;
  labels: GridLabels;
}

/** Nothing there, whichever way the value spells it. */
export const isBlankValue = (v: unknown): boolean =>
  v === null || v === undefined || v === '' || (typeof v === 'number' && !Number.isFinite(v));

const sameValue = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (isBlankValue(a) && isBlankValue(b)) ||
  // A list cell (people): the same entries are the same value.
  (Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b));

export const isNumberColumn = (col: Pick<GridColumn<never>, 'kind'>): boolean =>
  col.kind === 'number' || col.kind === 'number-nullable';

/** Full-precision, group-free, locale-decimal text for editing a value: it
 *  reads back through `parseLocaleNumber` as the same number. */
export const formatEditValue = (value: unknown, locale: string): string => {
  if (typeof value === 'number') {
    // Non-finite (e.g. a draft row's unset field) edits as empty, never "NaN".
    return Number.isFinite(value)
      ? new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 12 }).format(value)
      : '';
  }
  return String(value ?? '');
};

/** Coerce typed or pasted text by the column's own parser, else by its kind.
 *  `undefined` = no value to write. */
export function parseCell<Row>(col: GridColumn<Row>, raw: string, row: Row | undefined, locale: string): unknown {
  if (row !== undefined && col.parse) return col.parse(raw, row);
  if (isNumberColumn(col)) {
    if (raw.trim() === '') return col.kind === 'number-nullable' ? null : undefined;
    return parseLocaleNumber(raw, locale);
  }
  return raw;
}

/** The text a cell shows for a value it does not hold yet. */
export const pastedText = <Row>(col: GridColumn<Row>, value: unknown, row: Row): string =>
  col.formatPasted ? col.formatPasted(value) : col.format ? col.format(value, row) : String(value ?? '');

/** The text a cell shows now. */
export const storedText = <Row>(col: GridColumn<Row>, row: Row, rowIdx: number): string => {
  const value = col.getValue(row, rowIdx);
  return col.format ? col.format(value, row) : String(value ?? '');
};

export function judgeCell<Row>(deps: JudgeDeps<Row>, col: GridColumn<Row>, rowIdx: number, input: PasteInput): CellVerdict {
  const { locale, labels } = deps;
  const row = deps.rowAt(rowIdx);
  const { text, source } = input;
  if (row === undefined) return { state: 'locked', reason: labels.problem.locked };
  if (!deps.applicable(rowIdx, col)) {
    return text.trim() === '' ? { state: 'same' } : { state: 'locked', reason: labels.problem.notApplicable };
  }
  const blank = source ? isBlankValue(source.value) : text.trim() === '';
  // The grid's own copy keeps its raw value inside one column; across columns
  // it is read again by the new column, from full-precision text.
  const value =
    source && source.colKey === col.key && !blank
      ? source.value
      : parseCell(col, source ? formatEditValue(source.value, locale) : text, row, locale);
  const stored = col.getValue(row, rowIdx);
  // A displayed carry in a draft has not been entered yet. Pasting that
  // same reading explicitly accepts it.
  const acceptDraft = !blank && deps.unsavedAt?.(rowIdx) && deps.editable(rowIdx, col);
  // Text columns: a blank the parser refuses (a station's name) keeps the cell.
  if (value === undefined ? blank && (isBlankValue(stored) || !isNumberColumn(col)) : !acceptDraft && sameValue(value, stored)) {
    return { state: 'same' };
  }
  const editable = deps.editable(rowIdx, col);
  // Nothing pasted over a column nobody edits asks for nothing.
  if (blank && !col.editable && !col.isEditable) return { state: 'same' };
  // The text the cell shows, back on the cell it came from (a row that went
  // through a spreadsheet): no change either. Taking the rounded text for a new
  // reading would cost the digits behind it, and for an average turn its legs.
  if (!acceptDraft && (!editable || (!input.typed && !source)) && text.trim() === storedText(col, row, rowIdx).trim()) return { state: 'same' };
  if (!editable) return { state: 'locked', reason: col.lockedReason?.(row, rowIdx) ?? labels.problem.locked };
  if (value === undefined) {
    const reason = blank ? labels.problem.missing : (col.unreadable ?? (isNumberColumn(col) ? labels.problem.notANumber : labels.problem.unreadable));
    const hint = !blank && col.kind === 'number-nullable' ? labels.problem.mayBeEmpty : null;
    return { state: 'invalid', reason, hint, blank };
  }
  const reason = col.validate?.(value, row) ?? null;
  if (reason !== null) return { state: 'invalid', reason, hint: col.fixHint?.(value) ?? null, blank: false };
  return { state: 'ok', value };
}

/** Why a form's row cannot take a text it keeps, as one sentence. */
export function refusalOf<Row>(col: GridColumn<Row>, row: Row, text: string, locale: string, labels: GridLabels): string {
  const verdict = judgeCell({ rowAt: () => row, applicable: () => true, editable: () => true, locale, labels }, col, 0, { text });
  return verdict.state === 'invalid' ? sentence(verdict.reason) : '';
}

/** A header inside a sentence: "Len (m)" is "Len". */
export const bareHeader = (header: string): string => header.replace(/\s*\([^()]*\)$/, '');

const QUOTED_MAX = 60;

/** Pasted or stored text inside a message: on one line and not too long (one
 *  stray quote can put a whole clipboard into one cell). */
export function quoted(text: string): string {
  const line = text.slice(0, QUOTED_MAX * 4).replace(/\s+/g, ' ').trim();
  if (line.length <= QUOTED_MAX && text.length <= QUOTED_MAX * 4) return line;
  return `${line.slice(0, QUOTED_MAX).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`;
}

/** A reason as a sentence, whether or not the column wrote its full stop. */
export const sentence = (s: string): string => (/[.!?]$/.test(s) ? s : `${s}.`);

/** One cell of a plan. */
export interface PlannedCell {
  row: number;
  colKey: string;
  input: PasteInput;
  verdict: CellVerdict;
  /** The cut cell this value came from: it empties once the value has landed. */
  cut?: { row: number; colKey: string };
}

/** The grid's own copy, as `copyStash` keeps it. */
export interface PasteStash {
  values: unknown[][];
  colKeys: string[];
}

export function planPaste<Row>(opts: {
  targets: readonly PasteTarget[];
  colAt: (colIdx: number) => GridColumn<Row> | undefined;
  judge: JudgeDeps<Row>;
  rect: Rect;
  /** Clipboard size, to map a target back onto the stash. */
  clip: { h: number; w: number };
  stash: PasteStash | null;
  /** The pending cut the stash was taken from. */
  cutRect: Rect | null;
}): PlannedCell[] {
  const { targets, colAt, judge, rect, clip, stash, cutRect } = opts;
  const single = clip.h === 1 && clip.w === 1;
  const cells: PlannedCell[] = [];
  for (const t of targets) {
    const col = colAt(t.colIdx);
    if (!col) continue;
    let input: PasteInput = { text: t.raw };
    let cut: PlannedCell['cut'];
    if (stash) {
      const si = single ? 0 : (t.row - rect.r0) % clip.h;
      const sj = single ? 0 : (t.colIdx - rect.c0) % clip.w;
      const colKey = stash.colKeys[sj];
      const value = stash.values[si]?.[sj];
      if (value === NOT_APPLICABLE) continue; // nothing was there to move
      // A calculated column copied with its row: not a value to put back.
      if (colKey === col.key && !col.editable && !col.isEditable) continue;
      if (colKey !== undefined) {
        input = { text: t.raw, source: { value, colKey } };
        if (cutRect) cut = { row: cutRect.r0 + si, colKey };
      }
    }
    if (!judge.applicable(t.row, col) && t.raw.trim() === '') continue;
    cells.push({ row: t.row, colKey: col.key, input, verdict: judgeCell(judge, col, t.row, input), ...(cut ? { cut } : {}) });
  }
  return cells;
}

/** The writes of a plan's good cells. */
export const editsOf = (cells: readonly PlannedCell[]): CellEdit[] =>
  cells.flatMap((c) => (c.verdict.state === 'ok' ? [{ row: c.row, colKey: c.colKey, value: c.verdict.value }] : []));

/**
 * The cut cells a finished move empties: those whose value landed, minus the
 * ones the paste itself covers. Emptying a required cell has no value to write,
 * so it comes back under `missing` for the grid to treat like Delete.
 */
export function cutSourceEdits<Row>(
  landed: readonly { row: number; colKey: string; cut?: { row: number; colKey: string } | undefined }[],
  deps: Pick<JudgeDeps<Row>, 'rowAt' | 'editable' | 'locale'> & { columnByKey: ReadonlyMap<string, GridColumn<Row>> },
): { edits: CellEdit[]; missing: { row: number; colKey: string }[] } {
  const id = (row: number, colKey: string) => `${row}:${colKey}`;
  const covered = new Set(landed.map((c) => id(c.row, c.colKey)));
  const edits: CellEdit[] = [];
  const missing: { row: number; colKey: string }[] = [];
  for (const { cut } of landed) {
    if (!cut || covered.has(id(cut.row, cut.colKey))) continue;
    covered.add(id(cut.row, cut.colKey)); // a tiled cut lands more than once
    const col = deps.columnByKey.get(cut.colKey);
    if (!col || !deps.editable(cut.row, col)) continue;
    const value = parseCell(col, '', deps.rowAt(cut.row), deps.locale);
    if (value === undefined) missing.push(cut);
    else edits.push({ row: cut.row, colKey: cut.colKey, value });
  }
  return { edits, missing };
}

/** Clear previously refused text when a paste restores the stored value. */
export function restoredCells<Row>(
  plan: readonly PlannedCell[],
  rows: readonly Row[],
  columnByKey: ReadonlyMap<string, GridColumn<Row>>,
  refusedAt?: (row: number, colKey: string) => unknown,
): CellEdit[] {
  if (!refusedAt) return [];
  return plan.flatMap((c): CellEdit[] => {
    if (c.verdict.state !== 'same' || !refusedAt(c.row, c.colKey)) return [];
    const col = columnByKey.get(c.colKey);
    if (!col) return [];
    const stored = col.getValue(rows[c.row]!, c.row);
    return [{ row: c.row, colKey: c.colKey, value: isBlankValue(stored) ? undefined : stored }];
  });
}

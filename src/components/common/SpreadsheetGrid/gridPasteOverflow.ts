/**
 * A paste that runs past the rows it started on.
 *
 * A host whose rows come in groups that must not run into each other (the lines
 * of the Data workspace, `recordPolicy.group`) gets such a paste as data instead
 * of as edits: every clipboard line with something in it, the rows of the
 * starting group it fits on, and the rows of other groups it would land on. The
 * grid writes nothing; the host decides.
 *
 * Pure: positions only, no React, no DOM.
 */
import type { PastePlacement, Rect } from './gridGeometry';
import { placePaste } from './gridGeometry';
import { NOT_APPLICABLE } from './gridApplicable';

/** One clipboard cell. */
export interface PasteInput {
  text: string;
  /** The raw value behind the grid's own copy (the text is display-formatted). */
  source?: { value: unknown; colKey: string };
  /** The cut cell it came from: emptied once the value has landed. */
  cut?: { row: number; colKey: string };
}

/** Clipboard line `line` lands on grid row `row`. */
export interface PastePlace {
  line: number;
  row: number;
}

/** How far down the row kinds of an interleaved grid repeat, at the most. */
const KIND_LOOKAHEAD = 50;

/**
 * Which rows a clipboard line can land on, for a grid that interleaves row
 * kinds (stations between shots).
 *
 * Mostly each line by itself: every value needs a column the row has. A blank
 * line, or one with only a comment, fits every kind, and what it means depends
 * on the rest. Text copied from such a grid has the row of the other kind
 * between every two full lines. Two full lines directly after each other are
 * whole shots from elsewhere: there a blank line is a shot with nothing
 * measured, and must take a shot's row. Put on a station it would blank that
 * station's comment and move every shot after it up by one. `needs` then holds
 * the columns each line, blank ones too, needs a cell for. The grid's `own`
 * copy always has its station rows in it.
 */
export function lineRules(o: {
  clip: readonly (readonly string[])[];
  from: number;
  c0: number;
  rowCount: number;
  takes: (row: number) => boolean;
  has: (row: number, colIdx: number) => boolean;
  own: boolean;
}): { needs: number[] | null; lineFits: (row: number, line: readonly string[]) => boolean } {
  const { clip, from, c0, has } = o;
  const byLine = (row: number, line: readonly string[]) => line.every((text, j) => text.trim() === '' || has(row, c0 + j));
  if (o.own) return { needs: null, lineFits: byLine };
  const width = clip.reduce((m, line) => Math.max(m, line.length), 0);
  const used = Array.from({ length: width }, (_, j) => j).filter((j) => clip.some((line) => (line[j] ?? '').trim() !== ''));
  const holdsAll = (row: number) => used.every((j) => has(row, c0 + j));
  let full = false;
  let partial = -1;
  for (let r = from; r < Math.min(o.rowCount, from + KIND_LOOKAHEAD); r++) {
    if (!o.takes(r)) continue;
    if (holdsAll(r)) full = true;
    else if (partial < 0) partial = r;
  }
  const loose = full && partial >= 0 ? clip.map((line) => byLine(partial, line)) : [];
  const whole = loose.includes(true) && loose.some((l, i) => i > 0 && !l && !loose[i - 1]);
  return whole ? { needs: used, lineFits: holdsAll } : { needs: null, lineFits: byLine };
}

export interface PasteOverflow {
  startRow: number;
  /** Destination columns, left to right. */
  colKeys: string[];
  /** Every line with something to paste, a cell per destination column. `null` =
   *  a copied cell that held nothing for its row. */
  lines: (PasteInput | null)[][];
  /** Lines that fit on the starting group: the first ones, without a break. */
  inside: PastePlace[];
  /** The rest, on rows of other groups. A line in neither has no row left. */
  outside: PastePlace[];
  /** The clipboard fills or tiles a selection that spans groups, instead of
   *  running down past the end. */
  fills: boolean;
  /** Positions in `colKeys` every line needs a cell for ({@link lineRules}). */
  needs: number[] | null;
  /** Drop the copy / cut marquee: the paste was written. */
  settle: () => void;
}

export interface OverflowInput {
  clip: string[][];
  placed: PastePlacement;
  rect: Rect;
  /** Keys of the visible columns. */
  colKeys: readonly string[];
  rowCount: number;
  /** The grid's own copy, when the clipboard still holds it. */
  stash: { values: unknown[][]; colKeys: string[] } | null;
  /** The pending cut that copy was taken from. */
  cutRect: Rect | null;
  groupOf: (row: number) => number | string;
  rowTakes: (row: number, c0: number, c1: number) => boolean;
  lineFits: (row: number, line: readonly string[]) => boolean;
  needs: number[] | null;
}

const hasText = (cells: readonly (PasteInput | null)[]): boolean => cells.some((c) => c !== null && c.text.trim() !== '');

/**
 * Split a placed paste at the end of the group it started on. `inside` holds the
 * rows it covers there. `overflow` is null when nothing with a value is left
 * beyond them: copied gaps and trailing blank lines are not worth a question.
 */
export function splitPaste(o: OverflowInput): { inside: Set<number>; overflow: Omit<PasteOverflow, 'settle'> | null } {
  const { clip, placed, rect, stash, cutRect } = o;
  const cw = clip.reduce((m, r) => Math.max(m, r.length), 0);
  const group = o.groupOf(rect.r0);
  const firstOut = placed.lines.findIndex(({ r }) => o.groupOf(r) !== group);
  const within = firstOut < 0 ? placed.lines : placed.lines.slice(0, firstOut);
  const inside = new Set(within.map(({ r }) => r));

  const cellsOf = (i: number): (PasteInput | null)[] =>
    Array.from({ length: placed.destCols }, (_, k) => {
      const j = k % cw;
      const text = clip[i]?.[j] ?? '';
      const colKey = stash?.colKeys[j];
      if (!stash || colKey === undefined) return { text };
      const value = stash.values[i]?.[j];
      if (value === NOT_APPLICABLE) return null;
      return { text, source: { value, colKey }, ...(cutRect ? { cut: { row: cutRect.r0 + i, colKey } } : {}) };
    });

  // What is left: placed beyond the group, then what found no row at all.
  const rest = placed.lines.slice(within.length).map(({ r, i }) => ({ r, cells: cellsOf(i) }));
  if (!placed.fills) {
    for (let i = placed.lines.length; i < clip.length; i++) rest.push({ r: -1, cells: cellsOf(i) });
  }
  const left = stash ? rest.filter(({ cells }) => cells.some((c) => c !== null)) : rest;
  while (left.length > 0 && !hasText(left[left.length - 1]!.cells)) left.pop();
  if (left.length === 0) return { inside, overflow: null };

  const lines = [...within.map(({ i }) => cellsOf(i)), ...left.map(({ cells }) => cells)];
  return {
    inside,
    overflow: {
      startRow: rect.r0,
      colKeys: o.colKeys.slice(rect.c0, rect.c0 + placed.destCols),
      lines,
      inside: within.map(({ r }, line) => ({ line, row: r })),
      outside: placed.fills
        ? left.map(({ r }, k) => ({ line: within.length + k, row: r }))
        : flow(o, left.map(({ cells }) => cells.map((c) => c?.text ?? '')), within),
      fills: placed.fills,
      needs: o.needs,
    },
  };
}

/** Lay the leftover lines on the rows after the last one the paste covers. A
 *  copy of the grid's own is laid out afresh here: its gaps match the rows it
 *  came from, not the header and first station of the next group. */
function flow(o: OverflowInput, texts: string[][], within: readonly { r: number }[]): PastePlace[] {
  const { c0 } = o.rect;
  const c1 = c0 + o.placed.destCols - 1;
  let from = (within[within.length - 1]?.r ?? o.rect.r0 - 1) + 1;
  while (from < o.rowCount && !o.rowTakes(from, c0, c1)) from++;
  if (from >= o.rowCount) return [];
  const { lines } = placePaste(texts, { r0: from, r1: from, c0, c1: c0 }, o.rowCount, o.colKeys.length, false, o.rowTakes, o.lineFits);
  return lines.map(({ r, i }) => ({ line: within.length + i, row: r }));
}

/** Plan the grid targets before validating individual cell values. */
export function placeGridPaste(options: Pick<OverflowInput, 'clip' | 'rect' | 'colKeys' | 'rowCount' | 'stash' | 'cutRect'> & {
  groupOf: OverflowInput['groupOf'] | undefined;
  unsavedAt: (r: number) => boolean;
  applicable: (r: number, c: number) => boolean | undefined;
  pasteGrowsRows: boolean;
}) {
  const { clip, rect, colKeys, rowCount, stash: internal, cutRect, groupOf, unsavedAt, applicable, pasteGrowsRows } = options;
  const colCount = colKeys.length;
  // External lines flow past rows none of the target columns applies to, and
  // past rows that cannot hold what the line says (placePaste); the stash
  // already carries those gaps and maps 1:1.
  const applies = (r: number, c: number): boolean => {
    return applicable(r, c) === true;
  };
  const rowTakes = (r: number, c0: number, c1: number): boolean => {
    if (unsavedAt(r) !== unsavedAt(rect.r0)) return false;
    for (let c = c0; c <= c1; c++) if (applies(r, c)) return true;
    return false;
  };
  const { needs, lineFits } = lineRules({
    clip, from: rect.r0, c0: rect.c0, rowCount, own: !!internal,
    takes: (r) => rowTakes(r, rect.c0, rect.c0 + clip.reduce((m, line) => Math.max(m, line.length), 1) - 1),
    has: (r, c) => applicable(r, c) !== false,
  });
  const placed = placePaste(
    clip, rect, rowCount, colCount, !!pasteGrowsRows, internal ? undefined : rowTakes, internal ? undefined : lineFits,
  );
  const { clipped } = placed;
  let { targets } = placed;
  if (groupOf) {
    if (clipped > placed.clippedRows * placed.destCols) return { targets, clipped, tooWide: true };
    const { inside, overflow } = splitPaste({
      clip, placed, rect, colKeys, rowCount, stash: internal, cutRect, groupOf, rowTakes, lineFits, needs,
    });
    if (overflow) return { targets, clipped, overflow };
    targets = targets.filter((t) => inside.has(t.row));
  }
  return { targets, clipped };
}

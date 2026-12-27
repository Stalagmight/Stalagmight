/**
 * The state of a paste that is held because some of it cannot be written: the
 * pasted cells with their text, the corrections made so far, and the view to go
 * back to (#917). Nothing in it has reached the host's data.
 *
 * The host holds this value (`pastePreview.value`), so it outlives the grid: a
 * mode or line switch keeps the paste. It therefore names rows by what they are,
 * never by where they are, and stores no verdicts: whether a value fits its cell is worked out
 * against the rows as they are now (`usePastePreview`).
 *
 * Pure functions; every change is one step of {@link PastePreview.past}, which
 * is what Undo walks back through while the preview is open.
 */
import type { GridSelection } from './types';
import type { PasteInput, PlannedCell } from './gridPastePlan';
import type { PasteHabit } from './pasteHabits';

export interface PendingCell {
  /** {@link rowRef} of the row the value goes to. */
  row: string;
  colKey: string;
  input: PasteInput;
  /** The user chose to keep the value the cell has: this one is not pasted. */
  kept?: true;
  /** The cut cell the value came from (see `PlannedCell.cut`). */
  cut?: { row: string; colKey: string };
}

/** A change offered for the cells written like the one just corrected. */
export interface PasteOffer {
  habit: PasteHabit;
  /** The column it is limited to; null for locked cells, which span columns. */
  colKey: string | null;
  /** What was corrected, for the offer's sentence. */
  from: string;
  to: string;
}

interface Step {
  cells: readonly PendingCell[];
  offer: PasteOffer | null;
}

export interface PastePreview extends Step {
  past: readonly Step[];
  future: readonly Step[];
  /** The selection and scroll from before the paste, for Cancel. */
  back: { selection: GridSelection; top: number; left: number };
  /** The host is writing it: nothing may change or drop it until that settles. */
  writing?: true;
}

/** A row by key; a row the paste adds at the end by its place there. */
export const rowRef = (rowIdx: number, keyAt: (rowIdx: number) => string | number, growFrom: number): string =>
  rowIdx >= growFrom ? `+${rowIdx - growFrom}` : `=${keyAt(rowIdx)}`;

/** `ids` with the repeats told apart by their order ("7", "7#2"): row ids for a
 *  table that can show one thing twice (a line through its own station). */
export function occurrenceIds(ids: readonly (string | number)[]): string[] {
  const seen = new Map<string | number, number>();
  return ids.map((id) => {
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    return n === 1 ? String(id) : `${id}#${n}`;
  });
}

/** The host's rows a preview holds values for, as its `rowId` (or the grid's
 *  `rowKey`) names them. */
export const pastePreviewRowIds = (p: PastePreview | null | undefined): string[] =>
  p ? [...new Set(p.cells.flatMap((c) => (c.row.startsWith('=') ? [c.row.slice(1)] : [])))] : [];

/** How many rows past `growFrom` a preview needs on screen. */
export const pastePreviewGrowth = (p: PastePreview | null | undefined): number =>
  p ? p.cells.reduce((n, c) => (c.row.startsWith('+') ? Math.max(n, Number(c.row.slice(1)) + 1) : n), 0) : 0;

export function openPastePreview(
  planned: readonly PlannedCell[],
  refOf: (rowIdx: number) => string,
  back: PastePreview['back'],
): PastePreview {
  return {
    cells: planned.map((c) => ({
      row: refOf(c.row),
      colKey: c.colKey,
      input: c.input,
      ...(c.cut ? { cut: { row: refOf(c.cut.row), colKey: c.cut.colKey } } : {}),
    })),
    offer: null,
    past: [],
    future: [],
    back,
  };
}

/** Replace cells (one undoable step). */
export function changePastePreview(
  p: PastePreview,
  changes: ReadonlyMap<PendingCell, PendingCell>,
  offer: PasteOffer | null,
): PastePreview {
  if (changes.size === 0) return p.offer === offer ? p : { ...p, offer };
  return {
    ...p,
    cells: p.cells.map((c) => changes.get(c) ?? c),
    offer,
    past: [...p.past, { cells: p.cells, offer: p.offer }],
    future: [],
  };
}

/** One correction back; null = none left, the paste itself is undone. */
export function undoPastePreview(p: PastePreview): PastePreview | null {
  const step = p.past[p.past.length - 1];
  return step
    ? { ...p, ...step, past: p.past.slice(0, -1), future: [{ cells: p.cells, offer: p.offer }, ...p.future] }
    : null;
}

export function redoPastePreview(p: PastePreview): PastePreview {
  const [step, ...future] = p.future;
  return step ? { ...p, ...step, past: [...p.past, { cells: p.cells, offer: p.offer }], future } : p;
}

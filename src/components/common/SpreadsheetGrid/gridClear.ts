/**
 * What a Delete over a selection rectangle should do, decided before anything
 * moves, and what the context menu says about it. Pure so the rule is readable
 * and testable on its own, and so the grid component - which sits at its size
 * ratchet - only has to apply the result.
 *
 * A REQUIRED cell ({@link GridColumn.required}) is never blanked
 * on a stored row: the record still holds the reading, so an empty cell would
 * hide it from the reader while totals, the map and Undo go on using it (#918).
 * One such cell opens the replacement editor instead (`beginEdit`); in a range
 * it is `kept`, and the host says so. Only a DRAFT row can really lose the
 * field, so only there is it `dropped`.
 */
import type { CellCoord, CellEdit, GridColumn } from './types';
import type { GridLabels } from './gridLabels';
import type { Rect } from './gridGeometry';

export interface ClearPlan {
  /** Cells that take a real empty value (nullable number -> null, text -> ''). */
  edits: CellEdit[];
  /** Required cells of draft rows that hold a value: the host drops the field. */
  dropped: CellCoord[];
  /** Required cells of stored rows: they keep their value. */
  kept: CellCoord[];
  /** Cells a range clear passes over although they could be cleared
   *  ({@link GridColumn.keepInRangeClear}). */
  passedOver: CellCoord[];
  /** Optional cells with a value that take no edit (a frozen shot's
   *  inclination) in a selection where others do. */
  locked: CellCoord[];
}

/**
 * Everything that reads as "no value" here: an absent field, an empty string,
 * and the non-finite number hosts use as an unset sentinel. A clear whose parsed
 * empty and the cell's current value are BOTH blank has nothing to do, whatever
 * spelling of empty each of them picked.
 */
export function isBlank(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    value === '' ||
    (typeof value === 'number' && !Number.isFinite(value))
  );
}

export interface ClearPlanInput<Row> {
  rect: Rect;
  colAt: (c: number) => GridColumn<Row> | undefined;
  cellEditable: (row: number, col: GridColumn<Row>) => boolean;
  /** Does the column apply to the row at all (a locked cell still does). */
  cellApplicable: (row: number, col: GridColumn<Row>) => boolean;
  /** The cell must have a value ({@link GridColumn.required}). */
  isRequired: (row: number, col: GridColumn<Row>) => boolean;
  /** Route through the column's coercion: nullable yields null, text its empty. */
  parseForColumn: (col: GridColumn<Row>, raw: string, row: number) => unknown;
  /** The cell's current value, to tell a real clear from a no-op one. */
  valueAt: (row: number, col: GridColumn<Row>) => unknown;
  /** A row that is no stored record yet: its required cells can be emptied. */
  isDraft: (row: number) => boolean;
}

export function planClear<Row>(opts: ClearPlanInput<Row>): ClearPlan {
  const { rect, colAt, cellEditable, cellApplicable, isRequired, parseForColumn, valueAt, isDraft } = opts;
  const plan: ClearPlan = { edits: [], dropped: [], kept: [], passedOver: [], locked: [] };
  const range = rect.c1 > rect.c0;
  let writable = false;
  for (let r = rect.r0; r <= rect.r1; r++) {
    for (let c = rect.c0; c <= rect.c1; c++) {
      const col = colAt(c);
      if (!col || !(col.editable || col.isEditable) || !cellApplicable(r, col)) continue;
      const editable = cellEditable(r, col);
      writable ||= editable;
      const current = valueAt(r, col);
      if (isRequired(r, col)) {
        if (isBlank(current)) continue;
        if (!isDraft(r)) plan.kept.push({ row: r, colKey: col.key });
        else if (editable) plan.dropped.push({ row: r, colKey: col.key });
        continue;
      }
      const value = parseForColumn(col, '', r);
      // Writing back what the cell already holds is not an edit. It cost more
      // than an idle undo entry: the optional columns all parse '' to a real
      // value (comment -> null, kind -> 'Normal'), so Delete anywhere on a
      // host's trailing blank row - or a column-wide clear that reached it -
      // handed that host an edit and grew the table by one empty row.
      if (value === undefined || Object.is(value, current) || (isBlank(value) && isBlank(current))) continue;
      if (!editable) plan.locked.push({ row: r, colKey: col.key });
      else if (range && col.keepInRangeClear && !isDraft(r)) plan.passedOver.push({ row: r, colKey: col.key });
      else plan.edits.push({ row: r, colKey: col.key, value });
    }
  }
  // Nothing in the range takes an edit (a read-only table): that is the one
  // reason for all of it, and the host has its own way to say so.
  return writable ? plan : { ...plan, kept: [], locked: [] };
}

/** The columns of `cells` in display order, by the name `nameOf` gives them. */
export function columnNames<Row>(
  cells: readonly CellCoord[],
  columns: readonly GridColumn<Row>[],
  nameOf: (col: GridColumn<Row>) => string,
): string[] {
  const keys = new Set(cells.map((c) => c.colKey));
  return columns.filter((c) => keys.has(c.key)).map(nameOf);
}

/** The name a sentence uses for a column ("Length", not the header "Len (m)"). */
export const fieldNameOf = <Row,>(col: GridColumn<Row>): string => col.fieldName ?? col.header;

export interface ClearMenuEntry {
  label: string;
  /** Second line: what the entry leaves alone, or why it is off. */
  detail?: string;
  disabled: boolean;
}

/** Up to this many cleared columns are named; more are counted. */
const NAMED_COLUMNS = 6;

/**
 * The menu's Clear entry for a planned clear. It says what will happen before
 * it does: which cells go, and which readings stay because a stored row must
 * have them. A clear that touches every cell of the selection keeps the plain
 * "Clear row".
 */
export function clearMenuEntry<Row>(
  plan: ClearPlan,
  rect: Rect,
  columns: readonly GridColumn<Row>[],
  defaultLabel: string,
  labels: GridLabels,
): ClearMenuEntry {
  const stays = columnNames([...plan.kept, ...plan.passedOver, ...plan.locked], columns, fieldNameOf);
  const count = plan.edits.length + plan.dropped.length;
  if (rect.r0 === rect.r1 && rect.c0 === rect.c1 && plan.kept.length === 1) {
    return { label: labels.replaceValue(stays[0] ?? ''), disabled: false };
  }
  if (count === 0) {
    const detail = stays.length > 0 ? labels.clearKeeps(stays) : labels.clearNothing;
    return { label: defaultLabel, detail, disabled: true };
  }
  if (stays.length === 0) return { label: defaultLabel, disabled: false };
  const goes = columnNames([...plan.edits, ...plan.dropped], columns, (c) => c.header);
  const named = rect.r0 === rect.r1 && goes.length <= NAMED_COLUMNS;
  return {
    label: named ? labels.clearFields(goes) : labels.clearCount(count),
    detail: labels.clearKeeps(stays),
    disabled: false,
  };
}

/** The menu and Delete key use the same action for the current selection. */
export function selectionClearAction<Row>(
  plan: ClearPlan, rect: Rect, columns: readonly GridColumn<Row>[], labels: GridLabels,
  deleteAction: 'rows' | 'cells', run: () => void,
) {
  const count = rect.r1 - rect.r0 + 1;
  const fallback = deleteAction === 'rows'
    ? labels.clearInRows(count)
    : labels.clearCells(count * (rect.c1 - rect.c0 + 1));
  const { label, disabled, detail } = clearMenuEntry(plan, rect, columns, fallback, labels);
  return { label, detail, refusal: disabled ? detail : undefined, run };
}

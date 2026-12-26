/**
 * What the open cell editor's draft means right now. One judgement for the two
 * places that need it - committing it, and drawing the editor (red when a
 * required reading is missing or the draft cannot be saved, #918) - so the look
 * and the outcome can never disagree.
 */
import type { GridColumn } from './types';

export type DraftVerdict =
  /** The draft is what the cell already holds: closing writes nothing. */
  | { kind: 'untouched' }
  /** An emptied required cell of a stored row: closing keeps the reading. */
  | { kind: 'keep' }
  /** An emptied required cell of a draft row: the host drops the field. */
  | { kind: 'drop' }
  /** Not a value for this cell. `reason` is the column's own, null for text it
   *  could not parse at all. */
  | { kind: 'invalid'; reason: string | null }
  | { kind: 'commit'; value: unknown };

export function judgeDraft<Row>(opts: {
  col: GridColumn<Row>;
  row: Row | undefined;
  draft: string;
  /** The draft as seeded from the stored value. */
  initial: string;
  /** The draft through the column's own coercion. */
  parsed: () => unknown;
  /** The cell must have a value ({@link GridColumn.required}). */
  required: boolean;
  /** The row is a stored record: its required cells always hold a reading. */
  stored: boolean;
}): DraftVerdict {
  const { col, row, draft, initial, parsed, required, stored } = opts;
  // An untouched draft just closes the editor - no edit, no undo entry.
  if (draft === initial) return { kind: 'untouched' };
  if (required && draft.trim() === '') return { kind: stored ? 'keep' : 'drop' };
  const value = parsed();
  // An unparseable draft ("15.2m", "1o5") is input to fix, not a request to
  // empty the cell - treating it as a clear told a provisional host to drop a
  // field the user was only mistyping a correction to.
  if (value === undefined) return { kind: 'invalid', reason: null };
  const reason = row === undefined ? null : (col.validate?.(value, row) ?? null);
  return reason ? { kind: 'invalid', reason } : { kind: 'commit', value };
}

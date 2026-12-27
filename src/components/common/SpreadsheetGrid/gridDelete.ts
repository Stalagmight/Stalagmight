/**
 * What the Delete key does to a selection. The key, the menu (which entry
 * comes first) and the shortcut the menu prints all read this one answer, so
 * the menu can never promise something else than the key does.
 */
import type { Rect } from './gridGeometry';

/** What deleting a run of rows is, in the host's words. */
export interface RowDelete {
  /** The menu entry ("Delete shot 4 → 5..."); by default `labels.deleteRows`. */
  label?: string;
  /** Why these rows cannot be deleted. The menu shows the entry off with this
   *  under it, and the key reports it instead of deleting. */
  refusal?: string;
  /** The host asks before any of these rows goes. */
  asks?: boolean;
}

/**
 * `rows` for whole rows and for a header band, which has no cells; `cells` for
 * anything else. Rows picked as rows (the gutter, Shift+Space) always count:
 * they are never emptied by a key that was meant to delete them, also when the
 * host refuses the delete. A drag across every column or select-all counts
 * only when the host asks before it deletes (`RowDelete.asks`): where it
 * deletes at once, a selection of cells stays one.
 */
export function deleteActionFor({
  rect,
  colCount,
  rowsPicked,
  bandsOnly,
  rowDelete,
}: {
  rect: Rect;
  colCount: number;
  /** Picked as rows (gutter, Shift+Space). */
  rowsPicked: boolean;
  /** Every selected row is a header band. */
  bandsOnly: boolean;
  /** What deleting these rows does; null when the host deletes no rows. */
  rowDelete: RowDelete | null;
}): 'rows' | 'cells' {
  if (!rowDelete) return 'cells';
  if (bandsOnly) return 'rows';
  const fullRows = rect.c0 === 0 && rect.c1 === colCount - 1;
  // With a single column shown every cell spans its row: only a pick tells.
  return fullRows && (rowsPicked || (rowDelete.asks && colCount > 1)) ? 'rows' : 'cells';
}

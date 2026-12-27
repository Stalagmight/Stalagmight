import i18n from '../i18n';
import type { LineId, ShotId } from '../types/project';
import { getDeleteShotsDialog, type DialogRequest } from './contextMenuHelpers';
import type { IdentityLabels } from './stationIdentity';

/** The shots of one line among a table's selected rows, in any order. */
export interface SelectedShots {
  lineId: LineId;
  /** How many shots the line has. */
  total: number;
  shots: readonly { shotId: ShotId; shotIndex: number }[];
  /** Whether the shot at an index has locked geometry (part of an adjusted network). */
  isFrozen: (shotIndex: number) => boolean;
}

/** What deleting some selected rows is called, and the dialog that asks about
 *  it, or why they can't be deleted. */
export type RowsDelete = { label: string } & ({ request: DialogRequest } | { refusal: string });

/**
 * Why shots `start..=end` of a line of `total` can't be deleted: the backend
 * refuses one with locked geometry, in either way. A line goes with its
 * locked shots. For every way into the delete, before it opens a dialog.
 */
export function lockedShotsRefusal(
  { start, end, total }: { start: number; end: number; total: number },
  isFrozen: (shotIndex: number) => boolean,
): string | null {
  const count = end - start + 1;
  if (count === total) return null;
  for (let index = start; index <= end; index++) {
    if (isFrozen(index)) return i18n.t('deleteRows.locked', { count });
  }
  return null;
}

/**
 * What deleting the selected shots (at least one) of a line does, before
 * anything is opened: the tables' menu entry and Delete key both take it from
 * here. A range delete removes everything between its two ends, so shots with
 * others between them are refused rather than widened, and so is a locked
 * shot, which the backend would refuse; a line goes with its locked shots.
 */
export function shotRowsDelete(
  { lineId, total, shots, isFrozen }: SelectedShots,
  labels: Pick<IdentityLabels, 'shotAt' | 'lineName'>,
): RowsDelete {
  const ordered = [...shots].sort((a, b) => a.shotIndex - b.shotIndex);
  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const count = ordered.length;
  const request = getDeleteShotsDialog(lineId, first.shotId, last.shotId, count, total);
  if (count === total && count > 1) {
    return { label: i18n.t('deleteRows.line', { name: labels.lineName(lineId) }), request };
  }
  const label = count === 1
    ? i18n.t('deleteRows.shot', { name: labels.shotAt(lineId, first.shotIndex) })
    : i18n.t('deleteRows.shots', { count });
  if (last.shotIndex - first.shotIndex + 1 !== count) return { label, refusal: i18n.t('deleteRows.othersBetween') };
  const locked = lockedShotsRefusal({ start: first.shotIndex, end: last.shotIndex, total }, isFrozen);
  return locked === null ? { label, request } : { label, refusal: locked };
}

import type { LineId, ShotId } from '../types/project';

export type RangeDeleteCase = 'whole' | 'prefix' | 'suffix' | 'interior';

/**
 * Classify a contiguous shot-range deletion `[firstIdx..lastIdx]` within a
 * line of `total` shots. Mirrors the backend `RangeDeleteKind`:
 * - `whole`    - every shot selected → the line is removed
 * - `prefix`   - starts at shot 0, shots remain after
 * - `suffix`   - ends at the last shot, shots remain before
 * - `interior` - shots remain before AND after → split the line or close the gap
 */
export function rangeDeleteCase(firstIdx: number, lastIdx: number, total: number): RangeDeleteCase {
  const atStart = firstIdx === 0;
  const atEnd = lastIdx === total - 1;
  if (atStart && atEnd) return 'whole';
  if (atStart) return 'prefix';
  return atEnd ? 'suffix' : 'interior';
}

/** A dialog to open, with its data. */
export interface DialogRequest {
  dialog: string;
  data: Record<string, unknown>;
}

/**
 * The dialog that deletes `count` consecutive shots of a line of `total`, for
 * every way into a shot delete (the tables, the map menu, Shot details, the
 * Delete key), so they all ask the same question:
 * - every shot of the line -> the confirm that removes the line;
 * - otherwise Delete Shot(s), which works out from the shots' place in the
 *   line whether there is a choice to make.
 */
export function getDeleteShotsDialog(
  lineId: LineId,
  startShotId: ShotId,
  endShotId: ShotId,
  count: number,
  total: number,
): DialogRequest {
  if (count === total) {
    return total === 1
      ? { dialog: 'confirm-delete', data: { type: 'last-shot', lineId, shotId: startShotId } }
      : { dialog: 'confirm-delete', data: { type: 'line', lineId } };
  }
  return count === 1
    ? { dialog: 'delete-shot-choice', data: { lineId, shotId: startShotId } }
    : { dialog: 'bulk-delete', data: { lineId, startShotId, endShotId } };
}

/** {@link getDeleteShotsDialog} for one shot. */
export function getDeleteShotDialog(lineId: LineId, shotId: ShotId, total: number): DialogRequest {
  return getDeleteShotsDialog(lineId, shotId, shotId, 1, total);
}

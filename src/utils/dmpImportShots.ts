import type { DmpShot } from '../types/commands';
import type { EditableShot } from '../components/common/ShotTableEditor';
import type { Person } from '../types/ipc.generated';

/**
 * Configuration from Step 1 (DmpSelectionDialog).
 */
export interface DmpSelectionConfig {
  selectedIndices: Set<number>;
  defaultSurveyors?: Person[];
  defaultExplorers?: Person[];
  defaultDate: string | null;
}

const DEFAULT_EXCLUDED_DMP_SHOT_LENGTH = 1;

/**
 * DMP imports skip length-1 standard shots by default.
 *
 * This is also the MNemo station-numbering rule: only the shots that pass it
 * advance the station number (see `mnemoStationNumber`).
 */
export function isImportableDmpShot(shot: DmpShot): boolean {
  if (shot.shot_type !== 'Standard') {
    return false;
  }
  return Math.abs(shot.length - DEFAULT_EXCLUDED_DMP_SHOT_LENGTH) > 1e-9;
}

/**
 * The MNemo station number at the END of the importable shot at `index` (its
 * position among the shots `isImportableDmpShot` keeps). MNemo numbers a
 * line's start 0 and the end of its N-th shot N, so this is `index + 1`.
 * ASSUMED, not confirmed against a device: that only the shots the importer
 * keeps advance the device's counter. This is the one place the rule lives: if a
 * device turns out to count other shot kinds too (1 m shots, CsA/CsB), this and
 * the filter it is applied after are what change.
 */
export function mnemoStationNumber(index: number): number {
  return index + 1;
}

/**
 * Convert DMP shots to EditableShots.
 */
export function convertToEditableShots(shots: DmpShot[]): EditableShot[] {
  return shots
    .filter(isImportableDmpShot)
    .map((shot, index) => ({
      id: index,
      mnemoStation: mnemoStationNumber(index),
      azimuth_in: shot.heading_in,
      azimuth_out: shot.heading_out,
      length: shot.length,
      depth_in: shot.depth_in,
      depth_out: shot.depth_out,
      pitch_in: shot.pitch_in,
      pitch_out: shot.pitch_out,
      left: shot.left ?? null,
      right: shot.right ?? null,
      up: shot.up ?? null,
      down: shot.down ?? null,
      comment: shot.comment || null,
      kind: 'Normal' as const,
    }));
}

/**
 * What Delete does to a run of Data rows, decided once for the key and the
 * menu: the dialog to open, or why these rows can't be deleted.
 *
 * - Shot rows are deleted: one, or several next to each other on one line.
 *   The station rows between and around them are implied (which of them go is
 *   the dialog's to say), and so is their line's header.
 * - A line's header alone, or every shot of the line, deletes the line.
 * - A station is not deleted on its own: it goes with a shot next to it.
 */
import i18n from '../../../i18n';
import { shotRowsDelete, type RowsDelete } from '../../../utils/shotRowsDelete';
import type { DataModelCtx, DataRow, ShotRow } from '../types';
import { labelsOf } from './rowNames';

export function dataRowDelete(rows: readonly DataRow[], ctx: DataModelCtx): RowsDelete {
  const labels = labelsOf(ctx);
  const shots = rows.filter((r): r is ShotRow => r.kind === 'shot');
  const first = rows[0]!;
  const { lineId } = first;
  if (rows.some((r) => r.lineId !== lineId)) {
    const label = shots.length > 0 ? i18n.t('deleteRows.shots', { count: shots.length }) : i18n.t('deleteRows.rows');
    return { label, refusal: i18n.t('deleteRows.oneLine') };
  }
  if (shots.length > 0) {
    const total = ctx.data.lines[first.lineOrder]!.shotCount;
    const isFrozen = (index: number) => ctx.frozenShots.has(`${lineId}:${index}`);
    return shotRowsDelete({ lineId, total, shots, isFrozen }, labels);
  }
  if (rows.length === 1 && first.kind === 'line') {
    const label = i18n.t('deleteRows.line', { name: labels.lineName(lineId) });
    return { label, request: { dialog: 'confirm-delete', data: { type: 'line', lineId } } };
  }
  return { label: i18n.t('deleteRows.stations', { count: rows.length }), refusal: i18n.t('deleteRows.stationReason') };
}

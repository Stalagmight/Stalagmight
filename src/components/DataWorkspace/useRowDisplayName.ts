/**
 * A row's name from its key, for chrome that lives outside the workspace's
 * providers (the map pane header, the Back to Data chip): with its line, as it
 * is read away from the table (`Main Line / 5`, `Main Line: 4 → 5`). null for
 * a key that names nothing in the open project.
 */
import { useIdentityLabels } from '../../hooks/useIdentityLabels';
import { useProjectStore } from '../../store/projectStore';
import { findLineById } from '../../types/survey-index';
import type { IdentityLabels } from '../../utils/stationIdentity';
import { parseRowKey } from './model/rows';

export function rowDisplayName(labels: IdentityLabels, rowKey: string, hasLine: (lineId: number) => boolean): string | null {
  const row = parseRowKey(rowKey);
  if (!row || !hasLine(row.lineId)) return null;
  if (row.kind === 'line') return labels.lineName(row.lineId);
  if (row.kind === 'shot') return labels.shot(row.lineId, row.shotId, true);
  const ref = { line_id: row.lineId, station_index: row.stationIndex };
  return labels.stationId(ref) === null ? null : labels.station(ref, true);
}

export function useRowDisplayName(rowKey: string | null): string | null {
  const labels = useIdentityLabels();
  const lines = useProjectStore((s) => s.surveyData?.lines);
  return rowKey === null ? null : rowDisplayName(labels, rowKey, (id) => findLineById(lines, id) !== undefined);
}

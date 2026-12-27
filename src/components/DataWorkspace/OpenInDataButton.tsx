/**
 * "Open in Data" in the docked DataTable's sub-header: opens the Data
 * workspace filtered to the table's line (a removable filter chip there)
 * at the row selected in Survey - the selected shot or station, else the
 * line's first station.
 */
import { useTranslation } from 'react-i18next';
import { useUIStore } from '../../store/uiStore';
import { setSource } from '../../utils/telemetry';
import { ListIcon } from '../common/icons';
import { useDataWorkspaceStore } from './store';
import { linesOnly } from './model/lineScope';
import { shotRowKey, stationRowKey } from './model/rows';

/** The Data row key for Survey's current selection inside `lineId`. */
export function rowKeyForSurveySelection(lineId: number): string {
  const sel = useUIStore.getState().selection;
  if (sel?.type === 'shot' && sel.lineId === lineId && sel.shotId !== undefined) return shotRowKey(lineId, sel.shotId);
  if (sel?.type === 'station' && sel.stationRef?.line_id === lineId) return stationRowKey(lineId, sel.stationRef.station_index);
  return stationRowKey(lineId, 0);
}

export function openLineInData(lineId: number): void {
  const store = useDataWorkspaceStore.getState();
  store.setFilters({ scope: linesOnly([lineId]) });
  store.requestFocus({ rowKey: rowKeyForSurveySelection(lineId), align: 'center' });
  setSource('data-table');
  useUIStore.getState().setAppMode('data');
}

export function OpenInDataButton({ lineId }: { lineId: number | null }) {
  const { t } = useTranslation();
  if (lineId === null) return null;
  return (
    <button
      type="button"
      onClick={() => openLineInData(lineId)}
      className="text-text-secondary hover:text-text"
      title={t('dataWorkspace.openInData.title')}
      aria-label={t('dataWorkspace.openInData.label')}
      data-testid="data-table-open-in-data"
    >
      <ListIcon size={14} />
    </button>
  );
}

import { useDataWorkspaceStore } from '../DataWorkspace/store';
import { parseRowKey } from '../DataWorkspace/model/rows';
import { useUIStore } from '../../store/uiStore';
import type { LineId } from '../../types/project';

/** The row the Data table is on and the line it belongs to; nulls outside Data
 *  mode (the store remembers the row for the way back). */
export function useTableRow(): { rowKey: string | null; lineId: LineId | null } {
  const inData = useUIStore((s) => s.appMode === 'data');
  const activeRowKey = useDataWorkspaceStore((s) => s.activeRowKey);
  const rowKey = inData ? activeRowKey : null;
  return { rowKey, lineId: rowKey === null ? null : (parseRowKey(rowKey)?.lineId ?? null) };
}

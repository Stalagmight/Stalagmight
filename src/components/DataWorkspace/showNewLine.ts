/**
 * Shows the line New Line just created (#920), so nobody has to look for it.
 *
 * - In Data (back in it, when the line was placed on Survey's map): its
 *   station 0 is the active row, with the keyboard in the table; the selection
 *   brings its row up in the Sections dock; and the map frames it. Rows the
 *   filters would hide show anyway (`addedLineId`), with a chip that says why.
 * - In Survey, where the form put the line somewhere the user did not click:
 *   the line is selected and framed.
 */
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { LineId } from '../../types/project';
import { setSource } from '../../utils/telemetry';
import { stationRowKey } from './model/rows';
import { useDataWorkspaceStore } from './store';
import { PANE_OPEN_SETTLE_MS } from './useDataNavigation';

export function showNewLine(lineId: LineId, where: 'data' | 'survey'): void {
  // Undone, or the project closed, before we got here (a switch to another
  // project is `createNewLine`'s to notice).
  if (!useProjectStore.getState().project?.lines.some((l) => l.id === lineId)) return;
  const ui = useUIStore.getState();
  const wasInData = ui.appMode === 'data';
  if (where === 'data') {
    ui.setAppMode('data');
    // Before the selection: the row is already the active one then, so neither
    // follow (map -> row, row -> map) answers it with a pan of its own.
    useDataWorkspaceStore.getState().showAddedLine(lineId, stationRowKey(lineId, 0));
  }
  setSource(where === 'data' ? 'data-table' : 'dialog');
  ui.setSelection(
    where === 'data' ? { type: 'station', stationRef: { line_id: lineId, station_index: 0 } } : { type: 'line', lineId },
  );

  // A frame later: the closing dialog hands the keyboard back to the button
  // that opened it, which is not where the user goes on.
  if (where === 'data') {
    requestAnimationFrame(() => {
      if (useUIStore.getState().appMode !== 'data') return;
      useDataWorkspaceStore.getState().requestFocus({ rowKey: stationRowKey(lineId, 0), align: 'center', takeFocus: true });
    });
  }

  const frame = () => {
    const now = useUIStore.getState();
    // The user has moved on: the map is not this line's any more.
    const selected = now.selection?.stationRef?.line_id ?? now.selection?.lineId;
    if (now.appMode === where && selected === lineId) now.triggerZoomToLine(lineId);
  };
  // Coming back from Survey, the map is still shrinking into its pane.
  if (where === 'data' && !wasInData && useDataWorkspaceStore.getState().mapPaneOpen) setTimeout(frame, PANE_OPEN_SETTLE_MS);
  else frame();
}

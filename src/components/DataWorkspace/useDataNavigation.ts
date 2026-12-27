/**
 * Navigation out of (and back into) the Data workspace: "Show on map" (open
 * the map pane, select, centre), "Open in Survey" (switch mode, select, zoom,
 * leave a Back-to-Data chip), go-to-row (focus, revealing a filtered-out row),
 * and the two-way map follow: the active row selects + pans on the map pane,
 * and a selection made on the map focuses its row. No feedback loop: a
 * selection this workspace set itself is recognised and ignored.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { useUIStore, type Selection } from '../../store/uiStore';
import { setSource } from '../../utils/telemetry';
import { useDataWorkspaceStore } from './store';
import type { DataModel } from './DataModelContext';
import type { DataColumnKey, DataRow, DataView, StoredRow } from './types';
import { rowFullName } from './model/rowNames';
import { parseRowKey, lineRowKey, shotRowKey, stationRowKey, type ParsedRowKey } from './model/rows';
import { linesOnly } from './model/lineScope';

export interface DataNav {
  /** Focus a row; a row the filters hide is revealed (and marked) first. */
  goToRow: (rowKey: string, colKey?: DataColumnKey) => void;
  showOnMap: (row: DataRow) => void;
  openInSurvey: (row: DataRow) => void;
  copyRowNames: (rows: readonly StoredRow[]) => void;
  filterToLine: (lineId: number) => void;
  /** Highlight the rows linked to the hovered station (null clears). */
  setHoveredPartners: (keys: readonly string[] | null) => void;
}

export const DataNavContext = createContext<DataNav | null>(null);
export function useDataNav(): DataNav | null {
  return useContext(DataNavContext);
}

/** The app selection a row (or a parsed row key) stands for. */
export function selectionForRow(row: DataRow | ParsedRowKey): Selection {
  if (row.kind === 'station') {
    return { type: 'station', stationRef: { line_id: row.lineId, station_index: row.stationIndex } };
  }
  if (row.kind === 'shot') return { type: 'shot', lineId: row.lineId, shotId: row.shotId };
  return { type: 'line', lineId: row.lineId };
}

/**
 * The row an app selection points at (null for none / multi). A line maps
 * to its header when the view shows it, else to the line's first displayed
 * row (sorted, or the header dropped), else to its station 0 - an entity row,
 * which a focus request can reveal; a header never is, so returning one that
 * is not on screen would leave the request pending. Without a view, the header
 * counts as shown when the model has one.
 */
export function rowKeyForSelection(sel: Selection | null, model: DataModel | null, view?: DataView | null): string | null {
  if (!sel) return null;
  if (sel.type === 'station' && sel.stationRef) return stationRowKey(sel.stationRef.line_id, sel.stationRef.station_index);
  if (sel.type === 'shot' && sel.lineId !== undefined && sel.shotId !== undefined) return shotRowKey(sel.lineId, sel.shotId);
  if (sel.type === 'line' && sel.lineId !== undefined) {
    const lineId = sel.lineId;
    const header = lineRowKey(lineId);
    if (view) {
      const first = view.rows.find((r) => r.lineId === lineId && r.kind !== 'draft');
      if (first) return first.key;
    } else if (model?.rowByKey.has(header)) {
      return header;
    }
    return stationRowKey(lineId, 0);
  }
  return null;
}

/** Centre (and zoom) the map on a row: a station at point zoom, a shot on its
 *  midpoint, a line fitted whole. */
function centerOn(row: DataRow | ParsedRowKey): void {
  const ui = useUIStore.getState();
  if (row.kind === 'station') ui.triggerCenterOnStation({ line_id: row.lineId, station_index: row.stationIndex });
  else if (row.kind === 'shot') ui.triggerCenterOnShot(row.lineId, row.shotId);
  else ui.triggerZoomToLine(row.lineId);
}

/**
 * "Open in Survey": remember the row for the Back-to-Data chip, switch to
 * Survey, select the row there and zoom the map to it. Store-only, so the map
 * pane header (outside the workspace's providers) can call it too. Returns the
 * selection it set (null for a key that names nothing). `beforeSelect` sees
 * that selection BEFORE it is set: the selection subscribers run
 * synchronously inside `setSelection`, so a caller that must recognise its own
 * selection has to know it by then.
 */
export function openRowInSurvey(rowKey: string, beforeSelect?: (sel: Selection) => void): Selection | null {
  const parsed = parseRowKey(rowKey);
  if (!parsed) return null;
  const store = useDataWorkspaceStore.getState();
  // The row is what the table is on from here, whichever way Data is entered again.
  store.setActiveRowKey(rowKey);
  store.setReturnToData({ rowKey });
  const ui = useUIStore.getState();
  ui.setAppMode('survey');
  const sel = selectionForRow(parsed);
  beforeSelect?.(sel);
  setSource('data-table');
  ui.setSelection(sel);
  centerOn(parsed);
  return sel;
}

const FOLLOW_THROTTLE_MS = 160;

/**
 * What Data was left with. A selection or a focus request that differs on the
 * way back in was made outside. Module-level, like the state it describes: the
 * workspace unmounts whenever another mode is shown.
 */
let leftWith: { selection: Selection | null; focusNonce: number | undefined } = { selection: null, focusNonce: undefined };

export function useDataNavigation(
  model: DataModel | null,
  view: DataView | null,
  setPartners: (keys: readonly string[] | null) => void,
): DataNav {
  const viewRef = useRef(view);
  viewRef.current = view;
  const modelRef = useRef(model);
  modelRef.current = model;
  /** The last selection this workspace pushed to the app: map-side changes
   *  that are just that echo are ignored. */
  const ownSelection = useRef<Selection | null>(null);

  const select = useCallback((row: DataRow) => {
    const sel = selectionForRow(row);
    ownSelection.current = sel;
    setSource('data-table');
    useUIStore.getState().setSelection(sel);
  }, []);

  const goToRow = useCallback((rowKey: string, colKey?: DataColumnKey) => {
    const store = useDataWorkspaceStore.getState();
    const shown = viewRef.current?.rows.some((r) => r.key === rowKey) ?? false;
    const req = { rowKey, align: 'center' as const, ...(colKey ? { colKey } : {}) };
    if (shown) store.requestFocus(req);
    else store.revealAndFocus(req);
  }, []);

  // ── Map follow: active row -> map selection + pan (throttled) ───────────
  const followTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** `reveal`: the pane just opened or Follow was just switched on, so the row
   *  is brought onto the map even when it is selected already. */
  const pendingFollow = useRef<{ key: string; reveal: boolean } | null>(null);
  const lastFollowAt = useRef(0);
  /** A selection made outside the table and the row focused for it. While the
   *  table stays on that row, following it must not select it: that would
   *  collapse a multi-selection, or turn a line into its station 0. */
  const standIn = useRef<{ key: string; selection: Selection } | null>(null);
  const cancelFollow = useCallback(() => {
    if (followTimer.current) clearTimeout(followTimer.current);
    followTimer.current = null;
    pendingFollow.current = null;
  }, []);

  const showOnMap = useCallback(
    (row: DataRow) => {
      const st = useDataWorkspaceStore.getState();
      // A line's header too: whatever is on the map is the row the table is on,
      // so the pane, opened again, comes back to it.
      st.setActiveRowKey(row.key);
      st.requestFocus({ rowKey: row.key });
      st.setMapPaneOpen(true);
      select(row);
      centerOn(row);
      // The writes above queued a follow, which pans at the current zoom and
      // would take over from the move just asked for.
      cancelFollow();
    },
    [select, cancelFollow],
  );

  const openInSurvey = useCallback((row: DataRow) => {
    // The guard must be set before the selection fires the subscription below,
    // or it leaves a focus request that jumps the grid on the next entry.
    openRowInSurvey(row.key, (sel) => {
      ownSelection.current = sel;
    });
  }, []);

  const copyRowNames = useCallback((rows: readonly StoredRow[]) => {
    const m = modelRef.current;
    if (!m || rows.length === 0) return;
    const text = rows.map((r) => rowFullName(m.ctx, r)).join('\n');
    void navigator.clipboard?.writeText(text).catch(() => undefined);
  }, []);

  const filterToLine = useCallback((lineId: number) => {
    useDataWorkspaceStore.getState().setFilters({ scope: linesOnly([lineId]) });
  }, []);

  const runFollow = useCallback(() => {
    followTimer.current = null;
    const pending = pendingFollow.current;
    pendingFollow.current = null;
    // Data was left inside the throttle window: the map now belongs to another
    // mode, and selecting or panning it would act there.
    if (!pending || useUIStore.getState().appMode !== 'data') return;
    const { key, reveal } = pending;
    const m = modelRef.current;
    const row = m?.rowByKey.get(key);
    if (!row || !m) return;
    const ui = useUIStore.getState();
    // The row is where the selection already is.
    const same =
      ui.selection !== null &&
      ((standIn.current?.key === key && standIn.current.selection === ui.selection) ||
        rowKeyForSelection(ui.selection, m, viewRef.current) === key);
    const keepSelection = same || ui.multiSelection.length > 1;
    if (keepSelection && !reveal) return;
    lastFollowAt.current = Date.now();
    if (!keepSelection) select(row);
    ui.triggerReveal(same && ui.selection ? ui.selection : selectionForRow(row));
  }, [select]);
  const queueFollow = useCallback(
    (key: string, reveal: boolean) => {
      pendingFollow.current = { key, reveal: reveal || (pendingFollow.current?.reveal ?? false) };
      if (followTimer.current) return;
      const wait = Math.max(0, FOLLOW_THROTTLE_MS - (Date.now() - lastFollowAt.current));
      followTimer.current = setTimeout(runFollow, wait);
    },
    [runFollow],
  );

  useEffect(() => {
    let prevKey = useDataWorkspaceStore.getState().activeRowKey;
    let prevOpen = useDataWorkspaceStore.getState().mapPaneOpen;
    let prevFollow = useDataWorkspaceStore.getState().mapFollow;
    const unsub = useDataWorkspaceStore.subscribe((s) => {
      // Follow fires when the active row changes, and also when the map pane
      // opens or Follow is switched on: the map then shows the row the user is
      // on instead of wherever it was last left.
      const opened = s.mapPaneOpen && !prevOpen;
      const followOn = s.mapFollow && !prevFollow;
      prevOpen = s.mapPaneOpen;
      prevFollow = s.mapFollow;
      if (s.activeRowKey !== standIn.current?.key && s.activeRowKey !== prevKey) standIn.current = null;
      // Nothing left to follow - the pane closed, Follow went off, or the
      // active row was cleared (a project reset does that, see projectReset):
      // a follow still waiting would pan to a row that is no longer the user's,
      // possibly one with the same key in the NEXT project.
      if (!s.mapPaneOpen || !s.mapFollow || !s.activeRowKey) {
        prevKey = s.activeRowKey;
        cancelFollow();
        return;
      }
      const reveal = opened || followOn;
      if (s.activeRowKey === prevKey && !reveal) return;
      prevKey = s.activeRowKey;
      queueFollow(s.activeRowKey, reveal);
    });
    return () => {
      unsub();
      cancelFollow();
    };
  }, [queueFollow, cancelFollow]);

  // ── Map selection -> focus its row ──────────────────────────────────────
  const focusSelected = useCallback(
    (selection: Selection) => {
      const m = modelRef.current;
      const key = rowKeyForSelection(selection, m, viewRef.current);
      if (!key || !m?.rowByKey.has(key) || useDataWorkspaceStore.getState().activeRowKey === key) return;
      standIn.current = { key, selection };
      goToRow(key);
    },
    [goToRow],
  );
  useEffect(() => {
    return useUIStore.subscribe((s, prev) => {
      if (s.selection === prev.selection || !s.selection) return;
      if (s.selection === ownSelection.current) return;
      // Data is being left (Open in Survey from the map pane header, or any
      // switch that selects on its way out): a request now would sit in the
      // store and jump the grid when Data is entered again.
      if (s.appMode !== 'data') return;
      focusSelected(s.selection);
    });
  }, [focusSelected]);

  // ── Entering Data ───────────────────────────────────────────────────────
  // Start on what was selected outside it. Otherwise the table would sit on the
  // row it was left on, and the map pane would take the map, and the selection,
  // back there. The grid's own mount effect has run by now, so a focus request
  // made on the way in (Open in Data, Back to Data) is in the store and wins.
  const entered = useRef(false);
  useEffect(() => {
    if (entered.current || !model) return;
    entered.current = true;
    const { selection } = useUIStore.getState();
    const { focusRequest } = useDataWorkspaceStore.getState();
    const asked = focusRequest !== null && focusRequest.nonce !== leftWith.focusNonce;
    if (selection && selection !== leftWith.selection && !asked) focusSelected(selection);
    // A pane left open opens with Data.
    const { activeRowKey, mapPaneOpen, mapFollow } = useDataWorkspaceStore.getState();
    if (mapPaneOpen && mapFollow && activeRowKey) queueFollow(activeRowKey, true);
  }, [model, focusSelected, queueFollow]);
  useEffect(
    () => () => {
      leftWith = {
        selection: useUIStore.getState().selection,
        focusNonce: useDataWorkspaceStore.getState().focusRequest?.nonce,
      };
    },
    [],
  );

  return useMemo(
    () => ({ goToRow, showOnMap, openInSurvey, copyRowNames, filterToLine, setHoveredPartners: setPartners }),
    [goToRow, showOnMap, openInSurvey, copyRowNames, filterToLine, setPartners],
  );
}
/** A pane that just opened is still being laid out and MapLibre resizes its
 *  canvas on the next observer tick; panning before that centres the row on
 *  the OLD (full-width) viewport, i.e. at the pane's right edge. Same settle
 *  idea as LINE_FOCUS_REFIT_DELAY_MS in SingleSystemView. */
export const PANE_OPEN_SETTLE_MS = 320;

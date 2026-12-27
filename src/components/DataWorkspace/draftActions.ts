/**
 * The life of a new shot typed into the Data grid: opened at a place in its
 * line, edited, saved or given up. The one writer of `drafts` in the store.
 *
 * Saving is optimistic about the keyboard, not about the data: the row locks and
 * the next one opens at once, so a typist never waits, while the shots go to the
 * backend one after the other (each may be placed after the one before it). A
 * refused shot becomes an open row again with everything typed in it, and so do
 * the ones waiting behind it.
 */
import i18n from '../../i18n';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { ShotData } from '../../types/project';
import { notifyIfEditingBlocked } from '../../hooks/useEditingBlocked';
import { getErrorMessage } from '../../utils/ipc';
import { setSource } from '../../utils/telemetry';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { registerWorkspaceDraft } from '../../utils/workspaceDrafts';
import { DATA_COLUMNS } from './columnsMeta';
import {
  draftRowOf, draftShotData, editDraft, isBlank, lineShotsOf, missingColumns, openRowBefore, requiredColumns, resolvePlace,
} from './model/drafts';
import { parseRowKey, shotRowKey, stationRowKey } from './model/rows';
import { orderColumns } from './model/search';
import { useDataWorkspaceStore } from './store';
import type { DataColumnKey, DataModelCtx, DraftPlace, DraftRow, ShotDraft } from './types';

const store = useDataWorkspaceStore;
const surveyData = () => useProjectStore.getState().surveyData;

let lastKey = 0;

function setDrafts(update: (drafts: ShotDraft[]) => ShotDraft[]): void {
  store.setState((s) => {
    const drafts = update(s.drafts);
    return drafts === s.drafts ? {} : { drafts };
  });
}

/** The required columns in the order they are shown, a hidden one included (it
 *  is shown while a draft is open). */
export function entryColumns(): DataColumnKey[] {
  const { columnOrder, hiddenColumns } = store.getState();
  const hidden = new Set(hiddenColumns);
  const required = new Set(requiredColumns((key) => !hidden.has(key)));
  return orderColumns(DATA_COLUMNS, columnOrder).map((c) => c.key).filter((key) => required.has(key));
}

const samePlace = (a: DraftPlace, b: DraftPlace): boolean => {
  if (a.kind === 'between' && b.kind === 'between') return a.after === b.after && a.before === b.before;
  if (a.kind === 'behind' && b.kind === 'behind') return a.draft === b.draft;
  return a.kind === b.kind;
};

/** Give the keyboard to a draft: its first entry column, or `colKey`. */
export function focusDraft(key: string, colKey: DataColumnKey | undefined = entryColumns()[0]): void {
  store.getState().requestFocus({ rowKey: key, takeFocus: true, ...(colKey ? { colKey } : {}) });
}

/** Drop the open rows nothing was typed in, except `keep`. */
export function closeBlankDrafts(keep: string | null): void {
  setDrafts((drafts) => {
    const gone = drafts.filter((d) => d.key !== keep && !d.saving && isBlank(d));
    return gone.length === 0 ? drafts : gone.reduce(without, drafts);
  });
}

/** `drafts` less one; a row that waited behind it takes over its place. */
function without(drafts: ShotDraft[], gone: ShotDraft): ShotDraft[] {
  return drafts.flatMap((d) => {
    if (d.key === gone.key) return [];
    return d.place.kind === 'behind' && d.place.draft === gone.key ? [{ ...d, place: gone.place }] : [d];
  });
}

/**
 * Open a new shot on `lineId`. A row already open at that place is used again.
 * A sorted table has no place between two shots, so it goes back to survey order
 * first and says so; a collapsed line opens.
 */
export function openDraft(lineId: number, place: DraftPlace, origin: ShotDraft['origin']): void {
  const s = store.getState();
  if (s.sort) {
    s.setSort(null);
    useUIStore.getState().showToast(i18n.t('dataWorkspace.draft.surveyOrder'), TOAST_KEYS.DATA_DRAFT, 'info');
  }
  if (s.collapsedLines.includes(lineId)) s.toggleLineCollapsed(lineId);
  const open = s.drafts.find((d) => d.lineId === lineId && !d.saving && samePlace(d.place, place));
  const key = open?.key ?? `new:${++lastKey}`;
  closeBlankDrafts(key);
  if (!open) {
    setDrafts((drafts) => [...drafts, { key, lineId, place, data: {}, carry: 'offered', saving: false, origin }]);
  }
  focusDraft(key);
}

/** A new shot at the end of a line. */
export function addShotsAtEnd(lineId: number, origin: ShotDraft['origin']): void {
  openDraft(lineId, { kind: 'end' }, origin);
}

export function editDraftCells(key: string, cells: readonly { colKey: DataColumnKey; value: unknown }[]): void {
  setDrafts((drafts) => drafts.map((d) => (d.key === key && !d.saving ? editDraft(d, cells) : d)));
}

/** The user went past the carried Depth In: it is theirs now. */
export function acceptCarriedDepth(key: string): void {
  setDrafts((drafts) =>
    drafts.some((d) => d.key === key && d.carry === 'offered')
      ? drafts.map((d) => (d.key === key ? { ...d, carry: 'accepted' as const } : d))
      : drafts,
  );
}

/** The stored row the cursor returns to when a draft goes: where it came from, or
 *  the shot beside its place. */
function rowBeside(draft: ShotDraft): { rowKey: string; colKey?: DataColumnKey } | null {
  const data = surveyData();
  const line = data && lineShotsOf(data, draft.lineId);
  if (!line) return null;
  const { origin } = draft;
  if (origin) {
    const from = parseRowKey(origin.rowKey);
    if (from?.kind === 'shot' ? line.ids.includes(from.shotId) : from !== null) return origin;
  }
  const at = resolvePlace(draft.place, line, store.getState().drafts);
  const index = Math.min(Math.max((at?.index ?? line.count) - 1, 0), line.count - 1);
  return index < 0
    ? { rowKey: stationRowKey(draft.lineId, 0) }
    : { rowKey: shotRowKey(draft.lineId, line.ids[index]!), colKey: 'length' };
}

/** Give a draft up. The cursor goes back to the row it was opened from, or stays
 *  where it is when it had left the draft. */
export function discardDraft(key: string): void {
  const { drafts, activeRowKey, requestFocus } = store.getState();
  const draft = drafts.find((d) => d.key === key);
  if (!draft || draft.saving) return;
  const back = activeRowKey && activeRowKey !== key ? { rowKey: activeRowKey } : rowBeside(draft);
  setDrafts((all) => without(all, draft));
  if (back) requestFocus({ ...back, takeFocus: true });
}

/** The rows of `drafts` around one that was just stored as `shotId`. */
function afterSave(drafts: ShotDraft[], key: string, shotId: number): ShotDraft[] {
  const at = drafts.findIndex((d) => d.key === key);
  const saved = drafts[at];
  if (!saved) return drafts;
  const { place } = saved;
  const next = place.kind === 'between' ? place.before : null;
  const rowKey = shotRowKey(saved.lineId, shotId);
  return drafts.flatMap((d, i) => {
    if (i === at) return [];
    const origin = d.origin?.rowKey === key ? { ...d.origin, rowKey } : d.origin;
    const behind = d.place.kind === 'behind' && d.place.draft === key;
    if (behind) return [{ ...d, origin, place: { kind: 'between' as const, after: shotId, before: next } }];
    if (d.lineId !== saved.lineId || !samePlace(d.place, place)) return [{ ...d, origin }];
    // Same place: the rows above it stay above the stored shot, the rest below.
    if (i > at) return [{ ...d, origin, place: place.kind === 'end' ? place : { kind: 'between' as const, after: shotId, before: next } }];
    return [{ ...d, origin, place: place.kind === 'start' ? place : { kind: 'between' as const, after: place.kind === 'between' ? place.after : null, before: shotId } }];
  });
}

function reopened({ shotsWhenSent: _sent, ...draft }: ShotDraft): ShotDraft {
  return { ...draft, saving: false };
}

async function send(key: string): Promise<void> {
  const draft = store.getState().drafts.find((d) => d.key === key);
  if (!draft?.saving) return;
  const data = surveyData();
  const line = data && lineShotsOf(data, draft.lineId);
  const at = line && resolvePlace(draft.place, line, store.getState().drafts);
  const reopen = () => {
    setDrafts((drafts) => drafts.map((d) => (d.lineId === draft.lineId && d.saving ? reopened(d) : d)));
    dropLostDrafts();
  };
  if (!line || !at) {
    reopen();
    return;
  }
  setDrafts((drafts) => drafts.map((d) => (d.key === key ? { ...d, shotsWhenSent: line.count } : d)));
  const before = at.index < line.count ? line.ids[at.index] : undefined;
  setSource('data-table');
  try {
    const result = await useProjectStore.getState().createShot(draft.lineId, draft.data as ShotData, undefined, before);
    // A refusal has said why already.
    if (!result.success) return reopen();
    // Stored, whatever else: it must not come back as an open row.
    if (result.shot_id === undefined) return setDrafts((drafts) => without(drafts, draft));
    const rowKey = shotRowKey(draft.lineId, result.shot_id);
    const s = store.getState();
    if (!s.drafts.some((d) => d.key === key)) return;
    store.setState({ drafts: afterSave(s.drafts, key, result.shot_id), savedRowKeys: [...s.savedRowKeys, rowKey] });
    // The cursor was left on the row: it is on the stored shot now.
    if (s.activeRowKey === key) s.requestFocus({ rowKey });
  } catch (e) {
    reopen();
    useUIStore.getState().showToast(getErrorMessage(e, i18n.t('dataWorkspace.draft.failed')), TOAST_KEYS.DATA_DRAFT, 'error');
  }
}

let sending: Promise<void> = Promise.resolve();

/**
 * Enter in a draft, or Insert (`insertNext`): save it when it is complete, else
 * go to the first field it still needs, or to the open row it follows on from.
 * The next new shot opens right after it at the end of a line, and anywhere for
 * Insert. A row nothing was typed in ends the entry.
 */
export function finishDraft(ctx: DataModelCtx, key: string, insertNext = false): void {
  // From the store: the edit Enter has just committed is there, not yet in the
  // rendered rows.
  const row = draftRowOf(ctx, store.getState().drafts, key);
  if (!row) return;
  if (row.draft.saving) {
    if (insertNext) nextDraft(row);
    return;
  }
  if (isBlank(row.draft)) {
    if (!insertNext) discardDraft(key);
    return;
  }
  if (notifyIfEditingBlocked()) return;
  const data = draftShotData(row);
  if (!data) return focusDraft(key, missingColumns(row, entryColumns())[0]);
  const above = openRowBefore(ctx, store.getState().drafts, row);
  if (above) {
    useUIStore.getState().showToast(i18n.t('dataWorkspace.draft.aboveFirst'), TOAST_KEYS.DATA_DRAFT, 'info');
    return focusDraft(above.key, missingColumns(above, entryColumns())[0]);
  }
  saveDraft(row, data, insertNext || row.draft.place.kind === 'end');
}

/**
 * Save a complete draft: `data` is what its row shows. `andNext` opens the next
 * new shot right after it and puts the keyboard there.
 */
function saveDraft(row: DraftRow, data: ShotData, andNext: boolean): void {
  const { key } = row.draft;
  setDrafts((drafts) => drafts.map((d) => (d.key === key ? { ...d, data, saving: true } : d)));
  sending = sending.then(() => send(key));
  if (andNext) nextDraft(row);
  else focusDraft(key);
}

/** The new shot that follows one being saved. */
function nextDraft(row: DraftRow): void {
  const { key, lineId, place } = row.draft;
  openDraft(lineId, place.kind === 'end' ? place : { kind: 'behind', draft: key }, { rowKey: key, colKey: 'length' });
}

/** Tell the user a draft went with the line, or the shots, it belonged to. */
export function dropLostDrafts(): void {
  const data = surveyData();
  const { drafts } = store.getState();
  if (!data || drafts.length === 0) return;
  const lost = drafts.filter((d) => {
    if (d.saving) return false;
    const line = lineShotsOf(data, d.lineId);
    return !line || resolvePlace(d.place, line, drafts) === null;
  });
  if (lost.length === 0) return;
  setDrafts((all) => lost.reduce(without, all));
  if (lost.some((d) => !isBlank(d))) {
    useUIStore.getState().showToast(i18n.t('dataWorkspace.draft.lost'), TOAST_KEYS.DATA_DRAFT, 'warning');
  }
}

const isUnsaved = (d: ShotDraft): boolean => !d.saving && !isBlank(d);

// It outlives a switch to another view, so whoever closes the project may not see
// it. A change of account (`account`) leaves the project, and it, alone.
registerWorkspaceDraft({
  label: () => i18n.t('dataWorkspace.draft.exitLabel', { count: store.getState().drafts.filter(isUnsaved).length }),
  dirty: (account) => account === undefined && store.getState().drafts.some(isUnsaved),
  discard: () => setDrafts(() => []),
});

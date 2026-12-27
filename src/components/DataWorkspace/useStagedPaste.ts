/**
 * A paste that runs past its line, from the moment the grid hands it over until
 * it is written or dropped (`model/stagedPaste.ts` has the rules).
 *
 * Nothing reaches the project before Apply, which is ONE `executeBatch`: the
 * edits, the new shots, the names and comments of the stations they make and
 * the cells a cut leaves empty are one undo step. A write the backend refuses
 * leaves the stage as it was. The stage lives in the workspace store, so a look
 * at Survey does not lose readings already typed; it is dropped when the table
 * shows other rows than it was placed on, or can no longer be edited.
 */
import { useCallback, useEffect, useMemo, useRef, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { setSource } from '../../utils/telemetry';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { currentProse } from '../../hooks/useProse';
import type { CommandResult } from '../../types/commands';
import type { PasteOverflow } from '../common/SpreadsheetGrid/gridPasteOverflow';
import type { DataModel } from './DataModelContext';
import type { DataCellEdit, DataColumnKey, DataGridRow, DataView } from './types';
import { useDataWorkspaceStore } from './store';
import { DATA_COLUMN_BY_KEY } from './columnsMeta';
import { confirmSharedEdits } from './confirmSharedEdits';
import { valueText } from './model/columns';
import { buildEditCommands } from './model/edits';
import { orderColumns } from './model/search';
import { isEntityRow, placedRowsVersion, rowsVersionOf, shotRowKey } from './model/rows';
import {
  buildStage,
  columnsToReveal,
  holdPaste,
  nextProblem,
  stageKey,
  withTyped,
  type PasteMode,
  type Stage,
  type StageCell,
  type StagedPaste,
} from './model/stagedPaste';

export interface StagedPasteControl {
  /** null when nothing is staged on the rows now shown. */
  paste: StagedPaste | null;
  stage: Stage | null;
  /** Hidden columns shown while a paste into them, or a new shot that needs
   *  them, is staged. */
  revealed: readonly DataColumnKey[];
  /** Changes with the rows the table shows. */
  viewVersion: string;
  commitEditor: MutableRefObject<(() => boolean) | null>;
  /** The grid's active cell. */
  active: MutableRefObject<{ rowKey: string; colKey: string } | null>;
  hold: (overflow: PasteOverflow) => void;
  choose: (mode: PasteMode) => void;
  /** Write it, or name the cell to go to that keeps it from being written. */
  proceed: () => StageCell | null;
  /** The next such cell after a corrected one that can be corrected too. */
  advance: (after: { rowKey: string; colKey: string }) => StageCell | null;
  cancel: () => void;
  canType: (row: DataGridRow, colKey: DataColumnKey) => boolean;
  /** `undefined` empties a cell. */
  type: (cells: readonly { rowKey: string; colKey: DataColumnKey; value: unknown }[]) => void;
}

let nonce = 0;
const current = () => useDataWorkspaceStore.getState().stagedPaste;
const put = (paste: StagedPaste | null) => useDataWorkspaceStore.getState().setStagedPaste(paste);

export function useStagedPaste(
  model: DataModel | null,
  view: DataView | null,
  reportSkipped: (plan: ReturnType<typeof buildEditCommands>) => void,
): StagedPasteControl {
  const { t } = useTranslation();
  const held = useDataWorkspaceStore((s) => s.stagedPaste);
  const hiddenColumns = useDataWorkspaceStore((s) => s.hiddenColumns);
  const columnOrder = useDataWorkspaceStore((s) => s.columnOrder);
  const commitEditor = useRef<(() => boolean) | null>(null);
  const active = useRef<{ rowKey: string; colKey: string } | null>(null);

  const rows = view?.rows;
  const viewVersion = useMemo(() => (rows ? rowsVersionOf(rows) : ''), [rows]);
  const blocked = model?.ctx.editingBlocked ?? true;
  // A stage placed on other rows is not drawn, not even for the frame before it
  // is dropped below.
  const waiting = held !== null;
  const data = model?.ctx.data;
  const placedOn = useMemo(() => (waiting && rows && data ? placedRowsVersion(rows, data) : ''), [waiting, rows, data]);
  const paste = held && !blocked && held.viewVersion === placedOn ? held : null;

  const appending = paste?.mode === 'append';
  const colKeys = paste?.colKeys;
  const hidden = useMemo(() => hiddenColumns.filter((k) => !view?.revealedColumns.has(k)), [hiddenColumns, view?.revealedColumns]);
  const revealed = useMemo(() => {
    const needed = appending ? columnsToReveal(hidden) : [];
    return hidden.filter((k) => needed.includes(k) || colKeys?.includes(k));
  }, [appending, hidden, colKeys]);
  const shown = useMemo(() => {
    const off = new Set(hidden.filter((k) => !revealed.includes(k)));
    return orderColumns(model?.columns ?? [], columnOrder).flatMap((c) => (off.has(c.key) ? [] : [c.key]));
  }, [model?.columns, columnOrder, hidden, revealed]);

  const compute = useCallback(
    (p: StagedPaste): Stage | null =>
      model && view
        ? buildStage({ paste: p, ctx: model.ctx, view, rowByKey: model.rowByKey, columnByKey: model.columnByKey, shown })
        : null,
    [model, view, shown],
  );
  const stage = useMemo(() => (paste ? compute(paste) : null), [paste, compute]);

  const warn = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      useUIStore.getState().showToast(t(`dataWorkspace.staged.${key}`, opts ?? {}), TOAST_KEYS.DATA_STAGED_PASTE, 'warning'),
    [t],
  );

  // The paste answers for the rows it was placed on, and only while they can
  // be edited. Its own write also changes the rows; that one ends in `apply`.
  useEffect(() => {
    if (!held || held.applying || !model || !view) return;
    if (!blocked && held.viewVersion === placedOn) return;
    put(null);
    warn(blocked ? 'dropped.readOnly' : 'dropped.changed');
  }, [held, model, view, blocked, placedOn, warn]);

  // Leaving Data with it open: it waits, and the user hears that it does.
  const warnRef = useRef(warn);
  warnRef.current = warn;
  useEffect(() => () => {
    if (current()?.applying === false && useProjectStore.getState().project) warnRef.current('waiting');
  }, []);

  const hold = useCallback(
    (overflow: PasteOverflow) => {
      if (!model || !view) return;
      if (model.ctx.editingBlocked) return warn('readOnly');
      const { filters } = useDataWorkspaceStore.getState();
      const next = holdPaste(overflow, view, model.ctx, filters.rowTypes, placedRowsVersion(view.rows, model.ctx.data));
      if (!next) return warn('nothingToTake');
      put({ ...next, nonce: ++nonce });
    },
    [model, view, warn],
  );

  const choose = useCallback(
    (mode: PasteMode) => {
      const p = current();
      if (!p || p.applying) return;
      const block = p.blocked[mode];
      if (block) return warn(`blocked.${block}`, { line: currentProse().line(p.lineId) });
      put({ ...p, mode, nonce: ++nonce });
    },
    [warn],
  );

  const cancel = useCallback(() => {
    if (!current()?.applying) put(null);
  }, []);

  const apply = useCallback(
    async (p: StagedPaste, s: Stage) => {
      if (!model) return;
      const { ctx } = model;
      // Emptied in the same step; a reading that must have a value stays.
      let kept = 0;
      const emptied = s.cutSources.flatMap(({ rowKey, colKey }): DataCellEdit[] => {
        const row = model.rowByKey.get(rowKey);
        const def = model.columnByKey.get(colKey);
        if (!isEntityRow(row) || !def || def.lockReason(row, ctx)) return [];
        const value = def.parse?.('', row, ctx);
        // A name cannot be emptied either (`setStationName`).
        if (value !== undefined && colKey !== 'name') return [{ row, colKey, value }];
        kept++;
        return [];
      });
      const plan = buildEditCommands([...s.edits, ...emptied], ctx);
      const commands = [...plan.commands, ...s.creates];
      const confirmation = confirmSharedEdits({ commands, skipped: [] }, ctx);
      // Behind the question the stage stays, and a No comes back to it.
      if (confirmation && !(await confirmation)) return;
      if (isEditingBlockedNow() || current() !== p) return;
      reportSkipped(plan);
      const busy = { ...p, applying: true };
      put(busy);
      setSource('data-table');
      let result: CommandResult | null = null;
      try {
        result = commands.length > 0 ? await useProjectStore.getState().executeBatch(commands) : null;
      } catch (e) {
        console.error('Applying a staged paste failed:', e);
        useUIStore.getState().showToast(t('editGate.commandFailed'), TOAST_KEYS.DATA_STAGED_PASTE, 'error');
      }
      // Another project, or a reset: its stage is not this one's to end.
      if (current() !== busy) return;
      if (commands.length > 0 && !result?.success) return put(p);
      put(null);
      p.settle();
      if (kept > 0) warn('cutKept', { count: kept });
      const { shot_id } = result ?? {};
      if (s.created > 0 && shot_id != null) {
        useDataWorkspaceStore.getState().requestFocus({ rowKey: shotRowKey(p.lineId, shot_id), colKey: p.start.colKey, takeFocus: true });
      }
    },
    [model, reportSkipped, t, warn],
  );

  const proceed = useCallback((): StageCell | null => {
    const p = current();
    const s = p && !p.applying ? compute(p) : null;
    if (!p || !s) return null;
    if (s.problems.length > 0) {
      const here = s.problems.find((c) => c.rowKey === active.current?.rowKey && c.colKey === active.current.colKey);
      return here && here.state !== 'locked' ? here : nextProblem(s, shown, active.current ?? undefined);
    }
    if (s.mode === null) warn('chooseFirst');
    else void apply(p, s);
    return null;
  }, [compute, shown, apply, warn]);

  const advance = useCallback(
    (after: { rowKey: string; colKey: string }) => {
      const p = current();
      const s = p && compute(p);
      const next = s ? nextProblem(s, shown, after) : null;
      return next && next.state !== 'locked' ? next : null;
    },
    [compute, shown],
  );

  const canType = useCallback(
    (row: DataGridRow, colKey: DataColumnKey): boolean => {
      if (!stage || paste?.applying) return false;
      const meta = DATA_COLUMN_BY_KEY.get(colKey);
      if (row.kind === 'append') return !!meta?.editable && (meta.appliesTo === 'both' || meta.appliesTo === row.slot);
      const state = stage.cells.get(stageKey(row.key, colKey))?.state;
      return state === 'set' || state === 'same' || state === 'invalid';
    },
    [stage, paste?.applying],
  );

  const type = useCallback<StagedPasteControl['type']>(
    (cells) => {
      const p = current();
      if (!p || p.applying || !model) return;
      // A string is read again like pasted text: a copied list of people is one.
      const textOf = (key: DataColumnKey, value: unknown) =>
        typeof value === 'string' ? value : value == null ? '' : valueText(key, value, model.ctx);
      put(
        withTyped(
          p,
          cells.map(({ rowKey, colKey, value }) => ({
            rowKey,
            colKey,
            input: { text: textOf(colKey, value), source: { value, colKey } },
          })),
        ),
      );
    },
    [model],
  );

  return { paste, stage, revealed, viewVersion, active, commitEditor, hold, choose, proceed, advance, cancel, canType, type };
}

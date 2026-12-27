/**
 * Edit dispatch for the Data workspace grid. Every path goes through the pure
 * `buildEditCommands` (locks, the averaged-angle expansion, credit, station
 * comment / name), then:
 *   - a single cell edit -> its own command (`updateShot`,
 *     `updateStationComment`, `setStationName`, `editShotCredit`), so the
 *     undo history names it ("Set station name ...") instead of "Batch of 1
 *     commands";
 *   - a paste / fill / clear -> ONE `executeBatch`, one undo step; the promise
 *     says whether it was written, so a held paste stays until it is (#917);
 *   - the J/R cell's click / Space -> `setShotKind`, as the DataTable does;
 *   - a credit cell -> the shared credit popover (`CreditCellEditor`).
 * Dropped edits are reported with a toast. Nothing runs while editing is
 * blocked (`useEditingBlocked`, carried in the model ctx).
 */
import { useCallback, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { setSource } from '../../utils/telemetry';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { nextShotKind } from '../../utils/shotKind';
import { EDIT_HELD, type CellEdit, type PasteReport } from '../common/SpreadsheetGrid/types';
import type { CreditEdit, Shot } from '../../types/ipc.generated';
import { CREDIT_EDITOR_FIELD, CREDIT_EDITOR_TEST_ID, CreditCellEditor } from '../SingleSystemView/CreditCellEditor';
import type { CreditColumnKey } from '../SingleSystemView/dataTableCreditColumns';
import { usePasteReportToast } from '../SingleSystemView/usePasteReportToast';
import type { DataModel } from './DataModelContext';
import type { DataCellEdit, DataColumnKey, DataEditPlan, DataRow, DataView, ShotRow } from './types';
import { confirmSharedEdits } from './confirmSharedEdits';
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { buildEditCommands } from './model/edits';
import { shotKindOf } from './model/columns';
import { isEntityRow } from './model/rows';
import { dataCellTestId } from './dataTestIds';

const CREDIT_FIELD: Partial<Record<DataColumnKey, CreditColumnKey>> = {
  surveyors: 'surveyors',
  explorers: 'explorers',
  date: 'survey_date',
};

export interface DataEditing {
  onEdit: (rowIndex: number, colKey: string, value: unknown) => void | typeof EDIT_HELD;
  onBatchEdit: (edits: CellEdit[]) => Promise<boolean> | void;
  reportSkipped: (plan: DataEditPlan) => void;
  onPasteReport: (info: PasteReport) => void;
  cycleKind: (row: ShotRow, dir: 1 | -1) => void;
  openCreditEditor: (row: DataRow, colKey: DataColumnKey, seed: string) => void;
  /** The open credit popover, if any. */
  creditEditor: ReactNode;
  /** On the grid wrapper: while the popover is open, keys never reach the grid. */
  onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => void;
}

/** Materialize one shot (for its credit) - reads that one line's shots. */
function shotObject(model: DataModel, row: ShotRow): Shot | undefined {
  const line = model.ctx.project.lines.find((s) => s.id === row.lineId);
  return line?.shots.find((s) => s.id === row.shotId);
}

export function useDataEditing(model: DataModel | null, view: DataView | null): DataEditing {
  const { t } = useTranslation();
  const pasteReport = usePasteReportToast(TOAST_KEYS.DATA_TABLE_PASTE);
  const [credit, setCredit] = useState<{ row: ShotRow; field: CreditColumnKey; seed: string } | null>(null);

  const reportSkipped = useCallback(
    (plan: DataEditPlan) => {
      if (plan.skipped.length === 0) return;
      const reasons = [...new Set(plan.skipped.map((s) => s.reason))].map((r) => t(`dataWorkspace.skipped.${r}`)).join(', ');
      useUIStore
        .getState()
        .showToast(t('dataWorkspace.skipped.summary', { count: plan.skipped.length, reasons }), TOAST_KEYS.DATA_TABLE_PASTE, 'warning');
    },
    [t],
  );

  const run = useCallback(
    (edits: DataCellEdit[], single: boolean): { asked: boolean; written: Promise<boolean> } | null => {
      if (!model || model.ctx.editingBlocked || edits.length === 0) return null;
      const plan = buildEditCommands(edits, model.ctx);
      reportSkipped(plan);
      if (plan.commands.length === 0) return null;
      // An earlier refusal is over: this edit goes through. What the grid could
      // not do of this very edit, it says after this call.
      useUIStore.getState().dismissToastsByKey(TOAST_KEYS.DATA_RECORD_WARNING);
      const confirmation = confirmSharedEdits(plan, model.ctx);
      const commit = (): Promise<{ success: boolean }> => {
        setSource('data-table');
        const store = useProjectStore.getState();
        const only = single && plan.commands.length === 1 ? plan.commands[0]! : null;
        switch (only?.type) {
          case 'update_shot':
            return store.updateShot(only.line_id, only.shot_id, only.updates);
          case 'set_station_comment':
            return store.updateStationComment(only.station_ref, only.comment);
          case 'set_station_name':
            return store.setStationName(only.station_ref, only.name);
          case 'edit_shot_credit':
            return store.editShotCredit(only.targets, only.edit);
          default:
            return store.executeBatch(plan.commands);
        }
      };
      const send = async (): Promise<boolean> => (await commit()).success;
      return confirmation
        ? { asked: true, written: confirmation.then((accepted) => accepted && !isEditingBlockedNow() && send()) }
        : { asked: false, written: send() };
    },
    [model, reportSkipped],
  );

  const rowAt = useCallback((index: number) => view?.rows[index], [view]);

  const onEdit = useCallback(
    (rowIndex: number, colKey: string, value: unknown) => {
      const row = rowAt(rowIndex);
      const sent = isEntityRow(row) ? run([{ row, colKey: colKey as DataColumnKey, value }], true) : null;
      return sent?.asked ? EDIT_HELD : undefined;
    },
    [rowAt, run],
  );

  const onBatchEdit = useCallback(
    (edits: CellEdit[]) => {
      const out: DataCellEdit[] = [];
      for (const e of edits) {
        const row = rowAt(e.row);
        if (isEntityRow(row)) out.push({ row, colKey: e.colKey as DataColumnKey, value: e.value });
      }
      return run(out, false)?.written;
    },
    [rowAt, run],
  );

  const cycleKind = useCallback(
    (row: ShotRow, dir: 1 | -1) => {
      if (!model || model.ctx.editingBlocked) return;
      setSource('data-table');
      void useProjectStore.getState().setShotKind(row.lineId, row.shotId, nextShotKind(shotKindOf(model.ctx, row), dir));
    },
    [model],
  );

  const openCreditEditor = useCallback(
    (row: DataRow, colKey: DataColumnKey, seed: string) => {
      const field = CREDIT_FIELD[colKey];
      if (!model || model.ctx.editingBlocked || row.kind !== 'shot' || !field) return;
      setCredit({ row, field, seed });
    },
    [model],
  );

  const shot = credit && model ? shotObject(model, credit.row) : undefined;
  const isOpen = credit !== null && shot !== undefined;
  const cellSelector = credit
    ? `[data-testid="${dataCellTestId(credit.row, credit.field === 'survey_date' ? 'date' : credit.field)}"]`
    : '';

  const onKeyDownCapture = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (!isOpen || (event.target as Element).closest(`[data-testid="${CREDIT_EDITOR_TEST_ID}"]`)) return;
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        setCredit(null);
        return;
      }
      const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (!printable) event.preventDefault();
      document.querySelector<HTMLElement>(CREDIT_EDITOR_FIELD)?.focus();
    },
    [isOpen],
  );

  const creditEditor =
    isOpen && credit && shot ? (
      <CreditCellEditor
        key={`${credit.row.key}:${credit.field}`}
        shot={shot}
        field={credit.field}
        seed={credit.seed}
        anchor={document.querySelector<HTMLElement>(cellSelector)}
        onCommit={(edit: CreditEdit) => {
          if (!model || model.ctx.editingBlocked) return;
          setSource('data-table');
          void useProjectStore.getState().editShotCredit({ type: 'shots', shots: [[credit.row.lineId, credit.row.shotId]] }, edit);
        }}
        onClose={() => {
          const cell = document.querySelector<HTMLElement>(cellSelector);
          setCredit(null);
          cell?.closest<HTMLElement>('[tabindex]')?.focus();
        }}
      />
    ) : null;

  return { onEdit, onBatchEdit, reportSkipped, onPasteReport: pasteReport, cycleKind, openCreditEditor, creditEditor, onKeyDownCapture };
}

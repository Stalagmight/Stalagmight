/**
 * The grid's columns while a paste is staged: every cell keeps its look, only
 * the staged ones can be corrected, and an edit is one of the stage, not of the
 * project. The J/R glyph and the credit popover write at once, so here both are
 * plain text cells.
 */
import type { TFunction } from 'i18next';
import type { GridColumn, StagedCell } from '../common/SpreadsheetGrid/types';
import type { DataColumnDef, DataColumnKey, DataGridRow, DataModelCtx, DataRow } from './types';
import { coerceCell, validationError } from './model/columns';
import { isEntityRow } from './model/rows';
import { stageKey, type Stage, type StageCell } from './model/stagedPaste';

export function stagedColumns(
  columns: readonly GridColumn<DataRow>[],
  defs: ReadonlyMap<DataColumnKey, DataColumnDef>,
  stage: Stage,
  ctx: DataModelCtx,
  t: TFunction,
  canType: (row: DataGridRow, colKey: DataColumnKey) => boolean,
): GridColumn<DataGridRow>[] {
  return columns.map((column): GridColumn<DataGridRow> => {
    const key = column.key as DataColumnKey;
    const def = defs.get(key)!;
    const { render, placeholder: _placeholder, lockedReason: _locked, openEditor: _popover, noInlineEdit: _noInline, activate: _activate, ...col } = column;
    const cellOf = (row: DataGridRow): StageCell | undefined => stage.cells.get(stageKey(row.key, key));
    return {
      ...col,
      ...(render ? { render: (row, i) => (row.kind === 'append' ? null : render(row, i)) } : {}),
      getValue: (row, i) => {
        // Also what a copy of the cell carries: the value itself, except a list
        // of people, whose text the editor can show and every reader parses.
        const cell = cellOf(row);
        if (cell) return typeof cell.value === 'number' || typeof cell.value === 'string' ? cell.value : cell.text;
        return row.kind === 'append' ? '' : column.getValue(row, i);
      },
      format: (value, row) => cellOf(row)?.text ?? (row.kind === 'append' ? '' : (column.format?.(value, row) ?? '')),
      isApplicable: (row, i) =>
        row.kind === 'append' ? def.appliesTo === 'both' || def.appliesTo === row.slot : (column.isApplicable?.(row, i) ?? true),
      isEditable: (row) => canType(row, key),
      parse: (raw) => coerceCell(key, raw, null, ctx),
      validate: (value, row) => {
        const refused = validationError(key, value, isEntityRow(row) ? row : null, ctx);
        return refused ? t(refused) : null;
      },
    };
  });
}

/** How the grid draws a staged cell. One that already holds the pasted value
 *  looks as it does now, so only what changes stands out. */
export function stagedCellLook(cell: StageCell | undefined, t: TFunction): StagedCell | undefined {
  if (!cell || cell.state === 'same') return undefined;
  const { state, text, from, outside } = cell;
  const reason = cell.reason ? t(cell.reason) : '';
  switch (state) {
    case 'missing':
      return { to: t('dataWorkspace.staged.req'), tone: 'missing', title: reason };
    case 'invalid':
    case 'locked':
      return { to: text.trim() === '' ? t('dataWorkspace.staged.req') : text, tone: 'error', title: reason };
    case 'inherited':
      return { to: text, tone: 'new', title: t('dataWorkspace.staged.inherited') };
    default: {
      const tone = from === undefined ? 'new' : outside ? 'warning' : 'change';
      const to = text === '' ? t('dataWorkspace.staged.emptied') : text;
      return from === undefined || from === text || from === '' ? { to, tone } : { from, to, tone };
    }
  }
}

/**
 * The Data grid's right-click entries for the row (or rows) it opened on: line
 * actions on a header, new shots beside a shot or a station, saving or giving up
 * an unsaved one, and the ways out to the map and Survey. The grid adds its cell
 * entries, and Delete for a stored shot, itself.
 *
 * Entries that change the survey are left out while editing is blocked; the
 * banner above the table says why.
 */
import type { TFunction } from 'i18next';
import { useUIStore } from '../../store/uiStore';
import { setSource } from '../../utils/telemetry';
import type { GridExtraMenuItem } from '../common/SpreadsheetGrid/types';
import { discardDraft, finishDraft } from './draftActions';
import { lineRowKey } from './model/rows';
import { useDataWorkspaceStore } from './store';
import type { DataWorkspaceModel } from './useDataWorkspaceModel';
import type { DataNav } from './useDataNavigation';
import type { DataRow, DataView } from './types';

export interface DataMenuDeps {
  t: TFunction;
  model: DataWorkspaceModel;
  view: DataView;
  nav: DataNav;
  select: () => void;
  insert: (row: DataRow, where: 'before' | 'after') => void;
}

function openLineDialog(dialog: 'edit-line' | 'confirm-delete', data: Record<string, unknown>): void {
  setSource('data-table');
  useUIStore.getState().openDialog(dialog, data);
}

function insertItems(row: DataRow, { t, insert }: DataMenuDeps): GridExtraMenuItem[] {
  const after = (key: string): GridExtraMenuItem => ({
    label: t(`dataWorkspace.menu.${key}`), shortcut: t('dataWorkspace.shortcuts.insertAfter'),
    onClick: () => insert(row, 'after'), testId: 'data-ctx-insert-after', first: true,
  });
  if (row.kind === 'station') return [after(row.stationIndex === 0 ? 'insertBeforeStation' : 'insertFromStation')];
  if (row.kind !== 'shot') return [];
  return [
    {
      label: t('dataWorkspace.menu.insertBefore'), shortcut: t('dataWorkspace.shortcuts.insertBefore'),
      onClick: () => insert(row, 'before'), testId: 'data-ctx-insert-before', first: true,
    },
    after('insertAfter'),
  ];
}

export function dataMenuItems(fromRow: number, toRow: number, deps: DataMenuDeps): GridExtraMenuItem[] {
  const { t, model, view, nav, insert } = deps;
  const row = view.rows[fromRow];
  if (!row) return [];
  const single = fromRow === toRow;
  if (row.kind === 'draft') {
    if (!single || row.draft.saving) return [];
    return [
      { label: t('dataWorkspace.menu.saveDraft'), shortcut: t('dataWorkspace.shortcuts.save'), onClick: () => finishDraft(model.ctx, row.key), testId: 'data-ctx-draft-save', first: true },
      { label: t('dataWorkspace.menu.discardDraft'), shortcut: t('dataWorkspace.shortcuts.discard'), onClick: () => discardDraft(row.key), testId: 'data-ctx-draft-discard', danger: true },
    ];
  }

  const { lineId } = row;
  const editable = !model.ctx.editingBlocked;
  const onHeader = row.kind === 'line' && single;
  const items: GridExtraMenuItem[] = editable && single ? insertItems(row, deps) : [];
  if (editable && onHeader) {
    items.push({ label: t('dataWorkspace.menu.addShots'), shortcut: t('dataWorkspace.shortcuts.insertAfter'), onClick: () => insert(row, 'after'), testId: 'data-ctx-add-shots', first: true });
  }
  if (editable && single) {
    items.push({
      label: t('dataWorkspace.menu.editLine'),
      onClick: () => openLineDialog('edit-line', { lineId, ...(row.kind === 'shot' ? { shotId: row.shotId } : {}) }),
      testId: 'data-ctx-edit-line', first: true,
    });
  }
  if (editable && onHeader) {
    items.push({ label: t('dataWorkspace.menu.moveToSection'), onClick: () => useDataWorkspaceStore.getState().setSectionMenu({ lineId, toGrid: true }), testId: 'data-ctx-move-to-section', first: true });
  }

  items.push(
    { label: t('dataWorkspace.menu.showOnMap'), onClick: () => { deps.select(); nav.showOnMap(row); }, testId: 'data-ctx-show-on-map', separatorBefore: true },
    { label: t('dataWorkspace.menu.openInSurvey'), onClick: () => { deps.select(); nav.openInSurvey(row); }, testId: 'data-ctx-open-in-survey' },
  );
  const stored = view.rows.slice(fromRow, toRow + 1).filter((r) => r.kind !== 'draft');
  items.push({ label: t('dataWorkspace.menu.copyRowName'), onClick: () => nav.copyRowNames(stored), testId: 'data-ctx-copy-row-name' });
  items.push({ label: t('dataWorkspace.menu.filterToLine'), onClick: () => { deps.select(); nav.filterToLine(lineId); }, testId: 'data-ctx-filter-line', separatorBefore: true });
  // Collapse works only in survey order with the line's header in the model
  // (model/view.ts); anywhere else the toggle would do nothing now and surprise
  // later, so it is not offered.
  if (view.surveyOrder && model.rowByKey.has(lineRowKey(lineId))) {
    const { collapsedLines, toggleLineCollapsed } = useDataWorkspaceStore.getState();
    items.push({
      label: t(collapsedLines.includes(lineId) ? 'dataWorkspace.menu.expandLine' : 'dataWorkspace.menu.collapseLine'),
      onClick: () => { deps.select(); toggleLineCollapsed(lineId); },
      testId: 'data-ctx-toggle-line',
    });
  }
  if (editable && onHeader) {
    items.push({ label: t('dataWorkspace.menu.deleteLine'), onClick: () => openLineDialog('confirm-delete', { type: 'line', lineId }), testId: 'data-ctx-delete-line', separatorBefore: true, danger: true });
  }
  return items;
}

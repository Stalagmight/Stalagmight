/**
 * Localized chrome strings for SpreadsheetGrid.
 *
 * The grid is deliberately i18next-free (see `gridLabels.ts`), so every host has
 * to hand it a `t()`-backed `GridLabels`. Extracted from DataTable once a second
 * host appeared (the new-line dialog): the strings are identical everywhere
 * except the domain row noun, which is what makes a context menu say "Delete
 * shot" rather than "Delete row".
 */
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { GridLabels } from '../components/common/SpreadsheetGrid';
import { formatNumber } from '../i18n/format';
import { habitAffix } from '../components/common/SpreadsheetGrid/gridLabels';
import { quoted } from '../components/common/SpreadsheetGrid/gridPastePlan';

/** i18n key for the row noun, taking a `count` for pluralization. */
export type RowNounKey =
  | 'dataTable.shotNoun'
  | 'dataTable.stationNoun'
  | 'gasPanel.segments.segmentNoun'
  | 'gasPanel.tanks.tankNoun';

/** The words of a held paste and of a cell that takes no value (#917). */
function heldPasteLabels(t: TFunction): Pick<GridLabels, 'problem' | 'escKeeps' | 'keep' | 'keepEmpty' | 'held'> {
  return {
    problem: {
      locked: t('grid.problem.locked'),
      notApplicable: t('grid.problem.notApplicable'),
      missing: t('grid.problem.missing'),
      notANumber: t('grid.problem.notANumber'),
      unreadable: t('grid.problem.unreadable'),
      mayBeEmpty: t('grid.problem.mayBeEmpty'),
    },
    escKeeps: (value) => t('grid.problem.escKeeps', { value: quoted(value) }),
    keep: (value) => t('grid.problem.keep', { value: quoted(value) }),
    keepEmpty: t('grid.problem.keepEmpty'),
    held: {
      title: t('grid.held.title'),
      finishFirst: t('grid.held.finishFirst'),
      values: (count) => t('grid.held.values', { count }),
      toFix: (count) => t('grid.held.toFix', { count }),
      ready: t('grid.held.ready'),
      gone: (count) => t('grid.held.gone', { count }),
      next: t('grid.held.next'),
      apply: (count) => t('grid.held.apply', { count }),
      nothingLeft: t('grid.held.nothingLeft'),
      cancel: t('grid.held.cancel'),
      fixFirst: (count) => t('grid.held.fixFirst', { count }),
      changed: (from, to) => (to === '' ? t('grid.held.cleared', { from: quoted(from) }) : t('grid.held.changed', { from: quoted(from), to: quoted(to) })),
      alike: (habit, count, column) => {
        if (habit.kind === 'keep' && habit.what === 'locked') return t('grid.held.alikeLocked', { count });
        if (habit.kind === 'keep' && habit.what === 'blank') return t('grid.held.alikeBlank', { count, column });
        if (habit.kind === 'number') {
          const text = quoted(habitAffix(habit));
          return text === ''
            ? t('grid.held.alikeComma', { count, column })
            : t('grid.held.alikeAffix', { count, column, text });
        }
        return t('grid.held.alikeText', { count, column, text: quoted(habit.from) });
      },
      changeAll: (habit, count) => {
        if (habit.kind === 'keep') return t('grid.held.keepAll', { count });
        if (habit.kind === 'text') {
          return habit.to === '' ? t('grid.held.clearAll', { count }) : t('grid.held.changeAll', { count, to: quoted(habit.to) });
        }
        const text = quoted(habitAffix(habit));
        return text === '' ? t('grid.held.commaAll', { count }) : t('grid.held.removeAll', { count, text });
      },
    },
  };
}

export function useGridLabels(rowNounKey: RowNounKey): GridLabels {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      copy: (suffix) => t('grid.contextMenu.copy', { suffix }),
      cut: (suffix) => t('grid.contextMenu.cut', { suffix }),
      clearCells: (count) => t('grid.contextMenu.clearCells', { count }),
      clearInRows: (count) => t('grid.contextMenu.clearInRows', { count }),
      nothingToClear: t('grid.contextMenu.nothingToClear'),
      requiredStay: t('grid.contextMenu.requiredStay'),
      paste: t('grid.contextMenu.paste'),
      fillDown: t('grid.contextMenu.fillDown'),
      insertAbove: (rows) => t('grid.contextMenu.insertAbove', { rows }),
      insertBelow: (rows) => t('grid.contextMenu.insertBelow', { rows }),
      deleteRows: (rows) => t('grid.contextMenu.deleteRows', { rows }),
      rowNoun: (count) => t(rowNounKey, { count }),
      columnNoun: (count) => t('grid.columnNoun', { count }),
      editCellAria: (column, row) => t('grid.editCellAria', { column, row }),
      shortcutCopy: t('grid.shortcuts.copy'),
      shortcutCut: t('grid.shortcuts.cut'),
      shortcutPaste: t('grid.shortcuts.paste'),
      shortcutClear: t('grid.shortcuts.clear'),
      shortcutFillDown: t('grid.shortcuts.fillDown'),
      sortAscending: (column) => t('grid.sort.ascending', { column }),
      sortDescending: (column) => t('grid.sort.descending', { column }),
      sortClear: (column) => t('grid.sort.clear', { column }),
      replaceValue: (field) => t('grid.contextMenu.replaceValue', { field }),
      clearFields: (fields) => t('grid.contextMenu.clearFields', { fields: fields.join(', ') }),
      clearCount: (count) => t('grid.contextMenu.clearCount', { count, countFormatted: formatNumber(count) }),
      clearKeeps: (fields) => t('grid.contextMenu.clearKeeps', { fields: fields.join(', ') }),
      clearNothing: t('grid.contextMenu.clearNothing'),
      editorRequired: (field, value) =>
        value === '' ? t('grid.editor.requiredUnset', { field }) : t('grid.editor.required', { field, value }),
      editorInvalid: (reason, value) =>
        value === '' ? t('grid.editor.invalidUnset', { reason }) : t('grid.editor.invalid', { reason, value }),
      editorReplaces: (value, ready) => t(ready ? 'grid.editor.replaces' : 'grid.editor.was', { value }),
      editorUnreadable: (numeric) => t(numeric ? 'grid.editor.notANumber' : 'grid.editor.notAValue'),
      ...heldPasteLabels(t),
    }),
    [t, rowNounKey]
  );
}

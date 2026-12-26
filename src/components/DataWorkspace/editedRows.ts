/**
 * Wording for the rows an edit left listed or in place (`DataView.editedRows`):
 * the counts in the chip and the sort bar, and a row's own note.
 */
import type { TFunction } from 'i18next';
import type { DataView, EditedRow } from './types';
import { tCount } from './toolbar/labels';

/** "1 edited shot ..." for the rows that meet `why`; null when none does.
 *  `key` + Shots / Stations / Rows are the i18n strings. */
export function editedRowsText(t: TFunction, view: DataView, key: string, why: (row: EditedRow) => boolean): string | null {
  let shots = 0;
  let stations = 0;
  for (const [rowKey, edited] of view.editedRows) {
    if (!why(edited)) continue;
    if (rowKey.startsWith('sh:')) shots++;
    else stations++;
  }
  const count = shots + stations;
  if (count === 0) return null;
  return tCount(t, `${key}${stations === 0 ? 'Shots' : shots === 0 ? 'Stations' : 'Rows'}`, count);
}

/** The rows that no longer match. The stations beside an edited shot come and
 *  go with it, so they count only when no edited row itself is listed. */
export function unmatchedText(t: TFunction, view: DataView): string | null {
  const key = 'dataToolbar.chips.edited';
  return (
    editedRowsText(t, view, key, (r) => r.unmatched === 'self') ??
    editedRowsText(t, view, key, (r) => r.unmatched === 'beside')
  );
}

export function misplacedText(t: TFunction, view: DataView): string | null {
  return editedRowsText(t, view, 'dataToolbar.sortBar.edited', (r) => r.misplaced);
}

/** What the gutter says: "was 320.0". '' when no value of a column decided it. */
export function wasText(t: TFunction, edited: EditedRow): string {
  const first = edited.was[0];
  if (!first) return '';
  return first.text === '' ? t('dataWorkspace.gutter.wasEmpty') : t('dataWorkspace.gutter.was', { value: first.text });
}

/** The same in full, and why the row is still there. */
export function editedTitle(t: TFunction, edited: EditedRow): string {
  const values = edited.was.map(({ colKey, text }) => {
    const column = t(`dataWorkspace.columns.${colKey}`);
    return text === ''
      ? t('dataWorkspace.gutter.columnWasEmpty', { column })
      : t('dataWorkspace.gutter.columnWas', { column, value: text });
  });
  if (edited.unmatched === 'self') values.push(t('dataWorkspace.gutter.editedUnmatched'));
  if (edited.unmatched === 'beside') values.push(t('dataWorkspace.gutter.editedBeside'));
  if (edited.misplaced) values.push(t('dataWorkspace.gutter.editedMisplaced'));
  return values.join(' ');
}

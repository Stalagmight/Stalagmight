/**
 * "Sorted by X, ascending. Survey order and the link rail are off.
 * [Back to survey order]" - shown under the toolbar while a sort is active, in
 * the quiet info style of the app's banners (UpdateBanner). Edited rows keep
 * their place, so it also counts the ones that are out of order, with
 * [Reapply sort]. The buttons follow the text, not the far edge of the window.
 */
import { useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from './store';
import { DATA_COLUMN_BY_KEY } from './columnsMeta';
import { InfoIcon } from '../common/icons';
import { DataViewContext } from './DataModelContext';
import { misplacedText } from './editedRows';
import { keepKeyboardInData } from './keepKeyboard';
import { columnLabel } from './toolbar/labels';

const BUTTON_CLASS = 'shrink-0 rounded border border-solid border-accent-30 px-2 py-0.5 font-medium text-accent hover:bg-accent-20';

export function DataSortBar() {
  const { t, i18n } = useTranslation();
  const sort = useDataWorkspaceStore((s) => s.sort);
  const setSort = useDataWorkspaceStore((s) => s.setSort);
  const reapplySort = useDataWorkspaceStore((s) => s.reapplySort);
  const view = useContext(DataViewContext);
  if (!sort) return null;
  const edited = view && misplacedText(t, view);
  const meta = DATA_COLUMN_BY_KEY.get(sort.colKey);
  const column = meta ? columnLabel(t, i18n, meta) : sort.colKey;
  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-accent-20 bg-accent-10 px-3 py-1 text-xs text-text-primary"
      role="status"
      data-testid="data-sort-bar"
    >
      <span className="flex min-w-0 items-center gap-2">
        <span className="shrink-0 text-accent">
          <InfoIcon size={14} />
        </span>
        <span className="min-w-0" data-testid="data-sort-bar-text">
          {t('dataToolbar.sortBar.text', { column, dir: t(`dataToolbar.sortBar.${sort.dir}`) })}
        </span>
      </span>
      <button
        type="button"
        className={BUTTON_CLASS}
        onClick={() => {
          setSort(null);
          keepKeyboardInData();
        }}
        data-testid="data-sort-reset"
      >
        {t('dataToolbar.sortBar.reset')}
      </button>
      {edited && (
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0" data-testid="data-sort-bar-edited">
            {edited}
          </span>
          <button
            type="button"
            className={BUTTON_CLASS}
            title={t('dataToolbar.sortBar.reapplyTitle')}
            onClick={() => {
              reapplySort();
              keepKeyboardInData();
            }}
            data-testid="data-sort-reapply"
          >
            {t('dataToolbar.sortBar.reapply')}
          </button>
        </span>
      )}
    </div>
  );
}

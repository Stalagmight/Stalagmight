/**
 * The find bar's options: how the text is matched, which rows and columns the
 * search looks in, "Show only rows with matches", and replace. Searching hidden
 * rows / columns shows the ones that hold a match temporarily (marked as
 * revealed by the grid).
 */
import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import { DATA_COLUMN_GROUPS, DATA_COLUMNS } from '../columnsMeta';
import type { DataColumnKey, SearchState } from '../types';
import { formatShortcut } from '../../../utils/shortcuts';
import { MoreIcon } from './toolbarIcons';
import { MenuDivider, MenuHeading, ToolbarMenu } from './ToolbarMenu';
import { columnLabel, groupLabel } from './labels';
import { MATCH_MODES, toggleMatchMode } from './matchModes';
import { replaceShortcut } from './useFindShortcuts';

const SEARCHABLE = DATA_COLUMNS.filter((c) => c.searchable);

/** Something in the menu is not at its default (tints the trigger). */
export function findOptionsActive(s: SearchState): boolean {
  return (
    MATCH_MODES.some((m) => s[m.key]) ||
    s.rowScope !== 'visible' ||
    s.columnScope !== 'visible' ||
    s.onlyMatchingRows ||
    s.replaceOpen
  );
}

const SHORTCUT_CLASS = 'ml-auto whitespace-nowrap pl-4 text-text-secondary';

function Radio({
  checked,
  onChange,
  label,
  testId,
  name,
}: {
  checked: boolean;
  onChange: () => void;
  label: string;
  testId: string;
  name: string;
}) {
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded px-2 py-1 hover:bg-accent-10">
      <input type="radio" className="mt-0.5" name={name} checked={checked} onChange={onChange} data-testid={testId} />
      <span>{label}</span>
    </label>
  );
}

interface FindOptionsMenuProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggleReplace: () => void;
}

export function FindOptionsMenu({ open, onOpenChange, onToggleReplace }: FindOptionsMenuProps) {
  const { t, i18n } = useTranslation();
  const search = useDataWorkspaceStore((s) => s.search);
  const hiddenColumns = useDataWorkspaceStore((s) => s.hiddenColumns);
  const setSearch = useDataWorkspaceStore((s) => s.setSearch);
  // Takes the keyboard while the menu is open, also where a click on a control
  // does not focus it (macOS): the find shortcuts work from inside the menu.
  const bodyRef = useRef<HTMLDivElement>(null);
  const chosen = useMemo(() => new Set(search.columns), [search.columns]);

  const pickCustom = () => {
    // Start from what the user sees, so "Choose columns" is never empty.
    const columns =
      search.columns.length > 0
        ? search.columns
        : SEARCHABLE.filter((c) => !hiddenColumns.includes(c.key)).map((c) => c.key);
    setSearch({ columnScope: 'custom', columns });
  };
  const toggleColumn = (key: DataColumnKey) =>
    setSearch({ columns: chosen.has(key) ? search.columns.filter((k) => k !== key) : [...search.columns, key] });

  return (
    <ToolbarMenu
      testId="data-find-options"
      menuTestId="data-find-options-menu"
      label={null}
      icon={<MoreIcon size={14} />}
      iconOnly
      title={t('dataToolbar.find.options')}
      ariaLabel={t('dataToolbar.find.options')}
      active={findOptionsActive(search)}
      width={300}
      remeasureKey={`${search.columnScope}:${search.columns.length}`}
      open={open}
      onOpenChange={onOpenChange}
      initialFocus={bodyRef}
    >
      <div ref={bodyRef} tabIndex={-1} role="group" aria-label={t('dataToolbar.find.options')} className="outline-none">
        {MATCH_MODES.map((m) => (
          <label key={m.key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-accent-10">
            <input
              type="checkbox"
              checked={search[m.key]}
              onChange={() => toggleMatchMode(m.key)}
              data-testid={`data-find-${m.testId}`}
            />
            <span>{t(m.label)}</span>
            <span className={`font-mono text-text-secondary ${m.glyphClass}`} aria-hidden="true">{m.glyph}</span>
            <kbd className={SHORTCUT_CLASS}>{formatShortcut(m.shortcut)}</kbd>
          </label>
        ))}
        <MenuDivider />
        <MenuHeading>{t('dataToolbar.find.rowsHeading')}</MenuHeading>
        <Radio
          name="data-find-rows"
          checked={search.rowScope === 'visible'}
          onChange={() => setSearch({ rowScope: 'visible' })}
          label={t('dataToolbar.find.rowsVisible')}
          testId="data-find-rows-visible"
        />
        <Radio
          name="data-find-rows"
          checked={search.rowScope === 'all'}
          onChange={() => setSearch({ rowScope: 'all' })}
          label={t('dataToolbar.find.rowsAll')}
          testId="data-find-rows-all"
        />
        <MenuDivider />
        <MenuHeading>{t('dataToolbar.find.columnsHeading')}</MenuHeading>
        <Radio
          name="data-find-cols"
          checked={search.columnScope === 'visible'}
          onChange={() => setSearch({ columnScope: 'visible' })}
          label={t('dataToolbar.find.colsVisible')}
          testId="data-find-cols-visible"
        />
        <Radio
          name="data-find-cols"
          checked={search.columnScope === 'all'}
          onChange={() => setSearch({ columnScope: 'all' })}
          label={t('dataToolbar.find.colsAll')}
          testId="data-find-cols-all"
        />
        <Radio
          name="data-find-cols"
          checked={search.columnScope === 'custom'}
          onChange={pickCustom}
          label={t('dataToolbar.find.colsCustom')}
          testId="data-find-cols-custom"
        />
        {search.columnScope === 'custom' && (
          <div className="ml-6 mr-1 mt-0.5 rounded border border-border p-1" data-testid="data-find-cols-list">
            <div className="flex items-center justify-between px-1 pb-1 text-text-secondary">
              <span data-testid="data-find-cols-count">
                {t('dataToolbar.find.colsCustomCount', { count: chosen.size, total: SEARCHABLE.length })}
              </span>
              <span className="flex gap-2">
                <button
                  type="button"
                  className="hover:text-text-primary"
                  onClick={() => setSearch({ columns: SEARCHABLE.map((c) => c.key) })}
                  data-testid="data-find-cols-select-all"
                >
                  {t('dataToolbar.find.colsSelectAll')}
                </button>
                <button
                  type="button"
                  className="hover:text-text-primary"
                  onClick={() => setSearch({ columns: [] })}
                  data-testid="data-find-cols-select-none"
                >
                  {t('dataToolbar.find.colsSelectNone')}
                </button>
              </span>
            </div>
            {DATA_COLUMN_GROUPS.map((group) => {
              const cols = SEARCHABLE.filter((c) => c.group === group);
              if (cols.length === 0) return null;
              return (
                <div key={group}>
                  <div className="px-1 pt-1 text-[11px] text-text-secondary">{groupLabel(t, i18n, group)}</div>
                  {cols.map((c) => (
                    <label key={c.key} className="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-accent-10">
                      <input
                        type="checkbox"
                        checked={chosen.has(c.key)}
                        onChange={() => toggleColumn(c.key)}
                        data-testid={`data-find-col-${c.key}`}
                      />
                      <span className={hiddenColumns.includes(c.key) ? 'text-text-secondary' : undefined}>
                        {columnLabel(t, i18n, c)}
                      </span>
                    </label>
                  ))}
                </div>
              );
            })}
          </div>
        )}
        <MenuDivider />
        <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 hover:bg-accent-10">
          <input
            type="checkbox"
            checked={search.onlyMatchingRows}
            onChange={(e) => setSearch({ onlyMatchingRows: e.target.checked })}
            data-testid="data-find-only-matching"
          />
          {t('dataToolbar.find.onlyMatching')}
        </label>
        <MenuDivider />
        <button
          type="button"
          className="flex w-full items-center rounded px-2 py-1 text-left hover:bg-accent-10"
          aria-expanded={search.replaceOpen}
          onClick={onToggleReplace}
          data-testid="data-find-replace-toggle"
        >
          {search.replaceOpen ? t('dataToolbar.find.closeReplace') : t('dataToolbar.find.openReplace')}
          {!search.replaceOpen && <kbd className={SHORTCUT_CLASS}>{replaceShortcut()}</kbd>}
        </button>
      </div>
    </ToolbarMenu>
  );
}

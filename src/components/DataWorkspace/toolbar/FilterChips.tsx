/**
 * The active-filter chips row: one removable chip per thing that narrows the
 * view (row type, Sections / lines, each quick filter, each condition, the
 * find's "Show only rows with matches" while it narrows), a chip each for the
 * lines that have left the filtered Sections and for rows / columns shown only
 * temporarily (search or navigation), with [Hide], and "Clear all".
 * Hidden when nothing is active. The sort is not a chip: the sort
 * bar right under the toolbar already says it and undoes it.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import { DATA_COLUMN_BY_KEY } from '../columnsMeta';
import { filtersActive } from '../model/filter';
import { lineGroups, releaseLeftLines } from '../model/lineScope';
import type { DataModel } from '../DataModelContext';
import type { DataView } from '../types';
import { CloseIcon } from '../../common/icons';
import { testIdPart } from '../../../utils/testId';
import { QUICK_FILTER_KEYS } from './FilterMenu';
import { conditionText, tCount } from './labels';
import { scopeText, soleGroup } from './scopeText';
import { SectionDot } from '../SectionDot';

/** Graphemes of the scope's names on its chip, so the line count fits after them. */
const SCOPE_NAMES_MAX = 40;

function Chip({
  label,
  title = label,
  onRemove,
  removeLabel,
  testId,
  tone = 'normal',
  action,
  icon,
}: {
  label: string;
  /** The label in full, where the chip shortens it. */
  title?: string;
  icon?: ReactNode;
  onRemove?: () => void;
  removeLabel?: string;
  testId: string;
  tone?: 'normal' | 'reveal';
  action?: { label: string; title: string; onClick: () => void; testId: string };
}) {
  return (
    <span
      className={`inline-flex max-w-[22rem] items-center gap-1 rounded-full border py-0.5 pl-2 ${
        onRemove || action ? 'pr-1' : 'pr-2'
      } ${tone === 'reveal' ? 'border-accent-30 bg-accent-10' : 'border-border bg-background'}`}
      data-testid={testId}
    >
      {icon}
      <span className="truncate" title={title}>
        {label}
      </span>
      {action && (
        <button
          type="button"
          className="rounded-full px-1.5 font-medium text-accent hover:bg-accent-20"
          title={action.title}
          onClick={action.onClick}
          data-testid={action.testId}
        >
          {action.label}
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          className="rounded-full p-0.5 text-text-secondary hover:bg-accent-10 hover:text-text-primary"
          title={removeLabel}
          aria-label={removeLabel ? `${removeLabel}: ${title}` : title}
          onClick={onRemove}
          data-testid={`${testId}-remove`}
        >
          <CloseIcon size={9} />
        </button>
      )}
    </span>
  );
}

export function FilterChips({ model, view }: { model: DataModel; view: DataView }) {
  const { t, i18n } = useTranslation();
  const filters = useDataWorkspaceStore((s) => s.filters);
  const revealRowKeys = useDataWorkspaceStore((s) => s.revealRowKeys);
  const search = useDataWorkspaceStore((s) => s.search);
  const store = useDataWorkspaceStore.getState;

  const navKeys = new Set(revealRowKeys);
  let byNav = 0;
  for (const k of view.revealedRowKeys) if (navKeys.has(k)) byNav++;
  const bySearch = view.revealedRowKeys.size - byNav;
  const revealedCols = view.revealedColumns.size;

  const narrowing = view.searchNarrowing === true;
  const anything = filtersActive(filters) || narrowing || view.revealedRowKeys.size > 0 || revealedCols > 0;
  if (!anything) return null;

  const remove = t('dataToolbar.chips.remove');
  const chips = [];

  if (filters.rowTypes !== 'all') {
    chips.push(
      <Chip
        key="rowtype"
        label={t(`dataToolbar.chips.${filters.rowTypes}`)}
        onRemove={() => store().setFilters({ rowTypes: 'all' })}
        removeLabel={remove}
        testId="data-chip-rowtype"
      />,
    );
  }
  const { scope } = filters;
  if (scope !== null) {
    const groups = lineGroups(model.ctx.project);
    const sole = soleGroup(scope, groups)?.group;
    chips.push(
      <Chip
        key="lines"
        label={scopeText(t, model.ctx, scope, groups, SCOPE_NAMES_MAX)}
        title={scopeText(t, model.ctx, scope, groups)}
        icon={sole && <SectionDot color={sole.section?.color} />}
        onRemove={() => store().setFilters({ scope: null })}
        removeLabel={remove}
        testId="data-chip-lines"
      />,
    );
    if (view.leftLineIds.size > 0) {
      chips.push(
        <Chip
          key="left"
          tone="reveal"
          label={tCount(t, 'dataToolbar.chips.left', view.leftLineIds.size)}
          testId="data-chip-left"
          action={{
            label: t('dataToolbar.chips.hide'),
            title: t('dataToolbar.chips.leftTitle'),
            testId: 'data-chip-left-hide',
            onClick: () => store().setFilters({ scope: releaseLeftLines(scope, view.leftLineIds) }),
          }}
        />,
      );
    }
  }
  for (const key of QUICK_FILTER_KEYS) {
    if (!filters.quick[key]) continue;
    chips.push(
      <Chip
        key={`quick-${key}`}
        label={t(`dataToolbar.chips.quick.${key}`)}
        onRemove={() => store().setQuickFilter(key, false)}
        removeLabel={remove}
        testId={`data-chip-quick-${key}`}
      />,
    );
  }
  for (const c of filters.conditions) {
    const meta = DATA_COLUMN_BY_KEY.get(c.colKey);
    chips.push(
      <Chip
        key={`cond-${c.id}`}
        label={meta ? conditionText(t, i18n, c, meta) : c.colKey}
        onRemove={() => store().removeCondition(c.id)}
        removeLabel={remove}
        testId={`data-chip-condition-${testIdPart(c.id)}`}
      />,
    );
  }
  if (narrowing) {
    chips.push(
      <Chip
        key="only-matching"
        label={t('dataToolbar.chips.onlyMatching')}
        onRemove={() => store().setSearch({ onlyMatchingRows: false })}
        removeLabel={remove}
        testId="data-chip-only-matching"
      />,
    );
  }
  if (view.revealedRowKeys.size > 0) {
    const key = byNav > 0 && bySearch > 0 ? 'revealedBoth' : byNav > 0 ? 'revealedNav' : 'revealedSearch';
    chips.push(
      <Chip
        key="revealed"
        tone="reveal"
        label={tCount(t, `dataToolbar.chips.${key}`, view.revealedRowKeys.size)}
        testId="data-chip-revealed"
        action={{
          label: t('dataToolbar.chips.hide'),
          title: t('dataToolbar.chips.hideTitle'),
          testId: 'data-chip-revealed-hide',
          onClick: () => {
            store().clearRevealed();
            if (search.rowScope === 'all') store().setSearch({ rowScope: 'visible' });
          },
        }}
      />,
    );
  }
  if (revealedCols > 0) {
    chips.push(
      <Chip
        key="revealed-cols"
        tone="reveal"
        label={tCount(t, 'dataToolbar.chips.revealedColumns', revealedCols)}
        testId="data-chip-revealed-columns"
        action={{
          label: t('dataToolbar.chips.hide'),
          title: t('dataToolbar.chips.hideTitle'),
          testId: 'data-chip-revealed-columns-hide',
          onClick: () => store().setSearch({ columnScope: 'visible' }),
        }}
      />,
    );
  }

  const clearAll = () => {
    const s = store();
    // Start the full table at the top after leaving a narrow result set.
    s.setActiveRowKey(null);
    s.clearFilters();
    s.clearRevealed();
    if (s.search.rowScope === 'all' || s.search.columnScope !== 'visible' || s.search.onlyMatchingRows) {
      s.setSearch({ rowScope: 'visible', columnScope: 'visible', onlyMatchingRows: false });
    }
  };

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-t border-border px-3 py-1 text-xs"
      role="group"
      aria-label={t('dataToolbar.chips.aria')}
      data-testid="data-chips"
    >
      {chips}
      <button
        type="button"
        className="ml-1 rounded px-1.5 py-0.5 text-text-secondary hover:bg-accent-10 hover:text-text-primary"
        title={t('dataToolbar.chips.clearAllTitle')}
        onClick={clearAll}
        data-testid="data-chips-clear-all"
      >
        {t('dataToolbar.chips.clearAll')}
      </button>
    </div>
  );
}

/**
 * Lines filter: a searchable checklist of every line (colour dot, name,
 * id) with "All lines" and a per-row "Only". `filters.lineIds` is null
 * while every line is shown. A name too long for the row is elided in the
 * middle (two long names differing at the end stay apart), the full name in
 * its tooltip; the id always shows.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import type { DataModelCtx } from '../types';
import { LinesIcon } from '../../common/icons';
import { testIdPart } from '../../../utils/testId';
import { elideMiddle } from '../model/lineLabels';
import { MenuDivider, ToolbarMenu } from './ToolbarMenu';

interface LineEntry {
  id: number;
  name: string;
  color: string;
}

export function lineEntries(ctx: DataModelCtx): LineEntry[] {
  return ctx.data.lines.map((s) => ({
    id: s.id,
    name: ctx.lineNames.get(s.id) ?? s.name ?? String(s.id),
    color: ctx.linesById.get(s.id)?.color ?? s.color,
  }));
}

/** Graphemes of a line name the picker row shows before eliding its middle
 *  (what fits beside the checkbox, dot, id and "Only" at the menu width). */
export const PICKER_NAME_MAX = 30;
export const LINES_MENU_WIDTH = 340;

/** Toggle one id in a selection where null = all. Back to null when all are on. */
export function toggleLine(selected: readonly number[] | null, id: number, allIds: readonly number[]): number[] | null {
  const current = selected === null ? new Set(allIds) : new Set(selected);
  if (current.has(id)) current.delete(id);
  else current.add(id);
  if (allIds.every((x) => current.has(x))) return null;
  return allIds.filter((x) => current.has(x));
}

/** Focus an element once the menu around it is placed (it renders hidden for
 *  one frame while `useAnchoredFixedMenu` measures it, and a hidden element
 *  can't take focus). Mounted inside the menu, so it runs once per open. */
function FocusOnOpen({ target }: { target: RefObject<HTMLElement> }) {
  useEffect(() => {
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => target.current?.focus());
    });
    return () => cancelAnimationFrame(id);
  }, [target]);
  return null;
}

export function LinesPicker({ ctx }: { ctx: DataModelCtx }) {
  const { t } = useTranslation();
  const lineIds = useDataWorkspaceStore((s) => s.filters.lineIds);
  const setFilters = useDataWorkspaceStore((s) => s.setFilters);
  const [query, setQuery] = useState('');
  const searchRef = useRef<HTMLInputElement | null>(null);
  const entries = useMemo(() => lineEntries(ctx), [ctx]);
  const allIds = useMemo(() => entries.map((e) => e.id), [entries]);
  const selected = useMemo(() => (lineIds === null ? null : new Set(lineIds)), [lineIds]);
  const shownCount = selected === null ? entries.length : entries.filter((e) => selected.has(e.id)).length;
  const q = query.trim().toLowerCase();
  const visible = q === '' ? entries : entries.filter((e) => e.name.toLowerCase().includes(q) || String(e.id).includes(q));
  const active = lineIds !== null;

  const allBox = (el: HTMLInputElement | null) => {
    if (el) el.indeterminate = active && shownCount > 0;
  };

  return (
    <ToolbarMenu
      testId="data-lines-button"
      menuTestId="data-lines-menu"
      icon={<LinesIcon size={14} />}
      label={
        active
          ? t('dataToolbar.lines.buttonCount', { shown: shownCount, total: entries.length })
          : t('dataToolbar.lines.button')
      }
      compactLabel={active ? <span className="tabular-nums">{`${shownCount}/${entries.length}`}</span> : undefined}
      title={t('dataToolbar.lines.title')}
      active={active}
      width={LINES_MENU_WIDTH}
      maxHeightCap={480}
      remeasureKey={visible.length}
    >
      <FocusOnOpen target={searchRef} />
      <div className="px-1 pb-1 pt-0.5">
        <input
          ref={searchRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('dataToolbar.lines.search')}
          aria-label={t('dataToolbar.lines.search')}
          className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
          data-testid="data-lines-search"
        />
      </div>
      <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1 font-medium hover:bg-accent-10">
        <input
          ref={allBox}
          type="checkbox"
          checked={!active}
          onChange={() => setFilters({ lineIds: active ? null : [] })}
          data-testid="data-lines-all"
        />
        <span className="flex-1">{t('dataToolbar.lines.all')}</span>
        <span className="text-text-secondary tabular-nums" data-testid="data-lines-count">
          {t('dataToolbar.lines.count', { shown: shownCount, total: entries.length })}
        </span>
      </label>
      <MenuDivider />
      {visible.length === 0 && (
        <div className="px-2 py-1 text-text-secondary">{t('dataToolbar.lines.noResults')}</div>
      )}
      {visible.map((e) => (
        <div key={e.id} className="group flex items-center gap-2 rounded px-2 py-0.5 hover:bg-accent-10">
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={selected === null || selected.has(e.id)}
              onChange={() => setFilters({ lineIds: toggleLine(lineIds, e.id, allIds) })}
              data-testid={`data-lines-item-${testIdPart(e.id)}`}
            />
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: e.color }} aria-hidden="true" />
            <span className="truncate" title={e.name} data-testid={`data-lines-name-${testIdPart(e.id)}`}>
              {elideMiddle(e.name, PICKER_NAME_MAX)}
            </span>
            <span className="shrink-0 text-text-secondary tabular-nums">#{e.id}</span>
          </label>
          <button
            type="button"
            className="shrink-0 rounded px-1 text-text-secondary opacity-0 hover:text-text-primary focus:opacity-100 group-hover:opacity-100"
            title={t('dataToolbar.lines.onlyTitle', { name: e.name })}
            onClick={() => setFilters({ lineIds: [e.id] })}
            data-testid={`data-lines-only-${testIdPart(e.id)}`}
          >
            {t('dataToolbar.lines.only')}
          </button>
        </div>
      ))}
    </ToolbarMenu>
  );
}

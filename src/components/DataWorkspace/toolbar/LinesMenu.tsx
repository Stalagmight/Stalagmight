/**
 * The Lines menu: a search box over a checklist of the Sections (closed at
 * first, their lines inside) and Unassigned, with "All lines" on top. A
 * project without Sections shows its lines flat.
 *
 * The keyboard stays in the search box. Up / Down move a cursor over the rows;
 * a search puts it on the first match. Enter shows only the cursor's row and
 * closes the menu; Space checks or unchecks it; Right / Left open and close a
 * Section. Space and Left / Right belong to the text until the arrows have
 * moved the cursor (or while the text has no use for them).
 */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useDataWorkspaceStore } from '../store';
import { useUIStore } from '../../../store/uiStore';
import type { DataModelCtx, LineScope } from '../types';
import type { GroupId } from '../../SingleSystemView/sectionsTree';
import { ChevronDownIcon, ChevronRightIcon } from '../../common/icons';
import { MarkedText } from '../../common/SpreadsheetGrid/gridMarks';
import { testIdPart } from '../../../utils/testId';
import { MiddleEllipsis } from '../MiddleEllipsis';
import { SectionDot } from '../SectionDot';
import { elideMiddle } from '../model/elideMiddle';
import { groupOnly, groupState, linesOnly, toggleGroup, toggleLine, type LineGroup } from '../model/lineScope';
import { hitsIn, linesMenuRows, type LinesMenuRow } from './linesMenuRows';
import { MenuDivider } from './ToolbarMenu';
import { groupName, lineCountText, scopeText } from './scopeText';

/** Graphemes of a line name a row shows before its middle gives way (what fits
 *  beside the checkbox, dot and "Only" at the menu width). */
export const PICKER_NAME_MAX = 30;

/** The key of the "All lines" row, above the search's results. */
const ALL = 'all';

/** Focus an element once the menu around it is placed (it renders hidden for
 *  one frame while `useAnchoredFixedMenu` measures it, and a hidden element
 *  can't take focus). Runs once per open: the menu mounts anew each time. */
function useFocusOnOpen(target: RefObject<HTMLElement>): void {
  useEffect(() => {
    let id = requestAnimationFrame(() => {
      id = requestAnimationFrame(() => target.current?.focus());
    });
    return () => cancelAnimationFrame(id);
  }, [target]);
}

/** Hand the keyboard to the table (to the Lines button when it has no rows). */
function focusTable(): void {
  const el =
    document.querySelector<HTMLElement>('[data-testid="data-workspace"] [role="grid"]') ??
    document.querySelector<HTMLElement>('[data-testid="data-lines-button"]');
  el?.focus({ preventScroll: true });
}

interface Props {
  ctx: DataModelCtx;
  groups: readonly LineGroup[];
  scope: LineScope | null;
  /** The lines in the scope; null = all. */
  shown: ReadonlySet<number> | null;
  /** Set to the scrolling list, for the menu's placement. */
  listRef: RefObject<HTMLDivElement>;
  /** Reports the number of rows, so the menu is placed again when it changes. */
  onRowCount: (count: number) => void;
  close: () => void;
  /** Where Escape returns the keyboard; null = the Lines button. */
  openedFrom: HTMLElement | null;
}

export function LinesMenu({ ctx, groups, scope, shown, listRef, onRowCount, close, openedFrom }: Props) {
  const { t } = useTranslation();
  const treeId = useId();
  const searchRef = useRef<HTMLInputElement>(null);
  useFocusOnOpen(searchRef);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<string | null>(null);
  /** The arrows moved the cursor since the last typed character. */
  const [steering, setSteering] = useState(false);
  /** A Section with only some lines on starts open: what is on must show. */
  const [partial] = useState(
    () => new Map<GroupId, boolean>(groups.filter((g) => shown && groupState(scope, g, shown) === 'some').map((g) => [g.id, true])),
  );
  const [toggled, setToggled] = useState<ReadonlyMap<GroupId, boolean>>(partial);

  const names = useMemo(
    () => ({ group: (g: LineGroup) => groupName(t, g), line: (id: number) => ctx.lineNames.get(id) ?? '' }),
    [t, ctx.lineNames],
  );
  const rows = useMemo(() => linesMenuRows(groups, names, query, toggled), [groups, names, query, toggled]);
  const grouped = groups.some((g) => g.section !== null);
  const total = ctx.data.lines.length;
  const shownCount = shown?.size ?? total;
  useEffect(() => onRowCount(rows.length), [rows.length, onRowCount]);

  const keys = [ALL, ...rows.map((r) => r.key)];
  const at = cursor !== null && keys.includes(cursor) ? cursor : query.trim() !== '' ? (keys[1] ?? null) : null;
  const current = rows.find((r) => r.key === at);
  const optionId = (key: string) => `${treeId}-${testIdPart(key)}`;

  // Bring the keyboard's cursor into view (the pointer's row is under it).
  useEffect(() => {
    if (steering && at) document.getElementById(`${treeId}-${testIdPart(at)}`)?.scrollIntoView({ block: 'nearest' });
  }, [steering, at, treeId]);

  const setScope = (next: LineScope | null) => useDataWorkspaceStore.getState().setFilters({ scope: next });
  const only = (row: LinesMenuRow) => (row.kind === 'group' ? groupOnly(row.group) : linesOnly([row.lineId]));
  const toggle = (row: LinesMenuRow) =>
    setScope(row.kind === 'group' ? toggleGroup(scope, row.group, groups) : toggleLine(scope, row.lineId, groups));
  const toggleAll = () => setScope(scope === null ? linesOnly([]) : null);
  const setGroupOpen = (group: LineGroup, open: boolean) => setToggled((prev) => new Map(prev).set(group.id, open));

  const onSearch = (value: string) => {
    setQuery(value);
    setCursor(null);
    setSteering(false);
    setToggled(value.trim() === '' ? partial : new Map());
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const steerTo = (key: string | undefined) => {
    if (key === undefined) return;
    setCursor(key);
    setSteering(true);
  };

  /** The pointer takes the cursor when it moves - not when a search slides
   *  another row under a resting pointer, which some webviews also report. */
  const lastPoint = useRef<string | null>(null);
  const pointTo = (e: MouseEvent, key: string) => {
    const point = `${e.clientX},${e.clientY}`;
    const moved = lastPoint.current !== null && lastPoint.current !== point;
    lastPoint.current = point;
    if (moved && at !== key) setCursor(key);
  };

  /** Enter: only the cursor's row, and on with the table. */
  const pick = () => {
    if (at === null) return;
    const next = current ? only(current) : null;
    setScope(next);
    useUIStore.getState().announceSelection(
      next === null ? t('dataToolbar.lines.announceAll') : t('dataToolbar.lines.announce', { name: scopeText(t, ctx, next, groups) }),
    );
    close();
    requestAnimationFrame(focusTable);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
    const input = searchRef.current;
    const caret = input && input.selectionStart === input.selectionEnd ? input.selectionStart : null;
    const index = at === null ? -1 : keys.indexOf(at);
    switch (e.key) {
      case 'ArrowDown':
        steerTo(keys[Math.min(index + 1, keys.length - 1)]);
        break;
      case 'ArrowUp':
        steerTo(keys[Math.max(index - 1, 0)]);
        break;
      case 'Home':
      case 'End':
        if (!steering) return;
        steerTo(e.key === 'Home' ? keys[0] : keys[keys.length - 1]);
        break;
      case 'ArrowRight':
        if (!current || !(steering || caret === query.length)) return;
        if (current.kind === 'group') {
          if (!current.open) setGroupOpen(current.group, true);
          else if (rows[index]?.kind === 'line') steerTo(rows[index]!.key);
        }
        setSteering(true);
        break;
      case 'ArrowLeft':
        if (!current || !(steering || caret === 0)) return;
        if (current.kind === 'line') {
          if (current.level === 2) steerTo(`group:${current.group.id}`);
        } else if (current.open) setGroupOpen(current.group, false);
        break;
      case ' ':
        if (!(steering || query === '')) return;
        if (current) toggle(current);
        else if (at === ALL) toggleAll();
        break;
      case 'Enter':
        pick();
        break;
      case 'Escape':
        // Without a place to return to, the menu's own Escape goes to its button.
        if (!openedFrom?.isConnected) return;
        close();
        openedFrom.focus({ preventScroll: true });
        break;
      case 'Tab':
        // On from the Lines button, where the menu hangs.
        close();
        document.querySelector<HTMLElement>('[data-testid="data-lines-button"]')?.focus();
        return;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  const onlyButton = (row: LinesMenuRow, name: string, testId: string) => (
    <button
      type="button"
      tabIndex={-1}
      className={`shrink-0 items-center gap-1 rounded px-1 hover:text-text-primary group-hover:flex ${
        at === row.key ? 'flex text-text-primary' : 'hidden text-text-secondary'
      }`}
      title={t('dataToolbar.lines.onlyTitle', { name })}
      onClick={() => setScope(only(row))}
      data-testid={testId}
    >
      {t('dataToolbar.lines.only')}
      {at === row.key && <span aria-hidden="true">↵</span>}
    </button>
  );

  const rowClass = (key: string) =>
    `group flex min-h-6 items-center gap-2 rounded px-2 ${
      at === key ? 'bg-accent-10 shadow-[inset_2px_0_var(--cc-accent)]' : 'hover:bg-accent-10'
    }`;

  return (
    <div className="dw-lines-menu flex min-h-0 flex-col" onKeyDown={onKeyDown}>
      <div className="shrink-0 px-1 pb-1 pt-0.5">
        <input
          ref={searchRef}
          type="text"
          role="combobox"
          aria-expanded
          aria-haspopup="tree"
          aria-controls={treeId}
          aria-autocomplete="list"
          aria-activedescendant={at === null ? undefined : optionId(at)}
          value={query}
          onChange={(e) => onSearch(e.target.value)}
          placeholder={t(grouped ? 'dataToolbar.lines.searchSections' : 'dataToolbar.lines.search')}
          aria-label={t(grouped ? 'dataToolbar.lines.searchSections' : 'dataToolbar.lines.search')}
          className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
          data-testid="data-lines-search"
        />
      </div>
      {/* A press on a row leaves the keyboard in the search box. */}
      <div
        id={treeId}
        role="tree"
        aria-label={t('dataToolbar.lines.treeAria')}
        aria-multiselectable="true"
        className="flex min-h-0 flex-col"
        onMouseDown={(e) => e.preventDefault()}
        data-testid="data-lines-tree"
      >
        <div
          id={optionId(ALL)}
          role="treeitem"
          aria-level={1}
          aria-selected={at === ALL}
          aria-checked={scope === null ? 'true' : shownCount > 0 ? 'mixed' : 'false'}
          className={`${rowClass(ALL)} shrink-0 font-medium`}
          onMouseMove={(e) => pointTo(e, ALL)}
        >
          <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1">
            <Check
              state={scope === null ? 'on' : shownCount > 0 ? 'some' : 'off'}
              onChange={toggleAll}
              testId="data-lines-all"
            />
            <span className="flex-1">{t('dataToolbar.lines.all')}</span>
          </label>
          <span className="shrink-0 font-normal text-text-secondary tabular-nums" data-testid="data-lines-count">
            {t('dataToolbar.lines.count', { shown: shownCount, total })}
          </span>
        </div>
        <MenuDivider />
        <div ref={listRef} role="presentation" className="min-h-0 flex-1 overflow-auto">
          {rows.length === 0 && (
            <div className="px-2 py-1 text-text-secondary" role="status">
              {t(grouped ? 'dataToolbar.lines.noResultsSections' : 'dataToolbar.lines.noResults')}
            </div>
          )}
          {rows.map((row) => {
            if (row.kind === 'group') {
              const { group } = row;
              const name = names.group(group);
              const state = groupState(scope, group, shown ?? new Set());
              const part = group.section ? testIdPart(group.id) : 'unassigned';
              const lines = lineCountText(t, group.lineIds.length);
              const hits = hitsIn(name, query);
              return (
                <div
                  key={row.key}
                  id={optionId(row.key)}
                  role="treeitem"
                  aria-level={1}
                  aria-expanded={row.open}
                  aria-selected={at === row.key}
                  aria-checked={CHECKED[state]}
                  aria-label={`${name}, ${lines}`}
                  className={rowClass(row.key)}
                  onMouseMove={(e) => pointTo(e, row.key)}
                  data-testid={`data-lines-group-row-${part}`}
                >
                  <button
                    type="button"
                    tabIndex={-1}
                    className="-mx-1 flex h-5 w-5 shrink-0 items-center justify-center rounded text-text-secondary hover:text-text-primary disabled:opacity-0"
                    disabled={group.lineIds.length === 0}
                    aria-label={t(row.open ? 'caveSections.actions.collapse' : 'caveSections.actions.expand', { name })}
                    onClick={() => setGroupOpen(group, !row.open)}
                    data-testid={`data-lines-expand-${part}`}
                  >
                    {row.open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
                  </button>
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5" title={name}>
                    <Check state={state} onChange={() => toggle(row)} testId={`data-lines-group-${part}`} />
                    <SectionDot color={group.section?.color} />
                    {hits.length > 0 ? (
                      <FoundName name={name} hits={hits} testId={`data-lines-group-name-${part}`} />
                    ) : (
                      <MiddleEllipsis name={name} testId={`data-lines-group-name-${part}`} />
                    )}
                  </label>
                  <span className="shrink-0 text-text-secondary tabular-nums" data-testid={`data-lines-group-count-${part}`}>
                    {row.hits === null ? lines : t('dataToolbar.lines.hits', { count: row.hits, lines })}
                  </span>
                  {onlyButton(row, name, `data-lines-group-only-${part}`)}
                </div>
              );
            }
            const id = row.lineId;
            const name = names.line(id);
            const hits = hitsIn(name, query);
            const on = shown === null || shown.has(id);
            const color = ctx.linesById.get(id)?.color;
            return (
              <div
                key={row.key}
                id={optionId(row.key)}
                role="treeitem"
                aria-level={row.level}
                aria-selected={at === row.key}
                aria-checked={on}
                aria-label={name}
                className={`${rowClass(row.key)} ${row.level === 2 ? 'pl-12' : ''}`}
                onMouseMove={(e) => pointTo(e, row.key)}
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-0.5">
                  <Check state={on ? 'on' : 'off'} onChange={() => toggle(row)} testId={`data-lines-item-${testIdPart(id)}`} />
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} aria-hidden="true" />
                  {hits.length > 0 ? (
                    <FoundName name={name} hits={hits} testId={`data-lines-name-${testIdPart(id)}`} />
                  ) : (
                    <span className="truncate" title={name} data-testid={`data-lines-name-${testIdPart(id)}`}>
                      {elideMiddle(name, PICKER_NAME_MAX)}
                    </span>
                  )}
                </label>
                {onlyButton(row, name, `data-lines-only-${testIdPart(id)}`)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** A name the search matched: in full, on two lines if need be, so what it
 *  matched is never in the part left out. */
function FoundName({ name, hits, testId }: { name: string; hits: readonly [number, number][]; testId: string }) {
  return (
    <span className="min-w-0 break-words" title={name} data-testid={testId}>
      <MarkedText text={name} marks={{ ranges: hits }} />
    </span>
  );
}

const CHECKED = { on: 'true', some: 'mixed', off: 'false' } as const;

/** A row's checkbox. The row itself carries the state for assistive tech; the
 *  box is for the pointer, out of the tab order. */
function Check({ state, onChange, testId }: { state: 'on' | 'some' | 'off'; onChange: () => void; testId: string }) {
  return (
    <input
      type="checkbox"
      tabIndex={-1}
      ref={(el) => {
        if (el) el.indeterminate = state === 'some';
      }}
      checked={state === 'on'}
      onChange={onChange}
      data-testid={testId}
    />
  );
}

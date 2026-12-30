import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAnchoredFixedMenu } from '../../hooks/useAnchoredFixedMenu';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { formatNumber } from '../../i18n/format';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { getNextLineColor } from '../../utils/colors';
import { setSource } from '../../utils/telemetry';
import { createNamedSection, startNewSection } from '../common/caveSectionMenuItems';
import { CheckIcon, ChevronDownIcon, PlusIcon } from '../common/icons';
import { sectionNameProblem, sectionNameProblemMessage } from '../SingleSystemView/sectionsTree';
import { SectionDot } from './SectionDot';
import { useDataWorkspaceStore } from './store';
import type { DataModelCtx } from './types';
import { SearchIcon } from './toolbar/toolbarIcons';

interface Props {
  ctx: DataModelCtx;
  lineId: number;
  lineName: string;
}

export function LineSectionTag({ ctx, lineId, lineName }: Props) {
  const { t } = useTranslation();
  // In the store, so the line's right-click menu can open it too.
  const open = useDataWorkspaceStore((s) => s.sectionMenu?.lineId === lineId);
  const setOpen = useCallback(
    (on: boolean) => useDataWorkspaceStore.getState().setSectionMenu(on ? { lineId } : null),
    [lineId],
  );
  const trigger = useRef<HTMLButtonElement>(null);
  const id = ctx.project.lines.find((line) => line.id === lineId)?.cave_section_id ?? null;
  const current = ctx.project.cave_sections?.find((section) => section.id === id);
  const name = current?.name ?? t(ctx.editingBlocked ? 'caveSections.unassigned' : 'dataWorkspace.section.assign');
  const label = t('dataWorkspace.section.forLine', { line: lineName });
  useEffect(() => {
    if (ctx.editingBlocked && open) setOpen(false);
  }, [ctx.editingBlocked, open, setOpen]);

  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-testid={`data-line-section-${lineId}`}
        className={`dw-section-tag ml-auto inline-flex h-[22px] max-w-[32%] shrink-0 items-center gap-1.5 rounded-[5px] border px-2 text-xs focus-visible:outline-accent disabled:opacity-70 ${open
          ? 'border-accent bg-accent-10 font-medium text-text-primary'
          : 'text-text-secondary enabled:hover:bg-accent-10 enabled:hover:text-text-primary enabled:hover:border-border ' + (current ? 'border-transparent' : 'border-dashed border-border')}`}
        aria-label={`${label} - ${name}`}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={`${label} - ${name}`}
        disabled={ctx.editingBlocked}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // After a pick, focus returns here. Let application shortcuts
          // reach the window, while keeping grid edits off the selected cell.
          if ((e.ctrlKey || e.metaKey) && ['z', 'y', 's', 'f'].includes(e.key.toLowerCase())) return;
          e.stopPropagation();
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); }
        }}
      >
        {current ? <SectionDot color={current.color} /> : !ctx.editingBlocked && <PlusIcon size={13} />}
        <span className="truncate">{name}</span>
        {open && <ChevronDownIcon size={12} />}
      </button>
      {open && !ctx.editingBlocked && (
        <SectionMenu ctx={ctx} lineId={lineId} current={id} label={label} trigger={trigger} close={() => setOpen(false)} />
      )}
    </>
  );
}

interface MenuProps extends Pick<Props, 'ctx' | 'lineId'> {
  current: number | null;
  label: string;
  trigger: RefObject<HTMLButtonElement>;
  close: () => void;
}

function SectionMenu({ ctx, lineId, current, label, trigger, close }: MenuProps) {
  const { t } = useTranslation();
  const menu = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState<number | null>(null);
  const name = query.trim();
  const sections = ctx.project.cave_sections ?? [];
  const counts = useMemo(() => {
    const totals = new Map<number | null, number>();
    for (const line of ctx.project.lines) {
      const id = line.cave_section_id ?? null;
      totals.set(id, (totals.get(id) ?? 0) + 1);
    }
    return totals;
  }, [ctx.project.lines]);
  const filter = name.toLocaleLowerCase();
  const options = [...sections, { id: null, color: undefined, name: t('caveSections.unassigned') }]
    .filter((s) => s.name.toLocaleLowerCase().includes(filter));
  const problem = name ? sectionNameProblem(query, sections, null) : null;
  const canCreate = !problem;
  const size = options.length + Number(canCreate);
  const active = cursor !== null && cursor < size ? cursor : 0;
  const style = useAnchoredFixedMenu(true, trigger, menu, {
    align: 'right', gap: 4, width: 244, maxHeightCap: 350, scrollRef: list, remeasureKey: query,
  });
  useDismissableLayer({ open: true, onDismiss: close, contains: [trigger, menu], exclusive: true, trigger });

  // The row went from under the open menu (a find hid it, the table emptied): it
  // must not open again with the row. Asked a moment later, as StrictMode takes
  // the menu down and puts it back at once.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        const { sectionMenu, setSectionMenu } = useDataWorkspaceStore.getState();
        if (!mounted.current && sectionMenu?.lineId === lineId) setSectionMenu(null);
      });
    };
  }, [lineId]);
  useEffect(() => {
    if (style.visibility === 'visible') input.current?.focus({ preventScroll: true });
  }, [style.visibility]);
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, query]);

  const finish = () => {
    const back = useDataWorkspaceStore.getState().sectionMenu?.toGrid
      ? trigger.current?.closest<HTMLElement>('[role="grid"]')
      : trigger.current;
    close();
    back?.focus({ preventScroll: true });
  };
  const pick = (index: number) => {
    if (isEditingBlockedNow()) return close();
    const option = options[index];
    if (!option && (!canCreate || index !== options.length)) return;
    finish();
    if (option) {
      if (option.id === current) return;
      setSource('data-table');
      void useProjectStore.getState().moveLinesToCaveSection([lineId], option.id);
    } else if (name) {
      setSource('data-table');
      const color = getNextLineColor(sections.map((s) => s.color), useUIStore.getState().resolvedTheme);
      void createNamedSection(name, color, [lineId]);
    } else {
      startNewSection([lineId]);
    }
  };
  const optionId = (i: number) => `${listId}-${i}`;
  return createPortal(
    <div
      ref={menu}
      data-dropdown-open
      data-data-workspace-portal
      data-testid="data-section-menu"
      style={style}
      className="dw-section-menu flex flex-col overflow-hidden rounded-md border border-border bg-panel text-xs text-text-primary shadow-xl"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Tab') { finish(); return; }
        if (e.key === 'Escape') finish();
        else if (e.key === 'Enter') pick(active);
        else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          if (size) setCursor((active + (e.key === 'ArrowUp' ? -1 : 1) + size) % size);
        } else return;
        e.preventDefault();
      }}
    >
      <div className="flex shrink-0 items-center gap-2 border-b border-border bg-background px-2.5 py-2 text-text-secondary">
        <SearchIcon size={14} />
        <input
          ref={input}
          data-testid="data-section-search"
          className="min-w-0 flex-1 border-0 bg-transparent p-0 text-xs text-text-primary"
          role="combobox"
          aria-label={label}
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={size ? optionId(active) : undefined}
          placeholder={t('dataWorkspace.section.search')}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setCursor(null); }}
        />
        <kbd>Esc</kbd>
      </div>
      <div className="flex shrink-0 justify-between gap-2 px-2.5 pt-1.5 text-[10px] uppercase tracking-wide text-text-secondary">
        <span className="truncate" title={label}>{label}</span>
        <span className="shrink-0">{t('dataWorkspace.section.options', { count: options.length })}</span>
      </div>
      <div id={listId} role="listbox" aria-label={label} className="flex min-h-0 flex-col">
        <div ref={list} role="presentation" className="overflow-auto p-1.5">
          {options.map((s, i) => {
            const count = counts.get(s.id) ?? 0;
            return (
              <div
                key={s.id ?? 'none'}
                id={optionId(i)}
                data-testid={`data-section-option-${s.id ?? 'none'}`}
                role="option"
                aria-selected={current === s.id}
                title={s.name}
                className={`flex h-8 cursor-pointer items-center gap-2 rounded px-2 ${active === i ? 'bg-accent-10 shadow-[inset_2px_0_var(--cc-accent)]' : ''}`}
                onMouseMove={() => setCursor(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(i)}
              >
                <SectionDot color={s.color} />
                <span className="truncate">{s.name}</span>
                <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] text-text-secondary">
                  {current === s.id || active !== i
                    ? t('dataWorkspace.status.lines', { count, countFormatted: formatNumber(count) })
                    : <span className="dw-section-move rounded-full px-1.5"
                        style={{ '--destination': s.color ?? 'var(--cc-text-secondary)' } as CSSProperties}>{t('dataWorkspace.section.move')}</span>}
                  {current === s.id ? <CheckIcon size={13} /> : active === i && <kbd>↵</kbd>}
                </span>
              </div>
            );
          })}
        </div>
        {canCreate && (
          <div
            role="option"
            aria-selected={false}
            id={optionId(options.length)}
            data-testid="data-section-create"
            className={`flex shrink-0 cursor-pointer items-center gap-1 border-t border-border px-2.5 py-2 text-accent ${active === options.length ? 'bg-accent-10' : 'bg-background'}`}
            onMouseMove={() => setCursor(options.length)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(options.length)}
          >
            <PlusIcon size={13} />
            <span className="truncate">{name ? t('dataWorkspace.section.createNamed', { name }) : t('dataWorkspace.section.create')}</span>
            <span className="ml-auto shrink-0 text-[11px] text-text-secondary"><kbd>↑↓</kbd> {t('dataWorkspace.section.pick')}</span>
          </div>
        )}
      </div>
      {problem && problem.kind !== 'taken' && <div role="alert" className="p-2 text-warning-text">{sectionNameProblemMessage(problem, t)}</div>}
    </div>,
    document.body,
  );
}

/**
 * Right-click menu on a Data grid column header: sort ascending / descending /
 * back to survey order, hide the column, filter by it (adds a condition the
 * toolbar then shows for editing), reset its width. Same look and dismissal as
 * the DataTable's header menu.
 *
 * A column shown only because the find revealed it (hidden, but holding a
 * match under the 'all' / 'custom' column scope) is already hidden, so "Hide"
 * would do nothing; it offers to narrow the search scope instead.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { useDataWorkspaceStore } from './store';
import type { DataColumnDef, DataColumnKey, FilterOp } from './types';

export interface HeaderMenuState {
  x: number;
  y: number;
  colKey: DataColumnKey;
}

/** The condition "Filter by this column" starts with. */
export function defaultFilterOp(def: Pick<DataColumnDef, 'valueType'>): FilterOp {
  if (def.valueType === 'number' || def.valueType === 'date') return 'gte';
  if (def.valueType === 'enum') return 'eq';
  return 'contains';
}

let conditionSeq = 0;

export function DataHeaderMenu({
  menu,
  def,
  onClose,
  anchorScope,
  revealed = false,
}: {
  menu: HeaderMenuState;
  def: DataColumnDef | undefined;
  onClose: () => void;
  anchorScope: RefObject<HTMLElement | null>;
  /** The column is hidden and shown only because the find revealed it. */
  revealed?: boolean;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ x: menu.x, y: menu.y });
  const sort = useDataWorkspaceStore((s) => s.sort);
  const widths = useDataWorkspaceStore((s) => s.columnWidths);
  const scope = useDataWorkspaceStore((s) => s.search.columnScope);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let { x, y } = menu;
    if (y + r.height > window.innerHeight) y = Math.max(4, y - r.height);
    if (x + r.width > window.innerWidth) x = Math.max(4, x - r.width);
    setPos({ x, y });
  }, [menu]);
  const close = useCallback(() => {
    // A pressed entry took the keyboard: it must not be lost with the menu.
    if (ref.current?.contains(document.activeElement)) {
      anchorScope.current?.querySelector<HTMLElement>('[role="grid"]')?.focus({ preventScroll: true });
    }
    onClose();
  }, [onClose, anchorScope]);
  useDismissableLayer({ open: true, onDismiss: close, contains: [ref], anchorScope, survivesUnrelatedScroll: true, exclusive: true });
  // The keyboard stays in the grid, where Escape gives a new shot up: the key is
  // taken before the grid sees it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [close]);

  const key = menu.colKey;
  const name = t(`dataWorkspace.columns.${key}`);
  const store = useDataWorkspaceStore.getState;
  const items: { id: string; label: string; onClick: () => void; disabled?: boolean; separatorBefore?: boolean; title?: string }[] = [];
  if (def?.sortable) {
    items.push(
      { id: 'sort-asc', label: t('dataWorkspace.headerMenu.sortAsc'), onClick: () => store().setSort({ colKey: key, dir: 'asc' }) },
      { id: 'sort-desc', label: t('dataWorkspace.headerMenu.sortDesc'), onClick: () => store().setSort({ colKey: key, dir: 'desc' }) },
      { id: 'sort-clear', label: t('dataWorkspace.headerMenu.clearSort'), onClick: () => store().setSort(null), disabled: sort === null },
    );
  }
  if (revealed && scope === 'custom') {
    items.push({
      id: 'hide-revealed',
      label: t('dataWorkspace.headerMenu.hideRevealedCustom', { name }),
      title: t('dataWorkspace.headerMenu.hideRevealedCustomTitle', { name }),
      separatorBefore: items.length > 0,
      onClick: () => {
        const columns = store().search.columns.filter((k) => k !== key);
        // An empty custom scope searches nothing: back to the visible columns.
        store().setSearch(columns.length > 0 ? { columns } : { columns, columnScope: 'visible' });
      },
    });
  } else if (revealed) {
    items.push({
      id: 'hide-revealed',
      label: t('dataWorkspace.headerMenu.hideRevealed'),
      title: t('dataWorkspace.headerMenu.hideRevealedTitle', { name }),
      separatorBefore: items.length > 0,
      onClick: () => store().setSearch({ columnScope: 'visible' }),
    });
  } else {
    items.push({
      id: 'hide',
      label: t('dataWorkspace.headerMenu.hide', { name }),
      // Hidden already, and shown only while a new shot needs it.
      disabled: store().hiddenColumns.includes(key),
      separatorBefore: items.length > 0,
      onClick: () => {
        const hidden = store().hiddenColumns;
        if (!hidden.includes(key)) store().setHiddenColumns([...hidden, key]);
      },
    });
  }
  if (def) {
    items.push({
      id: 'filter',
      label: t('dataWorkspace.headerMenu.filterBy'),
      onClick: () => store().addCondition({ id: `hdr-${Date.now().toString(36)}-${++conditionSeq}`, colKey: key, op: defaultFilterOp(def), value: '' }),
    });
  }
  items.push({
    id: 'reset-width',
    label: t('dataWorkspace.headerMenu.resetWidth'),
    disabled: widths[key] === undefined,
    onClick: () => {
      const next = { ...store().columnWidths };
      delete next[key];
      store().setColumnWidths(next);
    },
  });

  return (
    <div
      ref={ref}
      className="fixed z-50 w-52 rounded border border-border bg-panel p-1 text-xs shadow-lg"
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={(e) => e.stopPropagation()}
      data-dropdown-open
      role="menu"
      data-testid="data-header-menu"
    >
      {items.map((item) => (
        <div key={item.id}>
          {item.separatorBefore && <div className="my-1 h-px bg-border" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            title={item.title}
            className="block w-full rounded px-2 py-0.5 text-left hover:bg-accent-10 disabled:opacity-50 disabled:hover:bg-transparent"
            onClick={() => {
              item.onClick();
              close();
            }}
            data-testid={`data-header-menu-${item.id}`}
          >
            {item.label}
          </button>
        </div>
      ))}
    </div>
  );
}

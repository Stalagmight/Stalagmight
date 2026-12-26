/**
 * The grid's right-click menu.
 *
 * Split out of `SpreadsheetGrid` (#157-style): props in, JSX out, no state of
 * its own. The row entries appear only when the host supplied the matching
 * callback - that absence IS the read-only gate, so a host that withholds
 * `onInsertRows` gets no Insert entry rather than a dead one. Deleting rows
 * comes last, in the error colour.
 *
 * The menu holds the keyboard while it is open (arrows, Home / End, Escape, Tab
 * closes) and gives it back to the grid BEFORE an entry acts, so a dialog the
 * entry opens returns the focus there too.
 */
import { Fragment, useEffect, type KeyboardEvent, type MutableRefObject } from 'react';
import type { GridLabels } from './gridLabels';
import type { GridExtraMenuItem } from './types';
import { useCursorMenuPosition } from '../../../hooks/useCursorMenuPosition';

const ENTRY = '[role="menuitem"]:not(:disabled)';

export interface GridContextMenuProps {
  /** Viewport position of the click that opened it. */
  pos: { x: number; y: number };
  labels: GridLabels;
  /** Selection-shape suffix for Copy/Cut/Clear ('', ' 3 shots', ' 2 columns'). */
  shapeSuffix: string;
  /** Counted-row label for the insert/delete entries ('shot', '3 shots'). */
  rowsLabel: string;
  /** Selected row range, for the insert/delete callbacks. */
  fromRow: number;
  toRow: number;
  testIdPrefix: string;
  /** Offer the cell entries (copy to fill). Off on a group header: it has no cells. */
  cellActions: boolean;
  /** Opened with the keyboard: the first entry takes the focus. */
  openedByKey: boolean;
  /** Put the keyboard back in the grid. */
  refocusGrid: () => void;
  onCopy: () => void;
  onCut: () => void;
  onPaste: () => void;
  onClear: () => void;
  onFillDown: () => void;
  onInsertRows?: (beforeIndex: number, count: number) => void;
  deleteKeyRemovesRows?: boolean;
  onDeleteRows?: (fromRow: number, toRow: number) => boolean | void;
  /** Host entries: after the built-in ones, or before them (`first`). */
  extraItems: GridExtraMenuItem[];
  /** Close the menu; every entry calls this after acting. */
  onClose: () => void;
  menuRef: MutableRefObject<HTMLDivElement | null>;
}

export function GridContextMenu({
  pos,
  labels,
  shapeSuffix,
  rowsLabel,
  fromRow,
  toRow,
  testIdPrefix,
  cellActions,
  openedByKey,
  refocusGrid,
  onCopy,
  onCut,
  onPaste,
  onClear,
  onFillDown,
  onInsertRows,
  onDeleteRows,
  deleteKeyRemovesRows,
  extraItems,
  onClose,
  menuRef,
}: GridContextMenuProps) {
  const act = (fn: () => void) => () => {
    refocusGrid();
    onClose();
    fn();
  };
  const rowCount = toRow - fromRow + 1;
  const menuStyle = useCursorMenuPosition(pos, menuRef, {
    zIndex: 60,
    remeasureKey: `${Boolean(onInsertRows)}:${Boolean(onDeleteRows)}:${extraItems.length}`,
  });
  const visible = menuStyle.visibility === 'visible';
  useEffect(() => {
    if (!visible) return;
    const menu = menuRef.current;
    ((openedByKey ? menu?.querySelector<HTMLElement>(ENTRY) : null) ?? menu)?.focus({ preventScroll: true });
  }, [visible, openedByKey, menuRef]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // Nothing typed here is meant for the grid or a global shortcut.
    e.stopPropagation();
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      refocusGrid();
      onClose();
      return;
    }
    const entries = [...e.currentTarget.querySelectorAll<HTMLElement>(ENTRY)];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const to =
      e.key === 'ArrowDown' ? at + 1
      : e.key === 'ArrowUp' ? (at <= 0 ? entries.length - 1 : at - 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? entries.length - 1
      : null;
    if (to === null) return;
    e.preventDefault();
    const next = entries[to === entries.length ? 0 : to];
    next?.focus({ preventScroll: true });
    next?.scrollIntoView?.({ block: 'nearest' });
  };
  const hostItems = (items: GridExtraMenuItem[]) =>
    items.map((item, index) => (
      // Index-keyed: two host entries may share a label.
      <Fragment key={`${index}:${item.label}`}>
        {item.separatorBefore && index > 0 && <div className="sg-context-sep" />}
        <button
          type="button"
          role="menuitem"
          className={item.danger ? 'sg-context-danger' : undefined}
          data-testid={item.testId ?? `${testIdPrefix}-context-extra-${extraItems.indexOf(item)}`}
          disabled={item.disabled}
          aria-disabled={item.disabled || undefined}
          onClick={item.disabled ? undefined : act(item.onClick)}
        >
          {item.label}
          {item.shortcut && <span className="sg-shortcut">{item.shortcut}</span>}
        </button>
      </Fragment>
    ));
  const firstItems = extraItems.filter((item) => item.first);
  const lastItems = extraItems.filter((item) => !item.first);
  return (
    <div
      ref={menuRef}
      role="menu"
      tabIndex={-1}
      onKeyDown={onKeyDown}
      data-dropdown-open
      className="sg-context-menu overflow-y-auto"
      data-testid={`${testIdPrefix}-context-menu`}
      style={menuStyle}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {hostItems(firstItems)}
      {firstItems.length > 0 && (cellActions || lastItems.length > 0) && <div className="sg-context-sep" />}
      {cellActions && <>
      <button type="button" role="menuitem" data-testid={`${testIdPrefix}-context-copy`} onClick={act(onCopy)}>
        {labels.copy(shapeSuffix)}
        <span className="sg-shortcut">{labels.shortcutCopy}</span>
      </button>
      <button type="button" role="menuitem" data-testid={`${testIdPrefix}-context-cut`} onClick={act(onCut)}>
        {labels.cut(shapeSuffix)}
        <span className="sg-shortcut">{labels.shortcutCut}</span>
      </button>
      <button type="button" role="menuitem" data-testid={`${testIdPrefix}-context-paste`} onClick={act(onPaste)}>
        {labels.paste}
        <span className="sg-shortcut">{labels.shortcutPaste}</span>
      </button>
      {onInsertRows && <div className="sg-context-sep" />}
      {onInsertRows && (
        <button
          type="button"
          role="menuitem"
          data-testid={`${testIdPrefix}-context-insert-above`}
          onClick={act(() => onInsertRows(fromRow, rowCount))}
        >
          {labels.insertAbove(rowsLabel)}
        </button>
      )}
      {onInsertRows && (
        <button
          type="button"
          role="menuitem"
          data-testid={`${testIdPrefix}-context-insert-below`}
          onClick={act(() => onInsertRows(toRow + 1, rowCount))}
        >
          {labels.insertBelow(rowsLabel)}
        </button>
      )}
      <div className="sg-context-sep" />
      <button type="button" role="menuitem" data-testid={`${testIdPrefix}-context-clear`} onClick={act(onClear)}>
        {labels.clear(shapeSuffix)}
        {!deleteKeyRemovesRows && <span className="sg-shortcut">{labels.shortcutClear}</span>}
      </button>
      <button
        type="button"
        role="menuitem"
        data-testid={`${testIdPrefix}-context-fill-down`}
        onClick={act(onFillDown)}
      >
        {labels.fillDown}
        <span className="sg-shortcut">{labels.shortcutFillDown}</span>
      </button>
      </>}
      {cellActions && lastItems.length > 0 && <div className="sg-context-sep" />}
      {hostItems(lastItems)}
      {onDeleteRows && (
        <>
          <div className="sg-context-sep" />
          <button
            type="button"
            role="menuitem"
            className="sg-context-danger"
            data-testid={`${testIdPrefix}-context-delete-rows`}
            onClick={act(() => onDeleteRows(fromRow, toRow))}
          >
            {labels.deleteRows(rowsLabel)}
            {deleteKeyRemovesRows && <span className="sg-shortcut">{labels.shortcutClear}</span>}
          </button>
        </>
      )}
    </div>
  );
}

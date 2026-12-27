/**
 * The grid's right-click menu.
 *
 * Split out of `SpreadsheetGrid` (#157-style): props in, JSX out, no state of
 * its own. The row entries appear only when the host supplied the matching
 * callback, so a host that withholds `onInsertRows` gets no Insert entry
 * rather than a dead one; a delete the host refuses for these rows stays in
 * the menu, off, with its reason.
 */
import { Fragment, type MutableRefObject } from 'react';
import type { GridLabels } from './gridLabels';
import type { GridExtraMenuItem } from './types';
import { useCursorMenuPosition } from '../../../hooks/useCursorMenuPosition';

export interface GridContextMenuProps {
  /** Viewport position of the click that opened it. */
  pos: { x: number; y: number };
  labels: GridLabels;
  /** Selection-shape suffix for Copy/Cut ('', ' 3 shots', ' 2 columns'). */
  shapeSuffix: string;
  /** Counted-row label for the insert entries ('shot', '3 shots'). */
  rowsLabel: string;
  /** Selected row range, for the insert callback. */
  fromRow: number;
  toRow: number;
  testIdPrefix: string;
  onCopy: () => void;
  onCut: () => void;
  onPaste: () => void;
  /** Clearing the selected values; `refusal` says why it would do nothing. */
  clear: { label: string; refusal?: string | undefined; run: () => void };
  /** Deleting the selected rows, when the host deletes rows. */
  rowDelete: { label: string; refusal?: string | undefined; run: () => void } | null;
  /** Which of the two the Delete key runs (`deleteActionFor`): it comes first
   *  and carries the shortcut. */
  deleteAction: 'rows' | 'cells';
  onFillDown: () => void;
  onInsertRows?: (beforeIndex: number, count: number) => void;
  /** Host entries appended after the built-in ones. */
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
  onCopy,
  onCut,
  onPaste,
  clear,
  rowDelete,
  deleteAction,
  onFillDown,
  onInsertRows,
  extraItems,
  onClose,
  menuRef,
}: GridContextMenuProps) {
  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };
  const rowCount = toRow - fromRow + 1;
  const menuStyle = useCursorMenuPosition(pos, menuRef, {
    zIndex: 60,
    remeasureKey: `${Boolean(onInsertRows)}:${Boolean(rowDelete)}:${extraItems.length}`,
  });
  // An entry that is off says why under its name and does nothing on a click;
  // aria-disabled rather than disabled, so it can still be reached and read.
  const removal = (entry: NonNullable<GridContextMenuProps['rowDelete']>, action: 'rows' | 'cells', testId: string) => (
    <button
      key={action}
      type="button"
      data-testid={`${testIdPrefix}-context-${testId}`}
      aria-disabled={entry.refusal !== undefined || undefined}
      onClick={entry.refusal === undefined ? act(entry.run) : undefined}
    >
      <span className="sg-context-label">
        <span>{entry.label}</span>
        {entry.refusal !== undefined && (
          <span className="sg-context-reason" data-testid={`${testIdPrefix}-context-${testId}-reason`}>
            {entry.refusal}
          </span>
        )}
      </span>
      {entry.refusal === undefined && deleteAction === action && <span className="sg-shortcut">{labels.shortcutClear}</span>}
    </button>
  );
  const removals = [removal(clear, 'cells', 'clear')];
  if (rowDelete) removals[deleteAction === 'rows' ? 'unshift' : 'push'](removal(rowDelete, 'rows', 'delete-rows'));
  return (
    <div
      ref={menuRef}
      data-dropdown-open
      className="sg-context-menu overflow-y-auto"
      data-testid={`${testIdPrefix}-context-menu`}
      style={menuStyle}
      // The press never takes the focus from the grid: the menu goes away with
      // it, and the keyboard, or a dialog that hands the focus back, needs it.
      onMouseDown={(e) => {
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <button type="button" data-testid={`${testIdPrefix}-context-copy`} onClick={act(onCopy)}>
        {labels.copy(shapeSuffix)}
        <span className="sg-shortcut">{labels.shortcutCopy}</span>
      </button>
      <button type="button" data-testid={`${testIdPrefix}-context-cut`} onClick={act(onCut)}>
        {labels.cut(shapeSuffix)}
        <span className="sg-shortcut">{labels.shortcutCut}</span>
      </button>
      <button type="button" data-testid={`${testIdPrefix}-context-paste`} onClick={act(onPaste)}>
        {labels.paste}
        <span className="sg-shortcut">{labels.shortcutPaste}</span>
      </button>
      {onInsertRows && <div className="sg-context-sep" />}
      {onInsertRows && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-context-insert-above`}
          onClick={act(() => onInsertRows(fromRow, rowCount))}
        >
          {labels.insertAbove(rowsLabel)}
        </button>
      )}
      {onInsertRows && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-context-insert-below`}
          onClick={act(() => onInsertRows(toRow + 1, rowCount))}
        >
          {labels.insertBelow(rowsLabel)}
        </button>
      )}
      <div className="sg-context-sep" />
      {removals}
      <div className="sg-context-sep" />
      <button
        type="button"
        data-testid={`${testIdPrefix}-context-fill-down`}
        onClick={act(onFillDown)}
      >
        {labels.fillDown}
        <span className="sg-shortcut">{labels.shortcutFillDown}</span>
      </button>
      {extraItems.length > 0 && <div className="sg-context-sep" />}
      {extraItems.map((item, index) => (
        // Index-keyed: two host entries may share a label.
        <Fragment key={`${index}:${item.label}`}>
          {item.separatorBefore && index > 0 && <div className="sg-context-sep" />}
          <button
            type="button"
            data-testid={item.testId ?? `${testIdPrefix}-context-extra-${index}`}
            disabled={item.disabled}
            aria-disabled={item.disabled || undefined}
            onClick={item.disabled ? undefined : act(item.onClick)}
          >
            {item.label}
          </button>
        </Fragment>
      ))}
    </div>
  );
}

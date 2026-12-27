import type { KeyboardEvent } from 'react';
import type { DataColumnKey, DataGridRow } from './types';
import { PASTE_MODES, type PasteMode } from './model/stagedPaste';
import type { StagedPasteControl } from './useStagedPaste';

/** The mode of a digit key, also where the digits need Shift (AZERTY). */
export function modeOfKey(event: { key: string; code: string }): PasteMode | undefined {
  const digit = /^[0-9]$/.test(event.key) ? event.key : /^Digit([0-9])$/.exec(event.code)?.[1];
  return PASTE_MODES[Number(digit) - 1];
}

/** Ctrl / Cmd keys that would write on the table's rows. */
const WRITING = new Set(['x', 'd', 'r']);

/**
 * The table's keys while a paste is staged, before the grid sees them: 1, 2, 3
 * choose, Escape cancels. Enter (apply, or on to the next cell to fix), moving,
 * copying and pasting stay the grid's. A digit typed on a cell of a new
 * row is a reading, not a choice; an existing row's staged cell is corrected
 * with F2 or a double-click. Anything else that would write, or reach a shortcut
 * of the app, stops here.
 */
export function onStagedPasteKey(
  event: KeyboardEvent<HTMLElement>,
  control: StagedPasteControl,
  activeRow: DataGridRow | undefined,
): void {
  // The open cell editor has its own Enter, Tab and Escape.
  if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) return;
  const { key } = event;
  const take = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  if (event.ctrlKey || event.metaKey) {
    if (WRITING.has(key.toLowerCase())) take();
    return;
  }
  if (event.altKey) return;
  if (key === 'Escape') {
    take();
    control.cancel();
    return;
  }
  const colKey = control.active.current?.colKey as DataColumnKey | undefined;
  const onDraft = activeRow?.kind === 'append' && colKey !== undefined && control.canType(activeRow, colKey);
  if (key === 'Delete' || key === 'Backspace') {
    take();
    if (onDraft) control.type([{ rowKey: activeRow.key, colKey, value: undefined }]);
    return;
  }
  if (key.length !== 1 || onDraft) return;
  take();
  const mode = modeOfKey(event);
  if (mode) control.choose(mode);
}

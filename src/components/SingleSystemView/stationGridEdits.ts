/**
 * The data table's stations grid edits (RS 5.4, review finding ui-2). Only
 * the Name and the Comment are editable, and set_station_name /
 * set_station_comment change the identity a slot SHOWS, on every line it is
 * shown on. A cell on a foreign slot or a loop end therefore says whose
 * station it is first (the `shown-identity-edit` prompt).
 *
 * The grid hands one paste, fill or range clear over as one batch. Every
 * edit of a batch that needs the prompt is listed in ONE prompt, and the
 * native edits of the same batch wait for its answer, so a paste is applied
 * whole or dropped whole: before, each such cell opened the prompt on its
 * own (one dialog at a time, so only the last survived) while the native
 * cells were sent at once. A lone edit keeps the single-station prompt, with
 * its Detach and Remove the closure ways back.
 */
import type { CellEdit } from '../common/SpreadsheetGrid/types';
import type { Station, StationRef } from '../../types/project';
import type { BatchCommand, CommandResult } from '../../types/commands';
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { askShownIdentity } from '../Dialogs/askShownIdentity';
import { editNeedsOwnerPrompt } from '../Dialogs/ShownIdentityPrompt';
import { stationRenameToSend } from './dataTableStationColumns';

/** One station edit the grid would send. */
export interface StationGridEdit {
  stationRef: StationRef;
  kind: 'name' | 'comment';
  /** The new name (never empty), or the comment (null clears it). */
  value: string | null;
  /** The slot is foreign or a loop end: the prompt must say whose it is. */
  ask: boolean;
}

/** The edits of one grid commit, in the grid's order, without the no-ops (a
 *  name that is empty or unchanged; a comment unchanged on a slot that would
 *  ask). Rows are indices into `rows`. */
export function planStationGridEdits(edits: readonly CellEdit[], rows: readonly Station[]): StationGridEdit[] {
  const planned: StationGridEdit[] = [];
  for (const edit of edits) {
    const station = rows[edit.row];
    if (!station) continue;
    const ask = editNeedsOwnerPrompt(station.shown);
    if (edit.colKey === 'name') {
      const name = stationRenameToSend(edit.value, station);
      if (name !== null) planned.push({ stationRef: station.station_ref, kind: 'name', value: name, ask });
    } else if (edit.colKey === 'comment') {
      const comment = typeof edit.value === 'string' && edit.value.trim() !== '' ? edit.value : null;
      if (ask && comment === (station.comment ?? null)) continue;
      planned.push({ stationRef: station.station_ref, kind: 'comment', value: comment, ask });
    }
  }
  return planned;
}

export interface StationEditActions {
  setStationName: (ref: StationRef, name: string) => Promise<CommandResult>;
  updateStationComment: (ref: StationRef, comment: string | null) => Promise<CommandResult>;
  executeBatch: (commands: BatchCommand[]) => Promise<CommandResult>;
}

/** Send `edits` as one undo step, written whole or not at all: a lone edit as
 *  its own command, so the history names it, more as one batch. */
async function sendStationGridEdits(edits: readonly StationGridEdit[], actions: StationEditActions): Promise<boolean> {
  const [only] = edits;
  const lone = edits.length === 1 && only;
  const result = await (lone
    ? only.kind === 'name'
      ? actions.setStationName(only.stationRef, only.value ?? '')
      : actions.updateStationComment(only.stationRef, only.value)
    : actions.executeBatch(
        edits.map((e): BatchCommand =>
          e.kind === 'name'
            ? { type: 'set_station_name', station_ref: e.stationRef, name: e.value ?? '' }
            : { type: 'set_station_comment', station_ref: e.stationRef, comment: e.value },
        ),
      ));
  return result.success;
}

/**
 * Commit `edits` (one grid commit): at once when none needs the prompt;
 * else through the prompt, one for a lone edit (`stationRef`, `kind`,
 * `value`) and one listing every station for a batch (`edits`). `asked` lets
 * the grid keep its cursor on the edited cell while the prompt is open (RS-FX8,
 * N6); `written` settles once the edits are in, or were refused or cancelled.
 * Null when there is nothing to send.
 */
export function commitStationGridEdits(
  edits: readonly StationGridEdit[],
  actions: StationEditActions,
): { asked: boolean; written: Promise<boolean> } | null {
  const [only] = edits;
  if (!only) return null;
  if (!edits.some((e) => e.ask)) return { asked: false, written: sendStationGridEdits(edits, actions) };
  const answer = askShownIdentity(
    edits.length === 1 ? { stationRef: only.stationRef, kind: only.kind, value: only.value } : { edits: [...edits] },
  );
  return { asked: true, written: answer.then((go) => go && !isEditingBlockedNow() && sendStationGridEdits(edits, actions)) };
}

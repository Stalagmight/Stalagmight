/**
 * Typing new shots in the Data grid: which keys open, save and give up a draft
 * row (`draftActions.ts`), and how Enter runs through the stored ones.
 *
 * - Enter goes down the column to the next row that takes it and, in survey
 *   order, never into the next line. After an edit on the line's last shot it
 *   opens the next new shot.
 * - In a draft, Enter saves once the required fields are filled; until then it
 *   goes to the first empty one. On a row with nothing typed it ends the entry.
 * - Insert (or Alt+Down) opens a new shot after the active one, Alt+Up before
 *   it. In a filled draft it saves that one first.
 * - Escape gives the draft up. A blank one goes away by itself when left.
 */
import { useCallback, useEffect, useMemo, useRef, type KeyboardEvent, type RefObject } from 'react';
import { isEditingBlockedNow, notifyIfEditingBlocked } from '../../hooks/useEditingBlocked';
import type { CellEdit, GridEnter, GridEntryFlow } from '../common/SpreadsheetGrid/types';
import { addShotsAtEnd, closeBlankDrafts, discardDraft, editDraftCells, finishDraft, openDraft } from './draftActions';
import { isBlank } from './model/drafts';
import type { DataModel } from './DataModelContext';
import { useDataWorkspaceStore } from './store';
import type { DataColumnKey, DataGridRow, DataRow, DataView } from './types';

export interface DraftEntry {
  flow: GridEntryFlow<DataGridRow>;
  /** A new shot beside a row: after or before a shot, at a station, or at the
   *  end of a line (its header). */
  insert: (row: DataRow, where: 'before' | 'after') => void;
  /** Typed, pasted or cleared draft cells; returns the edits of stored rows. */
  takeEdits: (edits: CellEdit[]) => CellEdit[];
  onClearMissing: (rowIndex: number, colKey: string) => void;
  /** Both on the grid's wrapper. */
  onKeyDownCapture: (e: KeyboardEvent<HTMLElement>) => void;
  onKeyDown: (e: KeyboardEvent<HTMLElement>) => void;
}

/** Keys further apart than this are not one value being typed. */
const TYPING_PAUSE_MS = 1500;
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);

export function useDraftEntry(
  model: DataModel,
  view: DataView,
  container: RefObject<HTMLElement | null>,
  /** The column the cursor is in, to come back to. */
  activeColumn: () => DataColumnKey | undefined,
): DraftEntry {
  const { ctx } = model;
  const { rows, surveyOrder } = view;

  const insert = useCallback(
    (row: DataRow, where: 'before' | 'after') => {
      if (row.kind === 'draft') return finishDraft(ctx, row.key, true);
      if (notifyIfEditingBlocked()) return;
      const { lineId } = row;
      const line = ctx.linesById.get(lineId);
      if (!line) return;
      const colKey = activeColumn();
      const origin = { rowKey: row.key, ...(colKey ? { colKey } : {}) };
      // The number of the line's shots that come before the new one.
      const index =
        row.kind === 'line' ? line.shotCount : row.kind === 'station' ? row.stationIndex : row.shotIndex + (where === 'after' ? 1 : 0);
      if (index >= line.shotCount) return addShotsAtEnd(lineId, origin);
      if (index === 0) return openDraft(lineId, { kind: 'start' }, origin);
      const id = (i: number) => ctx.data.shotIds[line.shotOffset + i]!;
      openDraft(lineId, { kind: 'between', after: id(index - 1), before: id(index) }, origin);
    },
    [ctx, activeColumn],
  );

  const onEnter = useCallback(
    ({ rowIndex, edited, back, end }: GridEnter): boolean => {
      const row = rows[rowIndex];
      if (!row || back) return false;
      if (row.kind === 'draft') {
        finishDraft(ctx, row.key);
        return true;
      }
      const lastShot = row.kind === 'shot' && row.shotIndex === (ctx.linesById.get(row.lineId)?.shotCount ?? 0) - 1;
      if (!end || !edited || !lastShot || !surveyOrder || isEditingBlockedNow()) return false;
      addShotsAtEnd(row.lineId, { rowKey: row.key, colKey: 'length' });
      return true;
    },
    [rows, ctx, surveyOrder],
  );

  const flow = useMemo<GridEntryFlow<DataGridRow>>(
    () => ({
      continues: (from, to) => !surveyOrder || from.lineId === to.lineId,
      isUnsaved: (row) => row.kind === 'draft',
      onEnter,
      onInsert: (rowIndex, where) => {
        const row = rows[rowIndex];
        if (row) insert(row, where);
      },
    }),
    [surveyOrder, onEnter, rows, insert],
  );

  const takeEdits = useCallback(
    (edits: CellEdit[]) => {
      const byDraft = new Map<string, { colKey: DataColumnKey; value: unknown }[]>();
      const stored = edits.filter((e) => {
        const row = rows[e.row];
        if (row?.kind !== 'draft') return true;
        const cells = byDraft.get(row.key) ?? [];
        cells.push({ colKey: e.colKey as DataColumnKey, value: e.value });
        byDraft.set(row.key, cells);
        return false;
      });
      for (const [key, cells] of byDraft) editDraftCells(key, cells);
      return stored;
    },
    [rows],
  );
  const onClearMissing = useCallback(
    (row: number, colKey: string) => void takeEdits([{ row, colKey, value: undefined }]),
    [takeEdits],
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      // The grid consumes an Escape that closes an editor or drops a copy.
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const { activeRowKey, drafts } = useDataWorkspaceStore.getState();
      if (!drafts.some((d) => d.key === activeRowKey && !d.saving)) return;
      e.preventDefault();
      e.stopPropagation();
      discardDraft(activeRowKey!);
    },
    [],
  );

  // A row being saved takes no typing. The value is then refused whole: the shot
  // is stored between two of its digits, and the rest would replace what was saved.
  const refusedAt = useRef<number | null>(null);
  const onKeyDownCapture = useCallback((e: KeyboardEvent<HTMLElement>) => {
    if (e.ctrlKey || e.metaKey || MODIFIERS.has(e.key)) return;
    const { activeRowKey, drafts } = useDataWorkspaceStore.getState();
    const types = e.key.length === 1 || e.key === 'Backspace';
    const goesOn = refusedAt.current !== null && e.timeStamp - refusedAt.current < TYPING_PAUSE_MS;
    if (!types || !(goesOn || drafts.some((d) => d.key === activeRowKey && d.saving))) {
      refusedAt.current = null;
      return;
    }
    refusedAt.current = e.timeStamp;
    e.preventDefault();
    e.stopPropagation();
  }, []);

  // A row nothing was typed in goes when the cursor leaves it. After a click it
  // waits: the rows move, and a second click of a double click would land on
  // another one.
  const pressed = useRef(false);
  useEffect(() => {
    const down = () => {
      pressed.current = true;
      refusedAt.current = null;
    };
    const key = () => void (pressed.current = false);
    window.addEventListener('mousedown', down, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('mousedown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  }, []);
  const activeRowKey = useDataWorkspaceStore((s) => s.activeRowKey);
  const left = useDataWorkspaceStore((s) => s.drafts.some((d) => d.key !== s.activeRowKey && !d.saving && isBlank(d)));
  useEffect(() => {
    if (!left) return undefined;
    let timer: ReturnType<typeof setTimeout>;
    const close = () => {
      if (container.current?.querySelector('textarea')) timer = setTimeout(close, 250);
      else closeBlankDrafts(activeRowKey);
    };
    timer = setTimeout(close, pressed.current ? 450 : 0);
    return () => clearTimeout(timer);
  }, [left, activeRowKey, container]);
  useEffect(() => () => closeBlankDrafts(null), []);

  return useMemo(
    () => ({ flow, insert, takeEdits, onClearMissing, onKeyDownCapture, onKeyDown }),
    [flow, insert, takeEdits, onClearMissing, onKeyDownCapture, onKeyDown],
  );
}

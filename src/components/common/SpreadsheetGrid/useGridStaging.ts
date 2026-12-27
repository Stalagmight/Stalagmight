/**
 * The grid's side of a {@link GridStaging}: keeping the selection on the same
 * cells while the host's temporary rows come and go, and scrolling to what the
 * staging is about.
 */
import { useImperativeHandle, useEffect, useLayoutEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { ROW_HEIGHT, type CellCoord, type GridSelection, type GridStaging, type InsertedRows } from './types';

/** Where a row sits after the inserted rows change. A row that was itself
 *  inserted and is gone falls back to their `home`. */
export function shiftRow(row: number, before: InsertedRows | null, after: InsertedRows | null): number {
  let base = row;
  if (before && row >= before.at) {
    if (row < before.at + before.count) {
      const k = row - before.at;
      if (after && after.at === before.at && k < after.count) return row;
      base = before.home;
    } else base = row - before.count;
  }
  return after && base >= after.at ? base + after.count : base;
}

export function useGridStaging<Row>(
  staging: GridStaging<Row> | null | undefined,
  height: number,
  headerHeight: number,
  setSelection: Dispatch<SetStateAction<GridSelection>>,
  scrollRef: RefObject<HTMLDivElement | null>,
  commitEdit: (advance: null) => boolean,
  cancelEdit: () => void,
  editing: boolean,
): void {
  useImperativeHandle(staging?.commitEditor, () => () => commitEdit(null), [commitEdit]);
  // An editor on a cancelled preview must never commit to the live rows.
  const wasStaged = useRef(!!staging);
  useLayoutEffect(() => {
    if (wasStaged.current && !staging && editing) cancelEdit();
    wasStaged.current = !!staging;
  }, [staging, editing, cancelEdit]);

  const at = staging?.inserted?.at ?? -1;
  const count = staging?.inserted?.count ?? 0;
  const home = staging?.inserted?.home ?? 0;
  const before = useRef<InsertedRows | null>(null);
  // Layout, so a paste that drops the staging first reads the shifted selection.
  useLayoutEffect(() => {
    const prev = before.current;
    const next = at >= 0 ? { at, count, home } : null;
    before.current = next;
    if (prev?.at === next?.at && prev?.count === next?.count) return;
    const fix = (c: CellCoord): CellCoord => {
      const row = shiftRow(c.row, prev, next);
      return row === c.row ? c : { ...c, row };
    };
    setSelection((s) => {
      const moved = { anchor: fix(s.anchor), focus: fix(s.focus), active: fix(s.active) };
      return moved.anchor === s.anchor && moved.focus === s.focus && moved.active === s.active ? s : moved;
    });
  }, [at, count, home, setSelection]);

  // Again when the height changes: the host's bar above the grid takes some.
  // Measured here, not by the virtualizer, which learns of that a frame later.
  const nonce = staging?.reveal.nonce;
  const row = staging?.reveal.row;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || row === undefined) return;
    const below = headerHeight + (row + 1) * ROW_HEIGHT - el.clientHeight;
    if (below > el.scrollTop) el.scrollTop = below;
    else if (row * ROW_HEIGHT < el.scrollTop) el.scrollTop = row * ROW_HEIGHT;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per request
  }, [nonce, height]);
}

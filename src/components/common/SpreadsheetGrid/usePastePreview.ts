/**
 * The grid's side of a held paste (#917): which cell shows what, what is still
 * wrong, and every way to change, finish or drop it. The state itself is the
 * host's ({@link PastePreviewConfig}); this reads it against the rows on screen
 * on every render, so a frozen shot, a deleted row or a read-only view that
 * arrives while the preview is open is seen at once.
 *
 * The rules while it is open:
 *   - only the pasted cells can be edited, and an edit changes the preview;
 *     anything else that would write is refused with a hint on the strip;
 *   - sorting, filtering and hiding rows move the preview with its rows;
 *   - Undo steps back through the corrections and then drops the paste;
 *   - Paste writes everything as one host batch, or nothing.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import type { CellEdit, GridColumn } from './types';
import type { PasteTarget, Rect } from './gridGeometry';
import { isInRect } from './gridGeometry';
import {
  cutSourceEdits,
  formatEditValue,
  isNumberColumn,
  isProblem,
  judgeCell,
  pastedText,
  storedText,
  type CellVerdict,
  type JudgeDeps,
  type PasteInput,
  type PlannedCell,
} from './gridPastePlan';
import { applyHabit, habitOf, type PasteHabit } from './pasteHabits';
import {
  changePastePreview,
  openPastePreview,
  redoPastePreview,
  rowRef,
  undoPastePreview,
  type PasteOffer,
  type PastePreview,
  type PendingCell,
} from './pastePreview';

/** Hold a paste with a problem and show it in place (see the README). */
export interface PastePreviewConfig {
  /** The open preview, or null. Held by the host, so it outlives the grid. */
  value: PastePreview | null;
  onChange: (next: PastePreview | null) => void;
  /** Where the paste lands, in the host's words ("Main Line, 2 → 3 to 9 → 10"). */
  describe?: (fromRow: number, toRow: number) => ReactNode;
  /** Why nothing can be written right now (a read-only view), or null. A paste
   *  is then refused through {@link onBlocked}, and an open preview waits. */
  blocked?: string | null;
  onBlocked?: () => void;
  /** Index of the first row that is an invitation to add one (default: past the
   *  last row). From there on rows are remembered by place, not by key. */
  growFrom?: number;
  /** What a row is, for a grid whose `rowKey` says where it is: the held values
   *  follow their row when one is added or deleted above it. */
  rowId?: (rowIdx: number) => string | number;
}

/** What one pasted cell shows. */
export interface PreviewCellView {
  cell: PendingCell;
  state: CellVerdict['state'] | 'kept';
  text: string;
  /** The value as an editor shows it: the pasted text itself. */
  seed: string;
  reason: string | null;
  hint: string | null;
  /** An empty cell where a reading is required. */
  blank: boolean;
  value?: unknown;
}

export interface PreviewPos {
  row: number;
  colKey: string;
}

/** What the grid does for the preview; assigned by the grid on every render. */
export interface PreviewUi {
  goTo: (row: number, colKey: string, edit: boolean) => void;
  closeEditor: () => void;
  restore: (back: PastePreview['back']) => void;
  /** Select the pasted block and give the grid the keyboard. */
  landed: (block: Rect | null) => void;
  /** Write a finished paste. A promise resolves to whether it was written. */
  write: (edits: CellEdit[], missing: PreviewPos[]) => unknown;
  active: () => PreviewPos;
  editing: () => (PreviewPos & { draft: string; multiline: boolean }) | null;
}

interface Options<Row> {
  config: PastePreviewConfig | undefined;
  /** The rows on screen, the ones a paste would add included. */
  rows: readonly Row[];
  keyAt: (rowIdx: number) => string | number;
  growFrom: number;
  columnByKey: ReadonlyMap<string, GridColumn<Row>>;
  colKeys: readonly string[];
  judge: JudgeDeps<Row>;
  ui: RefObject<PreviewUi | null>;
}

const NONE: readonly never[] = [];
const NUDGE_MS = 2500;

export function usePastePreview<Row>(o: Options<Row>) {
  const { config, rows, growFrom, columnByKey, colKeys, judge, ui } = o;
  const value = config?.value ?? null;
  const blocked = config?.blocked ?? null;
  const open = value !== null;

  // Several changes can land in one event (a draft taken, then "all others").
  const latest = useRef({ value, config });
  latest.current = { value, config };
  // While the host writes the paste, what it is writing must not change.
  const busy = value?.writing === true;
  const writing = () => latest.current.value?.writing === true;
  const put = useCallback((next: PastePreview | null) => {
    latest.current.value = next;
    latest.current.config?.onChange(next);
  }, []);

  const keyAt = useRef(o.keyAt);
  keyAt.current = config?.rowId ?? o.keyAt;
  const refOf = useCallback((rowIdx: number) => rowRef(rowIdx, keyAt.current, growFrom), [growFrom]);
  const indexOf = useMemo(
    () => new Map(open ? rows.map((_, i) => [refOf(i), i] as const) : NONE),
    [open, rows, refOf],
  );

  // While nothing can be written every cell is locked, which says nothing about
  // the values: judge them as if editing were on, and let the strip say why.
  const deps = useMemo<JudgeDeps<Row>>(
    () => (blocked === null ? judge : { ...judge, editable: (_r, col) => !!(col.editable || col.isEditable) }),
    [judge, blocked],
  );

  const seen = useRef(new WeakMap<PendingCell, { row: Row; col: GridColumn<Row>; at: number; off: boolean; view: PreviewCellView }>());
  const state = useMemo(() => {
    const byRow = new Map<number, Map<string, PreviewCellView>>();
    const problems: PreviewPos[] = [];
    let count = 0;
    let writes = 0;
    let gone = 0;
    for (const cell of value?.cells ?? NONE) {
      const at = indexOf.get(cell.row);
      const row = at === undefined ? undefined : rows[at];
      const col = columnByKey.get(cell.colKey);
      if (at === undefined || row === undefined || !col) {
        if (!cell.kept) gone++;
        continue;
      }
      const off = blocked !== null;
      const hit = seen.current.get(cell);
      const view = hit && hit.row === row && hit.col === col && hit.at === at && hit.off === off ? hit.view : viewOf(cell, deps, col, row, at);
      seen.current.set(cell, { row, col, at, off, view });
      let line = byRow.get(at);
      if (!line) byRow.set(at, (line = new Map()));
      line.set(cell.colKey, view);
      // An empty clipboard cell that asks for nothing is no value either.
      if (view.state === 'kept' || (view.state === 'same' && view.seed.trim() === '')) continue;
      count++;
      if (view.state === 'ok') writes++;
      if (isProblem(view)) problems.push({ row: at, colKey: cell.colKey });
    }
    const order = new Map(colKeys.map((k, i) => [k, i]));
    problems.sort((a, b) => a.row - b.row || (order.get(a.colKey) ?? 0) - (order.get(b.colKey) ?? 0));
    return { byRow, problems, count, writes, gone };
  }, [value, indexOf, rows, columnByKey, colKeys, deps, blocked]);

  const at = useCallback((row: number, colKey: string) => state.byRow.get(row)?.get(colKey), [state]);

  // The pasted block, outlined. After a sort or a column move it can be several.
  const frames = useMemo(() => {
    const cols = [...new Set([...state.byRow.values()].flatMap((m) => [...m.keys()]))]
      .map((k) => colKeys.indexOf(k))
      .filter((c) => c >= 0)
      .sort((a, b) => a - b);
    // A row no pasted column applies to (a station between two shots) is inside.
    const between = (r: number) => !cols.some((c) => judge.applicable(r, columnByKey.get(colKeys[c]!)!));
    const rowRuns = runs([...state.byRow.keys()].sort((a, b) => a - b), between);
    return runs(cols, () => false).flatMap(([c0, c1]) => rowRuns.map(([r0, r1]): Rect => ({ r0, r1, c0, c1 })));
  }, [state, colKeys, columnByKey, judge]);

  // ── The strip's hint for an action the preview does not take ─────────────
  const [nudged, setNudged] = useState(0);
  useEffect(() => {
    if (nudged === 0) return undefined;
    const timer = window.setTimeout(() => setNudged(0), NUDGE_MS);
    return () => window.clearTimeout(timer);
  }, [nudged]);
  const nudge = useCallback(() => setNudged((n) => n + 1), []);

  // ── Moving between problems ──────────────────────────────────────────────
  const pasteButton = useRef<HTMLButtonElement | null>(null);
  const goFrom = useCallback(
    (problems: readonly PreviewPos[], from: PreviewPos, dir: 1 | -1) => {
      if (problems.length === 0) {
        pasteButton.current?.focus();
        return;
      }
      const here = [from.row, colKeys.indexOf(from.colKey)] as const;
      const after = (p: PreviewPos) => p.row - here[0] || colKeys.indexOf(p.colKey) - here[1];
      const next =
        dir === 1
          ? (problems.find((p) => after(p) > 0) ?? problems[0]!)
          : ([...problems].reverse().find((p) => after(p) < 0) ?? problems[problems.length - 1]!);
      ui.current?.goTo(next.row, next.colKey, at(next.row, next.colKey)?.state === 'invalid');
    },
    [colKeys, ui, at],
  );
  // A change re-judges the cells first; the step to the next problem follows it,
  // before the next key: an Esc between the two would drop the whole paste.
  const goAfter = useRef<{ from: PreviewPos; dir: 1 | -1 } | null>(null);
  useLayoutEffect(() => {
    const go = goAfter.current;
    goAfter.current = null;
    if (go && open) goFrom(state.problems, go.from, go.dir);
  }, [state, open, goFrom]);

  // ── Changes ──────────────────────────────────────────────────────────────
  const change = useCallback(
    (list: readonly { view: PreviewCellView; to: PasteInput | 'keep' }[], offer: PasteOffer | null) => {
      const p = latest.current.value;
      if (!p || writing()) return;
      const wanted = new Map(list.map((c) => [`${c.view.cell.row} ${c.view.cell.colKey}`, c.to]));
      const changes = new Map<PendingCell, PendingCell>();
      for (const cell of p.cells) {
        const to = wanted.get(`${cell.row} ${cell.colKey}`);
        if (to === undefined) continue;
        const { kept: _kept, ...rest } = cell;
        changes.set(cell, to === 'keep' ? { ...rest, kept: true } : { ...rest, input: to });
      }
      put(changePastePreview(p, changes, offer));
    },
    [put],
  );

  const judgeText = useCallback(
    (row: number, colKey: string, input: PasteInput): CellVerdict | null => {
      const col = columnByKey.get(colKey);
      return col ? judgeCell(deps, col, row, input) : null;
    },
    [columnByKey, deps],
  );

  /** Take an editor's text for a pasted cell. Returns what is still wrong. */
  const take = useCallback(
    (pos: PreviewPos, draft: string): CellVerdict | null => {
      const view = at(pos.row, pos.colKey);
      const col = columnByKey.get(pos.colKey);
      if (!view || !col) return null;
      const typed: PasteInput = { text: draft, typed: true };
      const verdict = judgeText(pos.row, pos.colKey, typed);
      const fixed = view.state === 'invalid' && verdict !== null && !isProblem(verdict);
      const habit = fixed ? habitOf(view.seed, draft, isNumberColumn(col)) : null;
      change(
        // Another way of writing it (a unit taken off) is still the pasted value.
        [{ view, to: habit ? { text: draft } : typed }],
        habit ? { habit, colKey: pos.colKey, from: view.seed.trim(), to: draft.trim() } : null,
      );
      return verdict !== null && isProblem(verdict) ? verdict : null;
    },
    [at, columnByKey, judgeText, change],
  );

  const keep = useCallback(
    (pos: PreviewPos) => {
      const view = at(pos.row, pos.colKey);
      if (!view) return;
      const habit: PasteHabit =
        view.state === 'locked'
          ? { kind: 'keep', what: 'locked' }
          : view.blank
            ? { kind: 'keep', what: 'blank' }
            : { kind: 'keep', what: 'text', from: view.text.trim() };
      ui.current?.closeEditor();
      goAfter.current = { from: pos, dir: 1 };
      change([{ view, to: 'keep' }], { habit, colKey: view.state === 'locked' ? null : pos.colKey, from: view.text.trim(), to: '' });
    },
    [at, change, ui],
  );

  /** Delete on pasted cells: empty them; a locked one keeps what it has. */
  const clear = useCallback(
    (rect: Rect) => {
      const list = [...state.byRow].flatMap(([row, line]) =>
        [...line].filter(([k]) => isInRect(rect, row, colKeys.indexOf(k))).map(([colKey, view]) => ({ pos: { row, colKey }, view })),
      );
      const [only] = list;
      if (!only) return nudge();
      if (list.length === 1 && only.view.state === 'locked') return keep(only.pos);
      change(list.map(({ view }) => ({ view, to: view.state === 'locked' ? ('keep' as const) : { text: '' } })), null);
    },
    [state, colKeys, nudge, keep, change],
  );

  /** A paste onto the preview replaces the text of the cells it covers. */
  const pasteOver = useCallback(
    (targets: readonly PasteTarget[]) => {
      const list: { view: PreviewCellView; to: { text: string } }[] = [];
      for (const t of targets) {
        const view = at(t.row, colKeys[t.colIdx] ?? '');
        if (view) list.push({ view, to: { text: t.raw } });
        else if (t.raw.trim() !== '') return nudge();
      }
      goAfter.current = { from: ui.current?.active() ?? { row: 0, colKey: '' }, dir: 1 };
      change(list, null);
    },
    [at, colKeys, nudge, change, ui],
  );

  // ── The same change for the others ───────────────────────────────────────
  const offered = useMemo(() => {
    const offer = value?.offer ?? null;
    if (!offer) return null;
    const { habit } = offer;
    // "12,345" reads as a grouped 12345 and is no problem; beside a "7,9" just
    // corrected to 7.9 it is one more decimal comma.
    const comma = habit.kind === 'number' && habit.comma;
    const among = comma ? [...state.byRow].flatMap(([row, line]) => [...line.keys()].map((colKey) => ({ row, colKey }))) : state.problems;
    const list = among.flatMap((pos): { view: PreviewCellView; to: { text: string } | 'keep' }[] => {
      if (offer.colKey !== null && offer.colKey !== pos.colKey) return [];
      const view = at(pos.row, pos.colKey)!;
      if (habit.kind === 'keep') {
        const like =
          habit.what === 'locked'
            ? view.state === 'locked'
            : view.state === 'invalid' && (habit.what === 'blank' ? view.blank : view.text.trim() === habit.from);
        return like ? [{ view, to: 'keep' }] : [];
      }
      const text = view.state === 'invalid' || (comma && view.state === 'ok') ? applyHabit(habit, view.seed) : null;
      const verdict = text === null ? null : judgeText(pos.row, pos.colKey, { text });
      return text !== null && verdict && !isProblem(verdict) ? [{ view, to: { text } }] : [];
    });
    return list.length > 0 ? { ...offer, list } : null;
  }, [value, state, at, judgeText]);

  const takeOffer = useCallback(() => {
    if (!offered) return;
    // F9 runs before blur. A reading being corrected by hand takes priority
    // over the bulk change, even if its original text matched the offer.
    const draft = ui.current?.editing();
    const view = draft && at(draft.row, draft.colKey);
    const list = draft && view && draft.draft !== view.seed
      ? [...offered.list.filter((item) => item.view !== view), { view, to: { text: draft.draft, typed: true as const } }]
      : offered.list;
    ui.current?.closeEditor();
    goAfter.current = { from: ui.current?.active() ?? { row: 0, colKey: '' }, dir: 1 };
    change(list, null);
  }, [offered, change, ui, at]);

  // ── Opening, finishing, dropping ─────────────────────────────────────────
  const start = useCallback(
    (planned: readonly PlannedCell[], back: PastePreview['back']) => {
      goAfter.current = { from: { row: -1, colKey: '' }, dir: 1 };
      put(openPastePreview(planned, refOf, back));
    },
    [put, refOf],
  );

  const cancel = useCallback(() => {
    const p = latest.current.value;
    if (!p || writing()) return;
    ui.current?.closeEditor();
    put(null);
    ui.current?.restore(p.back);
  }, [put, ui]);

  const ready = open && !busy && blocked === null && state.problems.length === 0;
  const commit = useCallback(async () => {
    const p = latest.current.value;
    if (!ready || !p) return;
    const landed = [...state.byRow].flatMap(([row, line]) =>
      [...line].flatMap(([colKey, v]) => {
        if (v.state === 'kept') return [];
        const from = v.cell.cut && indexOf.get(v.cell.cut.row);
        return [{ row, colKey, view: v, cut: from === undefined || !v.cell.cut ? undefined : { row: from, colKey: v.cell.cut.colKey } }];
      }),
    );
    const edits = landed.flatMap((c): CellEdit[] => (c.view.state === 'ok' ? [{ row: c.row, colKey: c.colKey, value: c.view.value }] : []));
    const moved = cutSourceEdits(landed, { ...judge, columnByKey });
    const block = frames.length > 0 ? bounds(frames) : null;
    // By the time it settles this grid may show another table, or none: the
    // outcome belongs to the paste that was sent.
    const sentFor = latest.current.config?.onChange;
    const settle = (next: PastePreview | null) => (latest.current.config?.onChange === sentFor ? put(next) : sentFor?.(next));
    const done = ui.current?.write([...edits, ...moved.edits], moved.missing);
    if (done instanceof Promise) {
      settle({ ...p, writing: true });
      const written = await done.catch(() => false);
      // Refused, or the host's own question was answered with no: the paste stays.
      if (written === false) return settle(p);
    }
    settle(null);
    ui.current?.landed(block);
  }, [ready, state, indexOf, judge, columnByKey, frames, put, ui]);

  const undo = useCallback(() => {
    const p = latest.current.value;
    const back = p && undoPastePreview(p);
    if (writing()) return;
    if (back) put(back);
    else cancel();
  }, [put, cancel]);
  const redo = useCallback(() => {
    if (latest.current.value && !writing()) put(redoPastePreview(latest.current.value));
  }, [put]);

  const next = useCallback(
    (dir: 1 | -1) => {
      const draft = ui.current?.editing();
      const from = ui.current?.active() ?? { row: -1, colKey: '' };
      const view = draft && at(draft.row, draft.colKey);
      ui.current?.closeEditor();
      if (draft && view && draft.draft !== view.seed) {
        goAfter.current = { from, dir };
        take(draft, draft.draft);
      } else goFrom(state.problems, from, dir);
    },
    [ui, at, take, goFrom, state],
  );

  /** The preview's own keys, before the grid and the app see them. */
  const onKeyDownCapture = useCallback(
    (e: KeyboardEvent<HTMLElement>) => {
      // A menu over the grid (its own, a header's) takes the keys first.
      if (!open || document.querySelector('[data-dropdown-open]')) return;
      const draft = ui.current?.editing() ?? null;
      const ctrl = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      let act: (() => void) | null = null;
      if (e.key === 'F8') act = () => next(e.shiftKey ? -1 : 1);
      else if (e.key === 'F9') act = takeOffer;
      else if (e.key === 'Enter' && ctrl && !draft?.multiline) {
        act = () => {
          if (draft) next(1);
          else void commit();
        };
      } else if (draft) return; // the editor's own keys
      else if (e.key === 'Escape') act = cancel;
      else if (ctrl && key === 'z') act = e.shiftKey ? redo : undo;
      else if (ctrl && key === 'y') act = redo;
      if (!act) return;
      e.preventDefault();
      e.stopPropagation();
      act();
    },
    [open, ui, next, takeOffer, commit, cancel, undo, redo],
  );

  return {
    open, blocked, busy, ready, nudged, pasteButton, frames, offered,
    count: state.count, writes: state.writes, gone: state.gone, problems: state.problems,
    rowViews: state.byRow, at, judgeText,
    start, take, keep, clear, pasteOver, next, takeOffer, commit, cancel, nudge, onKeyDownCapture,
    /** After an edit was taken: on to the next problem. */
    goOn: (from: PreviewPos, dir: 1 | -1) => { goAfter.current = { from, dir }; },
  };
}

export type PastePreviewApi = ReturnType<typeof usePastePreview>;

function viewOf<Row>(cell: PendingCell, deps: JudgeDeps<Row>, col: GridColumn<Row>, row: Row, at: number): PreviewCellView {
  const { text, source } = cell.input;
  const raw = source && (typeof source.value === 'number' || typeof source.value === 'string') ? formatEditValue(source.value, deps.locale) : text;
  const view = { cell, seed: raw, reason: null, hint: null, blank: false };
  const shown = () => (deps.applicable(at, col) ? storedText(col, row, at) : '');
  if (cell.kept) return { ...view, state: 'kept', text: shown() };
  const v = judgeCell(deps, col, at, cell.input);
  if (v.state === 'ok') return { ...view, state: 'ok', text: pastedText(col, v.value, row), value: v.value };
  if (v.state === 'same') return { ...view, state: 'same', text: shown() };
  return v.state === 'locked'
    ? { ...view, state: 'locked', text, reason: v.reason }
    : { ...view, state: 'invalid', text: raw, reason: v.reason, hint: v.hint, blank: v.blank };
}

/** Runs of consecutive numbers; `skip` says a missing one belongs to the run. */
function runs(sorted: readonly number[], skip: (n: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  for (const n of sorted) {
    const last = out[out.length - 1];
    let next = last ? last[1] + 1 : n;
    while (last && next < n && skip(next)) next++;
    if (last && next === n) last[1] = n;
    else out.push([n, n]);
  }
  return out;
}

const bounds = (list: readonly Rect[]): Rect =>
  list.reduce((a, b) => ({ r0: Math.min(a.r0, b.r0), r1: Math.max(a.r1, b.r1), c0: Math.min(a.c0, b.c0), c1: Math.max(a.c1, b.c1) }));

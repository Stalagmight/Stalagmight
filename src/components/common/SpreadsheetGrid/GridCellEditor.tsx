/**
 * The in-place cell editor and the note under it.
 *
 * The editor is red while the cell has no value it could close on: a required
 * reading that is empty, or a draft that was refused (#918; the app's colour
 * for a missing or wrong value, like `sg-cell-missing`). The stored value stays
 * readable as a grey hint while the draft is empty, and the note says what the
 * keys will do, so a blank cell is never mistaken for a cleared one.
 */
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import { ROW_HEIGHT } from './types';
import { rectOverlay } from './GridOverlays';
import type { GridLabels } from './gridLabels';
import type { DraftVerdict } from './gridDraft';

let editorMeasureCtx: CanvasRenderingContext2D | null = null;
/** Width of the widest line at the editor's font - drives the GS-style
 *  grow-rightward single-line editor. */
function measureEditorText(text: string): number {
  if (!editorMeasureCtx) editorMeasureCtx = document.createElement('canvas').getContext('2d');
  if (!editorMeasureCtx) return 0;
  editorMeasureCtx.font = '13px Arial, Roboto, sans-serif';
  let max = 0;
  for (const line of text.split('\n')) {
    max = Math.max(max, editorMeasureCtx.measureText(line).width);
  }
  return max;
}

export interface CellEditorState {
  row: number;
  colKey: string;
  draft: string;
  /** The draft as seeded from the model - committing an unchanged draft is a
   *  no-op (never rewrite stored data with a re-parsed display value). */
  initial: string;
  /** Opened empty by Delete, to replace a reading that must have a value. */
  replacing: boolean;
  typed: boolean;
  /** Enter or Tab was refused: the editor stays open and red until the draft
   *  is a value the cell can hold. */
  refused: boolean;
}

/** What the editor shows about the cell it is open on. */
export interface CellEditorCell {
  /** The cell must have a value and the row is stored: emptying the draft does
   *  not empty the cell. */
  required: boolean;
  numeric: boolean;
  /** Name for a sentence ("Length"). */
  field: string;
  /** The stored value as the cell shows it, '' when there is none... */
  stored: string;
  /** ...and with its unit, for the note. */
  storedWithUnit: string;
  verdict: DraftVerdict;
}

/** Below (or above) the cell, inside the visible part of the grid. It follows a
 *  scroll, so the note does not stay behind the header or the gutter. */
function useNotePlacement(
  noteRef: RefObject<HTMLDivElement | null>,
  scrollRef: RefObject<HTMLDivElement | null>,
  cell: { top: number; left: number },
  headerHeight: number,
  gutterWidth: number,
  content: string,
): CSSProperties {
  const [style, setStyle] = useState<CSSProperties>({ top: cell.top + ROW_HEIGHT, left: cell.left, visibility: 'hidden' });
  const { top: cellTop, left: cellLeft } = cell;
  useLayoutEffect(() => {
    const note = noteRef.current;
    const scroller = scrollRef.current;
    if (!note || !scroller) return undefined;
    const place = () => {
      const gap = 4;
      const { scrollTop, scrollLeft, clientHeight, clientWidth } = scroller;
      const maxWidth = Math.max(120, clientWidth - gutterWidth - 2 * gap);
      note.style.maxWidth = `${maxWidth}px`;
      const { offsetHeight: height, offsetWidth: width } = note;
      // Rows sit under the sticky header, so row 0 is at `headerHeight`.
      const viewTop = scrollTop;
      const viewBottom = scrollTop + clientHeight - headerHeight;
      const below = cellTop + ROW_HEIGHT + gap;
      const above = cellTop - height - gap;
      const top = below + height <= viewBottom || above < viewTop ? below : above;
      const right = scrollLeft + clientWidth - gutterWidth - width - gap;
      const left = gutterWidth + Math.max(scrollLeft, Math.min(cellLeft - gutterWidth, right));
      setStyle((prev) =>
        prev.top === top && prev.left === left && prev.maxWidth === maxWidth ? prev : { top, left, maxWidth },
      );
    };
    place();
    scroller.addEventListener('scroll', place, { passive: true });
    window.addEventListener('resize', place);
    return () => {
      scroller.removeEventListener('scroll', place);
      window.removeEventListener('resize', place);
    };
  }, [noteRef, scrollRef, cellTop, cellLeft, headerHeight, gutterWidth, content]);
  return style;
}

/** `<k>` marks a key and `<b>` a value in the note's label strings, so a
 *  translation can put them where its sentence needs them. */
function noteMarkup(text: string): ReactNode[] {
  return text.split(/(<k>.*?<\/k>|<b>.*?<\/b>)/).map((part, i) => {
    const inner = part.slice(3, -4);
    if (part.startsWith('<k>')) return <kbd key={i}>{inner}</kbd>;
    if (part.startsWith('<b>')) return <strong key={i}>{inner}</strong>;
    return part;
  });
}

/** The note's text for the current draft, or null when it needs none. */
export function editorNote(
  editing: CellEditorState,
  cell: CellEditorCell,
  labels: GridLabels,
): { tone: 'issue' | 'info'; text: string } | null {
  const value = cell.storedWithUnit;
  if (cell.required && editing.draft.trim() === '') {
    return { tone: 'issue', text: labels.editorRequired(cell.field, value) };
  }
  if (editing.refused && cell.verdict.kind === 'invalid') {
    // The host's reasons are messages of their own; some end in a full stop.
    const reason = (cell.verdict.reason ?? labels.editorUnreadable(cell.numeric)).replace(/\.$/, '');
    return { tone: 'issue', text: labels.editorInvalid(reason, value) };
  }
  // Only after Delete: the value the user took out of sight is worth repeating.
  // Typing over a cell needs no running commentary.
  if (editing.replacing && value !== '') {
    // Not red while still typing (0 may become 0.5), but no promise either.
    return { tone: 'info', text: labels.editorReplaces(value, cell.verdict.kind !== 'invalid') };
  }
  return null;
}

export interface GridCellEditorProps {
  editing: CellEditorState;
  setEditing: Dispatch<SetStateAction<CellEditorState | null>>;
  cell: CellEditorCell;
  labels: GridLabels;
  colIdx: number;
  multiline: boolean;
  problemId: string | null;
  fixHint: string | null;
  ariaLabel: string;
  editorRef: RefObject<HTMLTextAreaElement>;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** Set by the grid's own refocus: the blur it causes must not commit. */
  suppressBlurCommitRef: MutableRefObject<boolean>;
  onBlurCommit: () => void;
  headerHeight: number;
  gutterWidth: number;
  offsets: number[];
  testIdPrefix: string;
}

/** The in-place editor: overlays the active cell so it fills the whole cell
 *  and sits above the selection overlay. */
export function GridCellEditor(p: GridCellEditorProps) {
  const { editing, cell } = p;
  const noteRef = useRef<HTMLDivElement | null>(null);
  const cellRect = rectOverlay(
    { r0: editing.row, r1: editing.row, c0: p.colIdx, c1: p.colIdx },
    p.gutterWidth,
    p.offsets,
  );
  const note = p.problemId ? null : editorNote(editing, cell, p.labels);
  const noteStyle = useNotePlacement(
    noteRef,
    p.scrollRef,
    { top: Number(cellRect.top), left: Number(cellRect.left) },
    p.headerHeight,
    p.gutterWidth,
    note?.text ?? '',
  );
  let style: CSSProperties;
  if (p.multiline) {
    // Multiline columns (comments) get a roomy wrap box anchored at the cell
    // instead of one squeezed into it.
    cellRect.width = Math.max(Number(cellRect.width) || 0, 280);
    cellRect.height = Math.max(Number(cellRect.height) || 0, 110);
    style = { ...cellRect, pointerEvents: 'auto', zIndex: 20 };
  } else {
    // Single-line editors never wrap: like Google Sheets they grow rightward
    // over the neighbours as the draft gets longer, capped at the scroller's
    // right edge.
    const el = p.scrollRef.current;
    const left = Number(cellRect.left) || 0;
    const maxWidth = el ? el.scrollLeft + el.clientWidth - left - 2 : Infinity;
    const wanted = measureEditorText(editing.draft) + 20;
    cellRect.width = Math.max(Number(cellRect.width) || 0, Math.min(wanted, maxWidth));
    style = { ...cellRect, pointerEvents: 'auto', zIndex: 20, whiteSpace: 'pre' };
  }
  const issue = !!p.problemId || note?.tone === 'issue';
  const noteId = `${p.testIdPrefix}-cell-editor-note`;
  return (
    <>
      <textarea
        ref={p.editorRef}
        data-testid={`${p.testIdPrefix}-cell-editor`}
        aria-label={p.ariaLabel}
        aria-required={cell.required || undefined}
        aria-invalid={!!p.problemId || issue || undefined}
        aria-describedby={p.problemId ?? (note ? noteId : undefined)}
        className={`sg-editor${issue ? ' sg-editor-issue' : ''}`}
        wrap={p.multiline ? 'soft' : 'off'}
        style={style}
        value={editing.draft}
        placeholder={cell.required ? cell.stored : undefined}
        onChange={(ev) => p.setEditing({ ...editing, draft: ev.target.value, typed: true, refused: false })}
        onBlur={() => {
          // A blur caused by commitEdit's or cancelEdit's own refocus must NOT
          // commit - the draft is already committed/discarded.
          if (p.suppressBlurCommitRef.current) {
            p.suppressBlurCommitRef.current = false;
            return;
          }
          p.onBlurCommit();
        }}
        onKeyDown={(ev) => {
          // The caret's own keys. With nothing to move over in an emptied
          // required cell, an arrow is a way out instead (the grid handles it).
          const arrow = ev.key === 'ArrowLeft' || ev.key === 'ArrowRight';
          if (arrow && cell.required && editing.draft === '') return;
          if (arrow || ev.key === 'Home' || ev.key === 'End') ev.stopPropagation();
        }}
      />
      {note && (
        <div
          ref={noteRef}
          id={noteId}
          role="status"
          className={`sg-editor-note${issue ? ' sg-editor-note-issue' : ''}`}
          data-testid={noteId}
          style={noteStyle}
        >
          {noteMarkup(note.text)}{p.fixHint && ` ${p.fixHint}`}
        </div>
      )}
    </>
  );
}

import { useCallback, useEffect, useRef } from 'react';
import { NOT_APPLICABLE } from './gridApplicable';
import { serializeRangeToTSV } from './gridClipboard';
import type { Rect } from './gridGeometry';
import type { GridColumn } from './types';

interface CopyOptions<Row> {
  rows: readonly Row[];
  rect: Rect;
  colKeys: string[];
  colAt: (i: number) => GridColumn<Row> | undefined;
  displayAt: (i: number, col: GridColumn<Row>) => string;
  cellApplicable: (i: number, col: GridColumn<Row>) => boolean;
  pasteOpen: boolean;
  refusedAt: ((i: number, key: string) => unknown) | undefined;
  nudgePaste: () => void;
  setCopiedRect: (rect: Rect | null) => void;
  setCutRect: (rect: Rect | null) => void;
}

export function useGridCopy<Row>({
  rows, rect, colKeys, colAt, displayAt, cellApplicable, pasteOpen, refusedAt, nudgePaste, setCopiedRect, setCutRect,
}: CopyOptions<Row>) {
  // Raw values of the last copy, so an internal paste keeps full numeric
  // precision (the clipboard TSV is display-formatted). Used only when the
  // clipboard text still matches `text`.
  const copyStash = useRef<{ text: string; values: unknown[][]; colKeys: string[] } | null>(null);
  // Provenance for `copyStash`: true while the OS clipboard is still OUR last
  // copy/cut. Set when we copy; cleared on window blur - an external app can only
  // overwrite the clipboard while it has focus, so a blur means a later text
  // match may be coincidental and must NOT be treated as an internal paste (which
  // would paste hidden raw precision or, worse, clear a pending cut source). The
  // stash stays usable via the explicit `fromStash` paste path (WebKitGTK
  // fallback), which is internal by construction regardless of focus.
  const clipboardOwned = useRef(false);
  // Drop the stash's "internal" provenance whenever the OS clipboard may no
  // longer hold our range copy: a window blur (another app took focus and could
  // have copied), OR any copy/cut event in this document - the grid's own range
  // copy/cut preventDefault, so they never dispatch these native events; one
  // firing therefore means some OTHER source (a textarea/dialog, the cell editor,
  // a page text selection) just overwrote the clipboard.
  useEffect(() => {
    const drop = () => {
      clipboardOwned.current = false;
    };
    window.addEventListener('blur', drop);
    document.addEventListener('copy', drop);
    document.addEventListener('cut', drop);
    return () => {
      window.removeEventListener('blur', drop);
      document.removeEventListener('copy', drop);
      document.removeEventListener('cut', drop);
    };
  }, []);

  const buildRangeMatrix = useCallback((): string[][] => {
    const out: string[][] = [];
    for (let r = rect.r0; r <= rect.r1; r++) {
      const line: string[] = [];
      for (let c = rect.c0; c <= rect.c1; c++) {
        const col = colAt(c);
        line.push(col ? displayAt(r, col) : '');
      }
      out.push(line);
    }
    return out;
  }, [rect, colAt, displayAt]);

  const doCopy = useCallback(async (): Promise<boolean> => {
    const text = serializeRangeToTSV(buildRangeMatrix());
    // Stash the RAW values alongside the display-formatted clipboard text, so a
    // paste back into the grid keeps full numeric precision. The stash and the
    // marquee are set unconditionally (and synchronously, before the clipboard
    // write), so in-grid copy/cut/paste keep working in webviews where async
    // clipboard access is denied - the OS write is best-effort on top.
    const values: unknown[][] = [];
    // What a held paste or a form's refused text shows is not in the rows: a
    // copy of it is its text alone.
    let drawn = pasteOpen;
    for (let r = rect.r0; r <= rect.r1; r++) {
      const data = rows[r];
      const line: unknown[] = [];
      for (let c = rect.c0; c <= rect.c1; c++) {
        const col = colAt(c);
        drawn ||= !!col && refusedAt?.(r, col.key) !== undefined;
        if (col && data !== undefined && !cellApplicable(r, col)) line.push(NOT_APPLICABLE);
        else line.push(col && data !== undefined ? col.getValue(data, r) : undefined);
      }
      values.push(line);
    }
    copyStash.current = drawn ? null : { text, values, colKeys: colKeys.slice(rect.c0, rect.c1 + 1) };
    clipboardOwned.current = !drawn; // we now own the OS clipboard (until a blur)
    setCopiedRect(rect); // marching-ants until paste / Esc / edit
    setCutRect(null);
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false; // OS clipboard unavailable - informational only
    }
  }, [buildRangeMatrix, rect, rows, colAt, colKeys, cellApplicable, pasteOpen, refusedAt]);

  // Cut = copy + remember the source; the source clears when the content is
  // PASTED (Excel semantics) so Esc cancels a cut. Nothing is cleared until the
  // paste lands, so it's safe to proceed even when the OS-clipboard write
  // fails - the move then runs entirely on the internal stash.
  const doCut = useCallback(async () => {
    if (pasteOpen) return nudgePaste();
    const copied = doCopy(); // stash + marquee are set synchronously
    setCutRect(rect);
    await copied;
  }, [doCopy, rect, pasteOpen, nudgePaste]);

  return { copyStash, clipboardOwned, doCopy, doCut };
}

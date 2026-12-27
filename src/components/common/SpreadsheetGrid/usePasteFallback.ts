/**
 * Keyboard Ctrl/Cmd+V where the webview sends no `paste` event.
 *
 * The native `paste` event on the grid's container is the primary path (the only
 * one that works where async clipboard reads are denied), so the keydown handler
 * never calls preventDefault. But some webviews (WebKit) don't dispatch `paste`
 * to non-editable elements at all, so each Ctrl+V also arms a one-shot fallback:
 * if no paste event arrives shortly after the keystroke, read the clipboard - and
 * failing that, paste the grid's own copy stash.
 */
import { useCallback, useEffect, useRef, type RefObject } from 'react';

const NATIVE_EVENT_MS = 150;
const LATE_EVENT_MS = 400;

export function usePasteFallback(deps: {
  pasteText: (text: string, fromStash?: boolean) => void;
  /** An open editor owns its own paste. */
  editingRef: RefObject<unknown>;
  stashText: () => string;
}): {
  /** Call on Ctrl/Cmd+V. */
  schedulePasteFallback: () => void;
  /** Call on a `paste` event: false when the fallback already applied it. */
  takesPasteEvent: () => boolean;
} {
  const latest = useRef(deps);
  latest.current = deps;
  const lastEventAt = useRef(0);
  const suppressEventsUntil = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const schedulePasteFallback = useCallback(() => {
    const pressedAt = Date.now();
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      if (latest.current.editingRef.current) return;
      if (lastEventAt.current >= pressedAt) return; // the native path handled it
      // One paste per keystroke: mark BEFORE the async read so a native paste
      // event racing (or trailing) the fallback can't double-apply.
      suppressEventsUntil.current = Date.now() + LATE_EVENT_MS;
      void (async () => {
        try {
          const text = await navigator.clipboard.readText();
          if (text) latest.current.pasteText(text);
        } catch {
          // Read denied: the stash is internal by construction (`fromStash`).
          const text = latest.current.stashText();
          if (text) latest.current.pasteText(text, true);
        }
      })();
    }, NATIVE_EVENT_MS);
  }, []);

  const takesPasteEvent = useCallback(() => {
    lastEventAt.current = Date.now();
    return Date.now() >= suppressEventsUntil.current;
  }, []);

  return { schedulePasteFallback, takesPasteEvent };
}

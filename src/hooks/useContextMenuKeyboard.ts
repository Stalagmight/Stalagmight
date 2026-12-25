import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { anchorOf, type SubmenuAnchor, type SubmenuItem } from '../components/common/ContextSubmenu';
import { showBlockedNotice } from '../utils/blockedNotice';
import { setSource } from '../utils/telemetry';

/**
 * Whether keyboard navigation may land on `item`.
 *
 * Separators and natively disabled rows (no read-only `reason`) are skipped.
 * Read-only disabled rows (`reason !== undefined`) render as `aria-disabled`
 * buttons so keyboard users can still traverse a tall menu from first to last
 * row and press Enter/Space to hear why editing is blocked.
 */
export function isContextMenuRowNavigable(
  item: Pick<SubmenuItem, 'separator' | 'disabled' | 'reason'>,
): boolean {
  if (item.separator) return false;
  return !item.disabled || item.reason !== undefined;
}

function listAtLevel(root: SubmenuItem[], path: SubmenuAnchor[], depth: number): SubmenuItem[] {
  let list: SubmenuItem[] | undefined = root;
  for (const step of path.slice(0, depth)) {
    list = list?.[step.index]?.submenu;
  }
  return list ?? [];
}

function navigableIndices(items: SubmenuItem[]): number[] {
  const result: number[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item && isContextMenuRowNavigable(item)) result.push(i);
  }
  return result;
}

interface FocusRequest {
  level: number;
  index: number;
  seq: number;
}

interface UseContextMenuKeyboardArgs {
  open: boolean;
  items: SubmenuItem[];
  submenuPath: SubmenuAnchor[];
  setSubmenuPath: Dispatch<SetStateAction<SubmenuAnchor[]>>;
  closeDialog: () => void;
  menuRef: RefObject<HTMLDivElement | null>;
  /** Changes whenever the menu is opened on a new target/position, resetting focus state. */
  resetKey: string;
}

/**
 * Unified keyboard navigation for `ContextMenu` and its nested `SubmenuFlyout`
 * levels: ArrowUp/ArrowDown, Home/End, ArrowRight/ArrowLeft, Enter/Space,
 * Escape (closes deepest submenu first, then menu), and Tab (closes menu).
 * Scrolls the newly focused row into view so first and last items are always
 * reachable even in short scrollable windows.
 */
export function useContextMenuKeyboard({
  open,
  items,
  submenuPath,
  setSubmenuPath,
  closeDialog,
  menuRef,
  resetKey,
}: UseContextMenuKeyboardArgs) {
  const [activePath, setActivePath] = useState<Array<number | null>>([]);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  // Suppress synthetic `mouseenter` events fired when the menu opens or scrolls
  // underneath a stationary mouse pointer, until the pointer physically moves.
  const suppressHoverRef = useRef(false);
  const pointerMovedSinceOpenRef = useRef(false);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);

  const registerRow = useCallback((level: number, index: number, el: HTMLButtonElement | null) => {
    const key = `${level}:${index}`;
    if (el) rowRefs.current.set(key, el);
    else rowRefs.current.delete(key);
  }, []);

  const setActiveAt = useCallback(
    (level: number, index: number | null) => {
      // Hover took over from any pending keyboard focus request, so drop it
      // (otherwise opening a submenu via hover would replay the stale scroll/focus)
      // and park DOM focus back on the menu container so a previously focused row
      // can never be activated accidentally by a native Enter/Space keypress.
      setFocusRequest(null);
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && activeEl !== menuRef.current) {
        const hoveredEl = index !== null ? rowRefs.current.get(`${level}:${index}`) : null;
        if (activeEl !== hoveredEl) {
          menuRef.current?.focus({ preventScroll: true });
        }
      }
      setActivePath((prev) => {
        const next = prev.slice(0, level);
        next[level] = index;
        return next;
      });
    },
    [menuRef],
  );

  const isHoverSuppressed = useCallback((e?: { clientX: number; clientY: number }) => {
    if (suppressHoverRef.current) return true;
    // A synthetic browser `mouseenter` on mount-under-cursor carries the
    // stationary non-zero pointer coordinates without any preceding `mousemove`.
    // Synthetic jsdom `fireEvent.mouseEnter` leaves clientX/clientY at (0, 0).
    if (!pointerMovedSinceOpenRef.current && e && (e.clientX !== 0 || e.clientY !== 0)) {
      return true;
    }
    return false;
  }, []);

  const requestFocus = useCallback((level: number, index: number) => {
    suppressHoverRef.current = true;
    setActivePath((prev) => {
      const next = prev.slice(0, level);
      next[level] = index;
      return next;
    });
    seqRef.current += 1;
    setFocusRequest({ level, index, seq: seqRef.current });
  }, []);

  // Re-enable hover tracking once the user physically moves the pointer.
  useEffect(() => {
    if (!open) return;
    const onPointerMove = (e: MouseEvent) => {
      const prev = lastPointerRef.current;
      if (prev && prev.x === e.clientX && prev.y === e.clientY) return;
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      pointerMovedSinceOpenRef.current = true;
      suppressHoverRef.current = false;
    };
    document.addEventListener('mousemove', onPointerMove, { capture: true, passive: true });
    return () => {
      document.removeEventListener('mousemove', onPointerMove, true);
    };
  }, [open]);

  // Reset active state and focus the menu container whenever the menu opens
  // (or re-opens on a new right-click target/position).
  useEffect(() => {
    suppressHoverRef.current = false;
    pointerMovedSinceOpenRef.current = false;
    setActivePath([]);
    setFocusRequest(null);
    setSubmenuPath([]);
    if (open) {
      menuRef.current?.focus({ preventScroll: true });
    }
  }, [open, resetKey, menuRef, setSubmenuPath]);

  // Apply DOM focus + scroll-into-view once per focus request (waiting across
  // `submenuPath` commits so newly opened flyout rows exist in `rowRefs`).
  useEffect(() => {
    if (!open || !focusRequest) return;
    if (appliedSeqRef.current === focusRequest.seq) return;
    const el = rowRefs.current.get(`${focusRequest.level}:${focusRequest.index}`);
    if (!el) return;
    appliedSeqRef.current = focusRequest.seq;
    el.scrollIntoView?.({ block: 'nearest' });
    el.focus({ preventScroll: true });
  }, [open, focusRequest, submenuPath]);

  useEffect(() => {
    if (!open) return;
    const openSubmenuAt = (depth: number, index: number, submenu: SubmenuItem[]) => {
      const rowEl = rowRefs.current.get(`${depth}:${index}`);
      if (!rowEl) return;
      const anchor = anchorOf(rowEl, index);
      setSubmenuPath((prev) => [...prev.slice(0, depth), anchor]);
      const firstSub = navigableIndices(submenu)[0];
      if (firstSub !== undefined) {
        requestFocus(depth + 1, firstSub);
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const depth = submenuPath.length;
      const list = listAtLevel(items, submenuPath, depth);
      const nav = navigableIndices(list);
      const cur = activePath[depth] ?? null;

      switch (e.key) {
        case 'Escape': {
          e.preventDefault();
          e.stopPropagation();
          if (depth > 0) {
            const parentIndex = submenuPath[depth - 1]!.index;
            setSubmenuPath((prev) => prev.slice(0, -1));
            requestFocus(depth - 1, parentIndex);
          } else {
            closeDialog();
          }
          break;
        }
        case 'ArrowDown': {
          e.preventDefault();
          if (nav.length === 0) break;
          const next =
            cur === null
              ? nav[0]!
              : (nav.find((idx) => idx > cur) ?? nav[nav.length - 1]!);
          requestFocus(depth, next);
          break;
        }
        case 'ArrowUp': {
          e.preventDefault();
          if (nav.length === 0) break;
          let prevIdx: number;
          if (cur === null) {
            prevIdx = nav[nav.length - 1]!;
          } else {
            prevIdx = nav[0]!;
            for (let i = nav.length - 1; i >= 0; i -= 1) {
              if (nav[i]! < cur) {
                prevIdx = nav[i]!;
                break;
              }
            }
          }
          requestFocus(depth, prevIdx);
          break;
        }
        case 'Home': {
          e.preventDefault();
          if (nav.length > 0) requestFocus(depth, nav[0]!);
          break;
        }
        case 'End': {
          e.preventDefault();
          if (nav.length > 0) requestFocus(depth, nav[nav.length - 1]!);
          break;
        }
        case 'ArrowRight': {
          if (cur === null) break;
          const item = list[cur];
          if (item?.submenu && !item.disabled) {
            e.preventDefault();
            openSubmenuAt(depth, cur, item.submenu);
          }
          break;
        }
        case 'ArrowLeft': {
          if (depth > 0) {
            e.preventDefault();
            const parentIndex = submenuPath[depth - 1]!.index;
            setSubmenuPath((prev) => prev.slice(0, -1));
            requestFocus(depth - 1, parentIndex);
          }
          break;
        }
        case 'Enter':
        case ' ': {
          e.preventDefault();
          if (cur === null) break;
          const item = list[cur];
          if (!item || item.separator) break;
          if (item.disabled) {
            if (item.reason !== undefined) showBlockedNotice(item.reason);
            break;
          }
          if (item.submenu) {
            openSubmenuAt(depth, cur, item.submenu);
            break;
          }
          setSource('context-menu');
          item.action();
          break;
        }
        case 'Tab': {
          e.preventDefault();
          closeDialog();
          break;
        }
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, items, submenuPath, activePath, setSubmenuPath, closeDialog, requestFocus]);

  return { activePath, registerRow, setActiveAt, isHoverSuppressed };
}

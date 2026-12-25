import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react';
import {
  MENU_VIEWPORT_MARGIN_PX,
  positionCursorMenu,
  type PositionedMenu,
} from '../utils/menuPosition';

export interface CursorMenuPositionOptions {
  /** Optional upper bound on width (px) in addition to the viewport width cap. */
  maxWidth?: number;
  /** Optional z-index applied to the fixed menu element. */
  zIndex?: number;
  /** Change this key when the menu's contents change size while open. */
  remeasureKey?: string | number;
}

/**
 * Measure a cursor-pinned menu hidden on its first pass, then position and
 * reveal it synchronously in `useLayoutEffect` before paint. Constrains both
 * axes to the viewport and caps `maxHeight` so tall menus scroll instead of
 * clipping off-screen.
 */
export function useCursorMenuPosition(
  anchor: { x: number; y: number } | null,
  menuRef: RefObject<HTMLElement | null>,
  options?: CursorMenuPositionOptions,
): CSSProperties {
  const maxWidth = options?.maxWidth;
  const zIndex = options?.zIndex;
  const remeasureKey = options?.remeasureKey;
  const anchorX = anchor?.x ?? null;
  const anchorY = anchor?.y ?? null;

  const [placement, setPlacement] = useState<PositionedMenu | null>(null);

  useLayoutEffect(() => {
    if (anchorX === null || anchorY === null) {
      setPlacement(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;

    const rect = el.getBoundingClientRect();
    // `scrollHeight` reads the full content height even when a previous pass
    // already applied `maxHeight` + `overflow-y: auto`.
    const naturalHeight = Math.max(rect.height, el.scrollHeight);
    const next = positionCursorMenu(
      { x: anchorX, y: anchorY },
      { width: rect.width, height: naturalHeight },
      { width: window.innerWidth, height: window.innerHeight },
      maxWidth !== undefined ? { maxWidth } : undefined,
    );
    setPlacement(next);
  }, [anchorX, anchorY, menuRef, maxWidth, remeasureKey]);

  const hiddenMaxWidth =
    maxWidth !== undefined
      ? `min(${maxWidth}px, calc(100vw - ${MENU_VIEWPORT_MARGIN_PX * 2}px))`
      : `calc(100vw - ${MENU_VIEWPORT_MARGIN_PX * 2}px)`;

  if (!placement) {
    return {
      position: 'fixed',
      top: 0,
      left: 0,
      maxWidth: hiddenMaxWidth,
      ...(zIndex !== undefined ? { zIndex } : {}),
      visibility: 'hidden',
      pointerEvents: 'none',
    };
  }

  return {
    position: 'fixed',
    top: placement.top,
    left: placement.left,
    maxWidth: placement.maxWidth,
    maxHeight: placement.maxHeight,
    ...(zIndex !== undefined ? { zIndex } : {}),
    visibility: 'visible',
  };
}

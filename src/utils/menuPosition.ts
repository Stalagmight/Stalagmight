/**
 * Viewport-bounded positioning for cursor-pinned menus and submenu flyouts.
 *
 * Guarantees both axes stay within the viewport (with a uniform edge margin),
 * flips across the anchor when the opposite side fits cleanly, and caps
 * `maxWidth` / `maxHeight` to the available viewport dimensions so tall or
 * wide menus scroll/wrap instead of clipping off-screen.
 */

/** Breathing room (px) kept between a floating menu and every viewport edge. */
export const MENU_VIEWPORT_MARGIN_PX = 8;

export interface ViewportSize {
  width: number;
  height: number;
}

export interface MenuSize {
  width: number;
  height: number;
}

export interface PositionedMenu {
  left: number;
  top: number;
  maxWidth: number;
  maxHeight: number;
}

export interface CursorMenuOptions {
  /** Margin kept from each viewport edge (px). Defaults to {@link MENU_VIEWPORT_MARGIN_PX}. */
  margin?: number;
  /** Optional upper bound on width (px) in addition to the viewport width cap. */
  maxWidth?: number;
}

export interface SubmenuFlyoutAnchor {
  left: number;
  right: number;
  top: number;
}

export interface SubmenuFlyoutOptions {
  /** Margin kept from each viewport edge (px). Defaults to {@link MENU_VIEWPORT_MARGIN_PX}. */
  margin?: number;
  /** Optional upper bound on width (px) in addition to the viewport width cap. */
  maxWidth?: number;
  /** Slight horizontal overlap (px) with the parent menu so the pointer crosses seamlessly. */
  overlap?: number;
  /** Preferred side to open on (`'left'` keeps nested flyouts cascading left
   *  once an outer flyout flipped left, instead of folding back over the parent). */
  preferSide?: 'right' | 'left';
}

export interface PositionedSubmenu extends PositionedMenu {
  /** Which side of the anchor this flyout actually opened on. */
  side: 'right' | 'left';
}

function clampAxis(
  anchor: number,
  shownSize: number,
  viewportSize: number,
  margin: number,
): number {
  const maxPos = viewportSize - margin - shownSize;
  // Fits on the forward (right / below) side of the cursor.
  if (anchor >= margin && anchor + shownSize <= viewportSize - margin) {
    return anchor;
  }
  // Fits cleanly on the reverse (left / above) side of the cursor.
  if (anchor <= viewportSize - margin && anchor - shownSize >= margin) {
    return anchor - shownSize;
  }
  // Neither side fits completely: clamp strictly inside [margin, maxPos],
  // letting the lower bound (`margin`) win if `shownSize` fills the viewport.
  return Math.max(margin, Math.min(anchor, maxPos));
}

/**
 * Compute viewport-clamped fixed coordinates and size caps for a menu pinned
 * to cursor coordinates `anchor` (`{ x, y }`).
 */
export function positionCursorMenu(
  anchor: { x: number; y: number },
  size: MenuSize,
  viewport: ViewportSize,
  options?: CursorMenuOptions,
): PositionedMenu {
  const rawMargin = options?.margin ?? MENU_VIEWPORT_MARGIN_PX;
  const marginX = Math.min(rawMargin, Math.max(0, viewport.width / 2));
  const marginY = Math.min(rawMargin, Math.max(0, viewport.height / 2));
  const availW = Math.max(0, viewport.width - 2 * marginX);
  const availH = Math.max(0, viewport.height - 2 * marginY);
  const maxWidth = options?.maxWidth !== undefined ? Math.min(options.maxWidth, availW) : availW;
  const maxHeight = availH;
  const shownW = Math.min(Math.max(0, size.width), maxWidth);
  const shownH = Math.min(Math.max(0, size.height), maxHeight);

  const left = clampAxis(anchor.x, shownW, viewport.width, marginX);
  const top = clampAxis(anchor.y, shownH, viewport.height, marginY);

  return { left, top, maxWidth, maxHeight };
}

/**
 * Compute viewport-clamped fixed coordinates and size caps for a submenu
 * flyout anchored beside its parent row.
 */
export function positionSubmenuFlyout(
  anchor: SubmenuFlyoutAnchor,
  size: MenuSize,
  viewport: ViewportSize,
  options?: SubmenuFlyoutOptions,
): PositionedSubmenu {
  const rawMargin = options?.margin ?? MENU_VIEWPORT_MARGIN_PX;
  const overlap = options?.overlap ?? 2;
  const preferSide = options?.preferSide ?? 'right';
  const marginX = Math.min(rawMargin, Math.max(0, viewport.width / 2));
  const marginY = Math.min(rawMargin, Math.max(0, viewport.height / 2));
  const availW = Math.max(0, viewport.width - 2 * marginX);
  const availH = Math.max(0, viewport.height - 2 * marginY);
  const maxWidth = options?.maxWidth !== undefined ? Math.min(options.maxWidth, availW) : availW;
  const maxHeight = availH;
  const shownW = Math.min(Math.max(0, size.width), maxWidth);
  const shownH = Math.min(Math.max(0, size.height), maxHeight);

  const rightCandidate = anchor.right - overlap;
  const leftCandidate = anchor.left - shownW + overlap;
  const maxLeft = viewport.width - marginX - shownW;
  const fitsRight = rightCandidate >= marginX && rightCandidate + shownW <= viewport.width - marginX;
  const fitsLeft = leftCandidate >= marginX && leftCandidate + shownW <= viewport.width - marginX;

  let left: number;
  let side: 'right' | 'left';
  if (preferSide === 'left') {
    if (fitsLeft) {
      left = leftCandidate;
      side = 'left';
    } else if (fitsRight) {
      left = rightCandidate;
      side = 'right';
    } else {
      const roomRight = viewport.width - marginX - rightCandidate;
      const roomLeft = anchor.left + overlap - marginX;
      side = roomLeft >= roomRight ? 'left' : 'right';
      left = Math.max(marginX, Math.min(side === 'left' ? leftCandidate : rightCandidate, maxLeft));
    }
  } else if (fitsRight) {
    left = rightCandidate;
    side = 'right';
  } else if (fitsLeft) {
    left = leftCandidate;
    side = 'left';
  } else {
    const roomRight = viewport.width - marginX - rightCandidate;
    const roomLeft = anchor.left + overlap - marginX;
    side = roomLeft > roomRight ? 'left' : 'right';
    left = Math.max(marginX, Math.min(side === 'left' ? leftCandidate : rightCandidate, maxLeft));
  }

  const maxTop = viewport.height - marginY - shownH;
  const top = Math.max(marginY, Math.min(anchor.top - 4, maxTop));

  return { left, top, maxWidth, maxHeight, side };
}

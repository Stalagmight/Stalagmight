import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';

interface TooltipProps {
  /** Content shown inside the floating tooltip. */
  content: ReactNode;
  /** Trigger element(s) the tooltip is anchored to. */
  children: ReactNode;
  /** Extra classes for the inline-flex wrapper around the trigger. */
  className?: string;
  /** Extra classes for the floating tooltip bubble. */
  tooltipClassName?: string;
  /** Test ID applied to the floating tooltip bubble. */
  tooltipTestId?: string;
  /**
   * Hold the pointer this long before opening. Defaults to 0 (open on enter),
   * which is what every pre-existing caller expects. A delay is for triggers
   * sitting somewhere the cursor merely passes over - a map overlay, say - where
   * opening on every transit would flicker.
   */
  openDelayMs?: number;
  /**
   * Keep the bubble up this long after the pointer leaves. Defaults to 0.
   * Bridges the gap between a small trigger and its bubble.
   */
  closeDelayMs?: number;
  /**
   * Force the bubble open (`true`) or closed (`false`), ignoring hover. Leave
   * undefined to let hover govern. Lets a caller own a pinned/click-to-open
   * state while this component keeps owning placement.
   */
  open?: boolean | undefined;
  /** Fires whenever hover would open or close the bubble. */
  onHoverChange?: (hovered: boolean) => void;
  /** ARIA role of the wrapper around the trigger: `none` where the trigger is
   *  a menu's row, so the menu still owns its items directly. */
  role?: 'none';
  /**
   * Where the bubble opens: `above` the trigger (the default, flipping below
   * when there is no room), `below` it (flipping above), or at its `side`,
   * right of it and vertically centred (flipping left when there is no room):
   * for a menu row, whose neighbours above and below a bubble must not cover
   * (demo finding V-3).
   */
  placement?: TooltipPlacement;
  /** Draw the bubble on the opaque panel surface (`bg-panel`) instead of the
   *  translucent one, so what it covers never shows through its text (V-3). */
  opaque?: boolean;
}

export type TooltipPlacement = 'above' | 'below' | 'side';

/** Gap between the trigger and the bubble, px. */
const TOOLTIP_GAP_PX = 10;
/** The bubble keeps this far from the viewport's edges, px. */
const TOOLTIP_MARGIN_PX = 8;
/** Default max width of a tooltip bubble (`max-w-96` = 384px). */
const TOOLTIP_MAX_WIDTH_PX = 384;
/** Narrowest side corridor (px) in which a side tooltip still wraps beside its
 *  trigger rather than falling back to viewport-wide clamping. */
const TOOLTIP_MIN_SIDE_WIDTH_PX = 160;

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Where a bubble of `bubble`'s size goes for a trigger at `trigger` in a
 * `viewport`-sized window (see {@link TooltipProps.placement}): the fixed
 * position of its anchor point and the transform that hangs the bubble off
 * it. `bubble` is null before the bubble has rendered once (no clamping yet).
 */
export function tooltipPosition(
  placement: TooltipPlacement,
  trigger: Rect,
  bubble: { width: number; height: number } | null,
  viewport: { width: number; height: number },
): { left: number; top: number; transform: string } {
  const margin = TOOLTIP_MARGIN_PX;
  const gap = TOOLTIP_GAP_PX;
  if (placement === 'side') {
    let left = trigger.right + gap;
    let top = trigger.top + trigger.height / 2;
    let transform = 'translate(0, -50%)';
    if (bubble) {
      const roomRight = viewport.width - margin - (trigger.right + gap);
      const roomLeft = trigger.left - gap - margin;
      if (bubble.width > roomRight && roomLeft > roomRight) {
        const rawLeft = trigger.left - gap - bubble.width;
        const clampedLeft = Math.max(margin, Math.min(rawLeft, viewport.width - margin - bubble.width));
        left = clampedLeft + bubble.width;
        transform = 'translate(-100%, -50%)';
      } else {
        left = Math.max(margin, Math.min(trigger.right + gap, viewport.width - margin - bubble.width));
      }
      const half = bubble.height / 2;
      top = Math.max(margin + half, Math.min(top, viewport.height - margin - half));
    }
    return { left, top, transform };
  }
  let left = trigger.left + trigger.width / 2;
  const above = { top: trigger.top - gap, transform: 'translate(-50%, -100%)' };
  const below = { top: trigger.bottom + gap, transform: 'translate(-50%, 0)' };
  let at = placement === 'below' ? below : above;
  if (bubble) {
    const halfWidth = bubble.width / 2;
    if (left - halfWidth < margin) {
      left = margin + halfWidth;
    } else if (left + halfWidth > viewport.width - margin) {
      left = Math.max(margin + halfWidth, viewport.width - margin - halfWidth);
    }
    const spaceAbove = trigger.top - gap - margin;
    const spaceBelow = viewport.height - margin - (trigger.bottom + gap);
    if (placement === 'below') {
      // If there isn't enough room below, flip above when above has more room.
      if (bubble.height > spaceBelow && spaceAbove > spaceBelow) at = above;
    } else if (bubble.height > spaceAbove && spaceBelow > spaceAbove) {
      // If there isn't enough room above, flip below when below has more room.
      at = below;
    }
    // Clamp vertically so neither top nor bottom clips when neither side has full room.
    if (at === above) {
      const boxTop = Math.max(margin, Math.min(at.top - bubble.height, viewport.height - margin - bubble.height));
      at = { top: boxTop + bubble.height, transform: at.transform };
    } else {
      const boxTop = Math.max(margin, Math.min(at.top, viewport.height - margin - bubble.height));
      at = { top: boxTop, transform: at.transform };
    }
  }
  return { left, ...at };
}

/**
 * Generic hover tooltip that anchors a themed bubble to arbitrary children.
 *
 * Rendering happens in a body portal (so it escapes overflow/stacking contexts)
 * and the position is clamped to the viewport, flipping below the trigger when
 * there isn't room above. This is the app-styled alternative to the native
 * `title=` attribute. The positioning logic mirrors {@link HelpTooltip}.
 */
export function Tooltip({
  content,
  children,
  className = '',
  tooltipClassName = '',
  tooltipTestId,
  openDelayMs = 0,
  closeDelayMs = 0,
  open,
  onHoverChange,
  role,
  placement = 'above',
  opaque = false,
}: TooltipProps) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const tooltipRef = useRef<HTMLSpanElement>(null);
  const [isHovered, setIsHovered] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [position, setPosition] = useState<{
    left: number;
    top: number;
    transform: string;
    maxWidth: number;
  } | null>(null);

  // A controlled `open` wins outright; otherwise hover decides.
  const isOpen = open ?? isHovered;

  const scheduleHover = useCallback(
    (hovered: boolean) => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
      const delay = hovered ? openDelayMs : closeDelayMs;
      const apply = () => {
        hoverTimerRef.current = null;
        setIsHovered(hovered);
        onHoverChange?.(hovered);
      };
      if (delay <= 0) {
        apply();
        return;
      }
      hoverTimerRef.current = setTimeout(apply, delay);
    },
    [openDelayMs, closeDelayMs, onHoverChange],
  );

  // A trigger unmounted mid-delay (the map layer toggling off under the cursor)
  // must not fire a state update afterwards.
  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current);
    },
    [],
  );

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const tooltipEl = tooltipRef.current;
    if (!trigger || !tooltipEl) return;
    const triggerRect = trigger.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const availWidth = Math.max(0, viewport.width - 2 * TOOLTIP_MARGIN_PX);
    let maxWidth = Math.min(TOOLTIP_MAX_WIDTH_PX, availWidth);
    if (placement === 'side') {
      const roomRight = viewport.width - TOOLTIP_MARGIN_PX - (triggerRect.right + TOOLTIP_GAP_PX);
      const roomLeft = triggerRect.left - TOOLTIP_GAP_PX - TOOLTIP_MARGIN_PX;
      const bestSide = Math.max(roomRight, roomLeft);
      if (bestSide >= TOOLTIP_MIN_SIDE_WIDTH_PX) {
        maxWidth = Math.min(maxWidth, Math.floor(bestSide));
      }
    }
    // Apply the constrained width before measuring so wrapped height is exact
    // in a single synchronous layout pass before browser paint.
    tooltipEl.style.maxWidth = `${maxWidth}px`;
    const next = tooltipPosition(placement, triggerRect, tooltipEl.getBoundingClientRect(), viewport);
    setPosition({ ...next, maxWidth });
  }, [placement]);

  useLayoutEffect(() => {
    if (!isOpen) {
      setPosition(null);
      return;
    }

    updatePosition();
    const reposition = () => updatePosition();

    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);

    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [isOpen, content, updatePosition]);

  const tooltip =
    isOpen && typeof document !== 'undefined'
      ? createPortal(
          <span
            ref={tooltipRef}
            // `break-words`, not `break-all`: break a long unbreakable token
            // (the lock-holder email this was originally sized for) only when it
            // genuinely does not fit, rather than chopping ordinary prose
            // mid-word. Attribution read "the GIS Us / er Community" under
            // `break-all`, and source names have to be legible.
            className={`pointer-events-none fixed z-[10000] max-w-96 rounded border border-border ${opaque ? 'bg-panel' : 'bg-panel-90'} px-3 py-2 text-sm leading-snug text-text-primary shadow-lg whitespace-pre-line break-words ${tooltipClassName}`}
            style={
              position
                ? {
                    left: `${position.left}px`,
                    top: `${position.top}px`,
                    transform: position.transform,
                    maxWidth: `${position.maxWidth}px`,
                    visibility: 'visible',
                  }
                : {
                    left: '0px',
                    top: '0px',
                    maxWidth: `min(${TOOLTIP_MAX_WIDTH_PX}px, calc(100vw - ${TOOLTIP_MARGIN_PX * 2}px))`,
                    visibility: 'hidden',
                  }
            }
            role="tooltip"
            data-testid={tooltipTestId}
          >
            {content}
          </span>,
          document.body
        )
      : null;

  return (
    <span
      ref={triggerRef}
      role={role}
      className={`inline-flex min-w-0 ${className}`}
      onMouseEnter={() => scheduleHover(true)}
      onMouseLeave={() => scheduleHover(false)}
    >
      {children}
      {tooltip}
    </span>
  );
}

export default Tooltip;

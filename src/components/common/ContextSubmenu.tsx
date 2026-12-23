import { useLayoutEffect, useRef, useState } from 'react';
import { MenuRow, MenuSeparator } from './MenuRow';
import { ChevronRightIcon } from './icons';
import { setSource } from '../../utils/telemetry';
import { showBlockedNotice } from '../../utils/blockedNotice';
import {
  MENU_VIEWPORT_MARGIN_PX,
  positionSubmenuFlyout,
  type PositionedSubmenu,
} from '../../utils/menuPosition';

/** A context-menu row that can open a nested flyout (`submenu`). */
export interface SubmenuItem {
  label: string;
  action: () => void;
  disabled?: boolean;
  hint?: string | undefined;
  reason?: string | undefined;
  separator?: boolean;
  submenu?: SubmenuItem[];
}

/** The row a flyout hangs off: its index in its own list and its rect. */
export interface SubmenuAnchor {
  index: number;
  left: number;
  right: number;
  top: number;
  /** Preferred side inherited from the parent flyout so cascaded levels keep
   *  opening outward instead of folding back over the main menu. */
  preferSide?: 'right' | 'left';
}

/** The anchor for `row`, the `index`-th row of its list. */
export function anchorOf(row: HTMLElement, index: number, preferSide?: 'right' | 'left'): SubmenuAnchor {
  const r = row.getBoundingClientRect();
  const sideAttr = row.closest<HTMLElement>('[data-flyout-side]')?.dataset.flyoutSide;
  const inherited = preferSide ?? (sideAttr === 'left' || sideAttr === 'right' ? sideAttr : undefined);
  return {
    index,
    left: r.left,
    right: r.right,
    top: r.top,
    ...(inherited !== undefined ? { preferSide: inherited } : {}),
  };
}

const MAX_WIDTH_PX = 288;

/**
 * One level of a context menu's flyouts. `level` is 1 for the flyout of a
 * top-level row, 2 for a flyout opened from a level-1 row. `path` is the open
 * flyout chain (one anchor per level) and `setPath` replaces it: hovering a
 * row with a submenu opens it (and closes anything deeper), hovering a plain
 * row closes what is deeper than this level, and a click on a submenu row
 * toggles it.
 *
 * Placed beside its row on the right, flipped left when it would leave the
 * window, clamped on both axes, and capped to the viewport's height so tall
 * flyouts scroll. Measured hidden first, then placed before paint.
 */
export function SubmenuFlyout({
  level,
  anchor,
  items,
  path,
  setPath,
  activeIndex = null,
  registerRow,
  onActiveChange,
  isHoverSuppressed,
}: {
  level: number;
  anchor: SubmenuAnchor;
  items: SubmenuItem[];
  path: SubmenuAnchor[];
  setPath: (path: SubmenuAnchor[]) => void;
  activeIndex?: number | null;
  registerRow?: (level: number, index: number, el: HTMLButtonElement | null) => void;
  onActiveChange?: (level: number, index: number | null) => void;
  isHoverSuppressed?: (e?: { clientX: number; clientY: number }) => boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<PositionedSubmenu | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const naturalHeight = Math.max(rect.height, el.scrollHeight);
    setPos(
      positionSubmenuFlyout(
        anchor,
        { width: rect.width, height: naturalHeight },
        { width: window.innerWidth, height: window.innerHeight },
        {
          maxWidth: MAX_WIDTH_PX,
          ...(anchor.preferSide !== undefined ? { preferSide: anchor.preferSide } : {}),
        },
      ),
    );
  }, [anchor.left, anchor.right, anchor.top, anchor.preferSide, items]);

  const id = (base: string) => (level === 1 ? base : `${base}-${level}`);
  return (
    <div
      ref={ref}
      role="menu"
      className="fixed bg-panel border border-border rounded-lg shadow-xl py-1 min-w-[180px] overflow-y-auto"
      data-testid={id('context-menu-submenu')}
      data-flyout-side={pos?.side}
      onScroll={() => {
        if (path.length > level) setPath(path.slice(0, level));
      }}
      style={
        pos
          ? {
              left: pos.left,
              top: pos.top,
              maxHeight: pos.maxHeight,
              maxWidth: pos.maxWidth,
              visibility: 'visible',
            }
          : {
              left: 0,
              top: 0,
              maxWidth: `min(${MAX_WIDTH_PX}px, calc(100vw - ${MENU_VIEWPORT_MARGIN_PX * 2}px))`,
              visibility: 'hidden',
              pointerEvents: 'none',
            }
      }
    >
      {items.map((item, index) => {
        if (item.separator) {
          return <MenuSeparator key={index} />;
        }
        const hasSubmenu = item.submenu !== undefined;
        const expanded = path[level]?.index === index;
        const isActive = activeIndex === index;
        const rowReason = item.disabled ? item.reason : undefined;
        return (
          <MenuRow
            key={index}
            ref={registerRow ? (el) => registerRow(level, index, el) : undefined}
            data-testid={`${id('context-menu-subitem')}-${index}`}
            onClick={(e) => {
              if (item.disabled) {
                if (item.reason !== undefined) showBlockedNotice(item.reason);
                return;
              }
              if (hasSubmenu) {
                setPath(expanded ? path.slice(0, level) : [...path.slice(0, level), anchorOf(e.currentTarget, index)]);
                return;
              }
              setSource('context-menu');
              item.action();
            }}
            onMouseEnter={(e) => {
              if (isHoverSuppressed?.(e)) return;
              if (!item.disabled || item.reason !== undefined) {
                onActiveChange?.(level, index);
              }
              if (hasSubmenu && !item.disabled) {
                if (!expanded) setPath([...path.slice(0, level), anchorOf(e.currentTarget, index)]);
              } else if (path.length > level) {
                setPath(path.slice(0, level));
              }
            }}
            onMouseMove={(e) => {
              if (isHoverSuppressed?.(e)) return;
              if (!item.disabled || item.reason !== undefined) {
                if (!isActive) onActiveChange?.(level, index);
              }
              if (hasSubmenu && !item.disabled) {
                if (!expanded) setPath([...path.slice(0, level), anchorOf(e.currentTarget, index)]);
              } else if (path.length > level) {
                setPath(path.slice(0, level));
              }
            }}
            aria-haspopup={hasSubmenu ? 'menu' : undefined}
            aria-expanded={hasSubmenu ? expanded : undefined}
            disabled={item.disabled}
            title={rowReason === undefined ? item.hint : undefined}
            hint={item.hint}
            reason={rowReason}
            // A flyout's rows render with their answer, so a hint may wrap.
            hintWraps
            label={item.label}
            showIcons={false}
            className={`focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent ${
              item.disabled ? 'text-text-secondary cursor-not-allowed' : 'hover:bg-accent-10'
            } ${expanded || (isActive && !item.disabled) ? 'bg-accent-10' : ''}`}
          >
            {hasSubmenu && <ChevronRightIcon size={14} className="text-text-secondary flex-shrink-0" />}
          </MenuRow>
        );
      })}
    </div>
  );
}

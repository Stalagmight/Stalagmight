/**
 * The Data workspace toolbar's dropdown: a flat toolbar button and a
 * trigger-anchored menu, built on the same pieces as ShotColumnsMenu and the
 * data table's sub-header pickers (`useAnchoredFixedMenu` placement, the
 * `useDismissableLayer` outside-click / scroll / resize dismissal, Escape,
 * `data-dropdown-open` so the global Escape handler yields).
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredFixedMenu } from '../../../hooks/useAnchoredFixedMenu';
import { useDismissableLayer } from '../../../hooks/useDismissableLayer';
import { ChevronDownIcon } from '../../common/icons';

/** True while the toolbar is too narrow for labels: menu buttons show their
 *  icon only (the label moves to the accessible name). */
export const ToolbarCompactContext = createContext(false);

/** The find / replace field box (input + trailing controls). */
export const FIELD_BOX_CLASS =
  'flex h-7 items-center gap-0.5 rounded border border-border bg-background pl-1.5 pr-0.5 focus-within:border-accent';

/** The bare input inside a field box (the box draws the border and focus).
 *  `w-0` + a floor: an <input>'s intrinsic width (~20 characters) must not
 *  count toward the box's narrowest size, so the find box can shrink to its
 *  controls plus a short input before the toolbar drops its labels. */
export const FIELD_INPUT_CLASS =
  'h-full w-0 min-w-[54px] placeholder-shown:min-w-[80px] flex-1 border-0 bg-transparent px-1 py-0 text-xs text-text-primary outline-none placeholder:text-text-secondary focus:border-0 disabled:cursor-not-allowed';

/** Classes for a flat toolbar button: open (accent fill), active (it narrows
 *  the view right now) or idle. */
export function toolbarButtonClass(state: { open?: boolean; active?: boolean; disabled?: boolean }): string {
  const base =
    'inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded px-2 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-50';
  if (state.open) return `${base} bg-accent text-accent-on`;
  if (state.active) return `${base} bg-accent-20 text-text-primary hover:bg-accent-30`;
  return `${base} text-text-primary hover:bg-accent-10`;
}

/** A small square icon button (inside the find box): on = accent wash. */
export function iconButtonClass(on: boolean): string {
  const base =
    'inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded px-1 text-xs transition-colors disabled:cursor-not-allowed disabled:opacity-40';
  return on ? `${base} bg-accent-20 text-text-primary` : `${base} text-text-secondary hover:bg-accent-10 hover:text-text-primary`;
}

/** The menu surface (same as ShotColumnsMenu's dropdown). */
export const MENU_SURFACE_CLASS = 'overflow-auto rounded border border-border bg-panel p-1 text-xs shadow-lg';

/** A small uppercase heading inside a menu (DisplayMenu's category style). */
export function MenuHeading({ children }: { children: ReactNode }) {
  return (
    <div className="px-2 pb-0.5 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-text-secondary">
      {children}
    </div>
  );
}

export function MenuDivider() {
  return <div className="my-1 border-t border-border" role="separator" />;
}

interface ToolbarMenuProps {
  testId: string;
  menuTestId: string;
  label: ReactNode;
  icon?: ReactNode;
  title: string;
  /** This menu narrows / changes the view right now (tints the trigger). */
  active?: boolean;
  width: number;
  align?: 'right' | 'center';
  maxHeightCap?: number;
  /** Re-place the menu when its content height changes while open. */
  remeasureKey?: string | number;
  /** Accessible name when the label is visually short. */
  ariaLabel?: string;
  /** Render the trigger as a small icon button (no label, no chevron). */
  iconOnly?: boolean;
  /** Short state shown next to the icon when the toolbar is compact (a count). */
  compactLabel?: ReactNode;
  /** Open state held by the caller (a menu that also has a shortcut). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The part of the menu that scrolls: the menu is then a column whose other
   *  parts (a search box) stay put. Without it the whole menu scrolls. */
  scrollRef?: RefObject<HTMLElement | null>;
  /** Takes the keyboard the moment the menu shows, so keys typed right after a
   *  shortcut opened it never reach the table behind. Without it the button does. */
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode | ((close: () => void) => ReactNode);
}

export function ToolbarMenu({
  testId,
  menuTestId,
  label,
  icon,
  title,
  active = false,
  width,
  align = 'right',
  maxHeightCap = 560,
  remeasureKey,
  ariaLabel,
  iconOnly = false,
  compactLabel,
  open: heldOpen,
  onOpenChange,
  scrollRef,
  initialFocus,
  children,
}: ToolbarMenuProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = heldOpen ?? ownOpen;
  const setOpen = onOpenChange ?? setOwnOpen;
  const compact = useContext(ToolbarCompactContext);
  const showLabel = !iconOnly && !compact;
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const close = () => setOpen(false);
  const style = useAnchoredFixedMenu(open, btnRef, menuRef, {
    align,
    gap: 4,
    width,
    maxHeightCap,
    ...(remeasureKey !== undefined ? { remeasureKey } : {}),
    ...(scrollRef ? { scrollRef } : {}),
  });
  // Before that it is measured hidden, and a hidden element can't take focus.
  const placed = open && style.visibility === 'visible';
  useLayoutEffect(() => {
    if (!placed) return;
    // WebKit on a Mac gives a pressed button no focus, so it is set here.
    (initialFocus ?? btnRef).current?.focus({ preventScroll: true });
  }, [placed, initialFocus]);
  useDismissableLayer({
    open,
    onDismiss: close,
    contains: [btnRef, menuRef],
    // Anchored to a toolbar button that never scrolls: a grid scroll leaves it right.
    survivesUnrelatedScroll: true,
    exclusive: true,
    trigger: btnRef,
  });
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      // A nested Select closes itself first (it prevents the default).
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      setOpen(false);
      btnRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  return (
    <div className="relative">
      <button
        ref={btnRef}
        type="button"
        className={iconOnly ? iconButtonClass(open || active) : `${toolbarButtonClass({ open, active })} ${compact ? 'min-w-7 justify-center !px-1' : ''}`}
        onClick={() => setOpen(!open)}
        title={title}
        aria-label={ariaLabel ?? (!showLabel && typeof label === 'string' ? label : undefined)}
        aria-haspopup="true"
        aria-expanded={open}
        data-active={active ? 'true' : undefined}
        data-testid={testId}
      >
        {icon}
        {showLabel && label}
        {!iconOnly && !showLabel && compactLabel && <span className="dw-tool-count">{compactLabel}</span>}
        {showLabel && <ChevronDownIcon size={10} />}
      </button>
      {/* Menus can extend left over the dock, outside the table's stacking context. */}
      {open && createPortal(
        <div ref={menuRef} className={scrollRef ? `flex flex-col ${MENU_SURFACE_CLASS}` : MENU_SURFACE_CLASS} style={style} data-dropdown-open data-data-workspace-portal data-testid={menuTestId}>
          {typeof children === 'function' ? children(close) : children}
        </div>,
        document.body,
      )}
    </div>
  );
}

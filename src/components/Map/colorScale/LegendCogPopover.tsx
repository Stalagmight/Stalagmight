import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { IconButton } from '../../common/Button';
import { SettingsIcon } from '../../common/icons';
import { useAnchoredFixedMenu } from '../../../hooks/useAnchoredFixedMenu';
import { useDismissableLayer } from '../../../hooks/useDismissableLayer';

export interface LegendCogPopoverProps {
  /** Test-id stem: `<id>-legend-settings-button`, `color-scale-popover-<id>`. */
  id: string;
  /** The popover's heading and accessible name. */
  title: string;
  width: number;
  /** An embedded cog shares the card background and opens beside the card. */
  cardRef?: RefObject<HTMLDivElement | null>;
  /** Runs whenever the popover closes (outside click, Escape, the cog), to end
   *  any preview it started. */
  onClose: () => void;
  /** The popover body, rendered only while open. `popRef` is the popover
   *  element (for menus that must portal inside it). */
  children: (popRef: RefObject<HTMLDivElement | null>) => ReactNode;
}

/**
 * The small cog beside or inside a map legend and the popover it opens. The popover
 * renders into document.body (the legend sits in a z-index:1 box the side
 * panels and data table would paint over) and closes on an outside click or
 * Escape.
 */
export function LegendCogPopover({ id, title, width, cardRef, onClose, children }: LegendCogPopoverProps) {
  const { t } = useTranslation();
  const buttonLabel = cardRef ? title : t('map.colorScale.settingsButton');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const cogRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const openRef = useRef(false);
  openRef.current = open;

  // The placement hook reads the toolbar / status-bar heights as CSS variables
  // inherited from the app root, which a body-level element no longer
  // inherits, so carry them over.
  const [chromeVars, setChromeVars] = useState<CSSProperties>({});
  const openPopover = () => {
    const el = cogRef.current;
    if (el) {
      const cs = getComputedStyle(el);
      setChromeVars({
        '--toolbar-h': cs.getPropertyValue('--toolbar-h'),
        '--statusbar-h': cs.getPropertyValue('--statusbar-h'),
      } as CSSProperties);
    }
    setOpen(true);
  };

  const close = () => {
    setOpen(false);
    onCloseRef.current();
  };

  // Reposition when the editor or its anchor changes size.
  const [contentKey, setContentKey] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bodyRef.current;
    if (!open || !el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setContentKey((k) => k + 1));
    ro.observe(el);
    const card = cardRef?.current;
    if (card) {
      ro.observe(card);
      // The slot stretches to the map's right edge. A wider neighboring
      // legend shrinks the slot and moves the card without resizing it.
      const slot = card.closest('[data-legend-slot]');
      if (slot) ro.observe(slot);
    }
    return () => ro.disconnect();
  }, [open, cardRef]);
  const style = useAnchoredFixedMenu(open, cogRef, popRef, {
    align: 'center',
    besideRef: cardRef,
    gap: 6,
    width,
    remeasureKey: contentKey,
    scrollRef,
  });
  useDismissableLayer({ open, onDismiss: close, contains: [wrapRef, popRef], survivesUnrelatedScroll: true });

  // Escape closes the popover (an inner field or the palette list claims it
  // first by stopping it). The global Escape handler stands down while any
  // [data-dropdown-open] is present, so it does not also clear the selection.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // close only touches local state and the latest onClose.
  }, [open]);

  // Closed by unmounting (the legend went away): still end any preview.
  useEffect(
    () => () => {
      if (openRef.current) onCloseRef.current();
    },
    [],
  );

  return (
    <div
      ref={wrapRef}
      onMouseDown={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onWheel={(e) => e.stopPropagation()}
    >
      <div ref={cogRef}>
        <IconButton
          icon={<SettingsIcon size={14} />}
          size="sm"
          variant="ghost"
          active={open}
          tooltip={buttonLabel}
          aria-label={buttonLabel}
          aria-expanded={open}
          onClick={() => (open ? close() : openPopover())}
          className={cardRef ? 'map-legend-action' : 'map-legend-card map-legend-action'}
          data-testid={`${id}-legend-settings-button`}
        />
      </div>
      {open && createPortal(
        <div
          ref={popRef}
          role="dialog"
          aria-label={title}
          className="z-50 flex flex-col rounded border border-border bg-panel shadow-lg text-text-primary"
          style={{ ...chromeVars, ...style }}
          data-dropdown-open
          onMouseDown={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          data-testid={`color-scale-popover-${id}`}
        >
          {/* An inner scroller, not the popover itself: menus portalled into
              the popover (the palette list) are position: fixed, and WebKit
              clips those to a scrolling ancestor. */}
          <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto p-2">
            <div ref={bodyRef} className="flex flex-col gap-2">
              <span className="text-xs font-medium">{title}</span>
              {children(popRef)}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

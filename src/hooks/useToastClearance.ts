/**
 * Keep the floating toasts above an area at the bottom of the window: its
 * distance from the window's bottom edge to its own top is registered with
 * `ToastStack` for as long as it is mounted, and follows its size.
 */
import { useEffect, type RefObject } from 'react';
import { useUIStore } from '../store/uiStore';

export function useToastClearance(ref: RefObject<HTMLElement | null>, owner: string): void {
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const { registerToastBottomOffset, unregisterToastBottomOffset } = useUIStore.getState();
    const report = () => {
      const px = Math.max(0, Math.round(window.innerHeight - el.getBoundingClientRect().top));
      if (useUIStore.getState().toastBottomOffsets[owner] !== px) registerToastBottomOffset(owner, px);
    };
    const ro = new ResizeObserver(report);
    ro.observe(el);
    // What is below it can change height too: the UI scale, or a footer that
    // wraps, which moves this area without resizing it but shrinks its parent.
    ro.observe(document.documentElement);
    if (el.parentElement) ro.observe(el.parentElement);
    window.addEventListener('resize', report);
    report();
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', report);
      unregisterToastBottomOffset(owner);
    };
  }, [ref, owner]);
}

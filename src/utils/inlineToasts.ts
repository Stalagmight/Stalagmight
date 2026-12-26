/**
 * Warnings a view draws in its own layout instead of the floating toast stack.
 *
 * `showToast` stays the one way to raise a message, and `ToastStack` stays its
 * clock and its live region. While a view has registered keys
 * (`uiStore.inlineToastKeys`), the stack leaves the warnings and errors under
 * those keys to it. The Data workspace does this (`DataNotices`): a warning
 * about the table sits in a row above its counts and covers nothing (#926).
 */
import type { ToastItem } from '../store/uiStore';

/** Marks an element drawing inline toasts: pointer or focus in it pauses the clock. */
export const INLINE_TOAST_SELECTOR = '[data-inline-toasts]';

export function isInlineToast(item: Pick<ToastItem, 'key' | 'kind'>, keys: readonly string[]): boolean {
  return (item.kind === 'warning' || item.kind === 'error') && keys.includes(item.key);
}

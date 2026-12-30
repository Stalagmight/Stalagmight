/**
 * The Data workspace's own warnings, in a row between the table and its counts
 * (#926): a refused paste, a value it could not take, a failed command. They
 * are the ordinary toasts of `DATA_NOTICE_KEYS` in another place: raised with
 * `showToast`, timed, paused and announced by `ToastStack`. The row takes its
 * height from the bottom of the table, so the headings and the rows being read
 * stay where they are and nothing is covered.
 *
 * Ongoing conditions are not notices: read-only is `DataReadOnlyBanner` and a
 * sort is `DataSortBar`, both there until the condition ends.
 */
import { useLayoutEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore, type ToastItem } from '../../store/uiStore';
import { isInlineToast } from '../../utils/inlineToasts';
import { proseToPlain } from '../../utils/prose';
import { DATA_NOTICE_KEYS, DATA_REFUSAL_KEYS } from '../../utils/toastKeys';
import { Prose } from '../common/Prose';
import { AlertCircleIcon, AlertTriangleIcon, CloseIcon } from '../common/icons';
import { gridScroller } from './gridView';

function Notice({ item }: { item: ToastItem }) {
  const { t } = useTranslation();
  const error = item.kind === 'error';
  const Icon = error ? AlertCircleIcon : AlertTriangleIcon;
  return (
    <div
      className={`flex shrink-0 items-start gap-2 border-l-4 py-1 pl-2.5 pr-2 text-xs leading-5 ${
        error ? 'border-error bg-error-10 text-text-primary' : 'border-warning bg-warning-10 text-warning-text'
      }`}
      data-testid="data-notice"
      data-toast-key={item.key}
      data-toast-kind={item.kind}
    >
      <Icon size={14} className={`mt-[3px] shrink-0 ${error ? 'text-error' : 'text-warning-text'}`} />
      {/* aria-hidden: ToastStack's live region has already said it. */}
      <span className="min-w-0 flex-1 break-words" aria-hidden="true">
        <Prose text={item.message} />
      </span>
      <button
        type="button"
        className="mt-px flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-text-secondary hover:bg-hover hover:text-text-primary"
        aria-label={t('common.toast.dismiss', { message: proseToPlain(item.message) })}
        // The keyboard stays in the table for a press of the mouse, and goes
        // back to it when the button it was on is gone.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          const button = e.currentTarget;
          if (document.activeElement === button) {
            gridScroller(button.closest<HTMLElement>('[data-testid="data-workspace"]'))?.focus({ preventScroll: true });
          }
          useUIStore.getState().dismissToast(item.id);
        }}
        data-testid={`data-notice-dismiss-${item.key}`}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  );
}

/** A later toast says it again, or says how it went the next time. */
function isSuperseded(item: ToastItem, toasts: readonly ToastItem[]): boolean {
  return toasts.some(
    (t) => t.key === item.key && t.id > item.id && !t.leaving && (DATA_REFUSAL_KEYS.includes(t.key) || t.message === item.message),
  );
}

export function DataNotices() {
  const toasts = useUIStore((s) => s.toasts);
  // A dialog covers the row: what comes up while one is open floats over it, as
  // a toast does. The map's context menu covers nothing.
  const covered = useUIStore((s) => s.activeDialog !== null && s.activeDialog !== 'context-menu');
  useLayoutEffect(() => {
    const { setInlineToastKeys } = useUIStore.getState();
    setInlineToastKeys(covered ? [] : DATA_NOTICE_KEYS);
    return () => setInlineToastKeys([]);
  }, [covered]);

  const live = covered ? [] : toasts.filter((item) => !item.leaving && isInlineToast(item, DATA_NOTICE_KEYS));
  const superseded = live.filter((item) => isSuperseded(item, toasts));
  useLayoutEffect(() => {
    for (const item of superseded) useUIStore.getState().dismissToast(item.id);
  });
  // The latest first: it is the one just caused, and the row scrolls when full.
  const notices = live.filter((item) => !superseded.includes(item)).reverse();
  if (notices.length === 0) return null;
  return (
    // Capped, so a long list of renamed stations never takes the table's place.
    <div className="flex max-h-28 shrink-0 flex-col overflow-y-auto border-t border-border bg-panel" data-inline-toasts data-testid="data-notices">
      {notices.map((item) => (
        <Notice key={item.id} item={item} />
      ))}
    </div>
  );
}

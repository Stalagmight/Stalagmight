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
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useUIStore, type ToastItem } from '../../store/uiStore';
import { isInlineToast } from '../../utils/inlineToasts';
import { proseToPlain } from '../../utils/prose';
import { DATA_NOTICE_KEYS } from '../../utils/toastKeys';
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
      <Icon size={14} className={`mt-[3px] shrink-0 ${error ? 'text-error' : 'text-warning'}`} />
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

export function DataNotices() {
  const toasts = useUIStore((s) => s.toasts);
  useEffect(() => {
    const { setInlineToastKeys } = useUIStore.getState();
    setInlineToastKeys(DATA_NOTICE_KEYS);
    return () => setInlineToastKeys([]);
  }, []);
  const notices = toasts.filter((item) => !item.leaving && isInlineToast(item, DATA_NOTICE_KEYS));
  if (notices.length === 0) return null;
  return (
    // Capped, so a long list of renamed stations never takes the table's place.
    <div className="flex max-h-28 shrink-0 flex-col overflow-y-auto border-t border-border bg-panel" data-inline-toasts data-testid="data-notices">
      {notices.map((item) => (
        <Notice key={item.key} item={item} />
      ))}
    </div>
  );
}

/**
 * The Data workspace's notice row (#926): the table's warnings between the rows
 * and the counts instead of in a toast over them, on the toast stack's clock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n';
import { ToastStack } from '../../common/ToastStack';
import { useUIStore } from '../../../store/uiStore';
import { TOAST_KEYS } from '../../../utils/toastKeys';
import { DataNotices } from '../DataNotices';

const show = (...args: Parameters<ReturnType<typeof useUIStore.getState>['showToast']>) =>
  act(() => useUIStore.getState().showToast(...args));
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const notices = () => screen.queryAllByTestId('data-notice').map((el) => el.textContent);
const floating = () => screen.queryAllByTestId('toast').map((el) => el.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  act(() => useUIStore.setState({ toasts: [], inlineToastKeys: [] }));
});
afterEach(() => vi.useRealTimers());

const renderBoth = () =>
  render(
    <>
      <div data-testid="data-workspace">
        <div role="grid" tabIndex={0} data-testid="grid" />
        <DataNotices />
      </div>
      <ToastStack />
    </>,
  );

describe('DataNotices', () => {
  it("shows a table warning in the row and not in the stack, announced once by the stack's live region", () => {
    renderBoth();
    expect(screen.queryByTestId('data-notices')).toBeNull();
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    expect(notices()).toEqual(['Nothing pasted.']);
    expect(floating()).toEqual([]);
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing pasted.');
    expect(screen.getByTestId('data-notice').querySelector('[aria-hidden="true"]:not(svg)')).toHaveTextContent('Nothing pasted.');
  });

  it('leaves a success, and what the table did not raise, to the toasts', () => {
    renderBoth();
    show('Pasted 4 cells', TOAST_KEYS.DATA_TABLE_PASTE, 'success');
    show('Upload failed', TOAST_KEYS.SPELEODB_PUBLISH, 'error');
    expect(notices()).toEqual([]);
    expect(floating()).toEqual(['Pasted 4 cells', 'Upload failed']);
  });

  it('expires when its toast would have, and not while the pointer is on it', () => {
    renderBoth();
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    pass(7000);
    expect(notices()).toHaveLength(1);
    const move = typeof PointerEvent === 'function' ? 'pointermove' : 'mousemove';
    act(() => void screen.getByTestId('data-notice').dispatchEvent(new MouseEvent(move, { bubbles: true, clientX: 5, clientY: 5 })));
    pass(20_000);
    expect(notices()).toHaveLength(1);
    act(() => void document.body.dispatchEvent(new MouseEvent(move, { bubbles: true, clientX: 900, clientY: 5 })));
    pass(8400);
    expect(notices()).toHaveLength(1);
    pass(200);
    expect(notices()).toHaveLength(0);
  });

  it('waits while the keyboard is on its button, and goes back to the grid with it', () => {
    renderBoth();
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    const dismiss = screen.getByRole('button', { name: /Nothing pasted\./ });
    act(() => dismiss.focus());
    pass(20_000);
    expect(notices()).toHaveLength(1);
    fireEvent.click(dismiss);
    expect(notices()).toHaveLength(0);
    expect(screen.getByTestId('grid')).toHaveFocus();
  });

  it('a press of the mouse on dismiss leaves the keyboard where it is', () => {
    renderBoth();
    act(() => screen.getByTestId('grid').focus());
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    const dismiss = screen.getByRole('button', { name: /Nothing pasted\./ });
    expect(fireEvent.mouseDown(dismiss)).toBe(false);
    fireEvent.click(dismiss);
    expect(screen.getByTestId('grid')).toHaveFocus();
  });

  it('one place per kind of message: the next one replaces the last, and a success clears it', () => {
    renderBoth();
    show('1 skipped', TOAST_KEYS.DATA_TABLE_PASTE, 'warning');
    pass(3000);
    show('2 skipped', TOAST_KEYS.DATA_TABLE_PASTE, 'warning');
    expect(notices()).toEqual(['2 skipped']);
    show('Undo failed', TOAST_KEYS.UNDO_FAILED, 'error');
    expect(notices()).toEqual(['2 skipped', 'Undo failed']);
    pass(3000);
    show('Pasted 4 cells', TOAST_KEYS.DATA_TABLE_PASTE, 'success');
    expect(notices()).toEqual(['Undo failed']);
    expect(floating()).toEqual(['Pasted 4 cells']);
  });

  it('takes no slot of the stack: toasts that follow do not push it out', () => {
    renderBoth();
    act(() => useUIStore.setState({ toastCapacity: 2 }));
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    show('one', 'a', 'info');
    show('two', 'b', 'info');
    expect(notices()).toHaveLength(1);
    expect(useUIStore.getState().toasts.filter((t) => t.leaving)).toEqual([]);
  });

  it('hands a warning still running to the stack when Data is left', () => {
    const { rerender } = renderBoth();
    show('Nothing pasted.', TOAST_KEYS.DATA_RECORD_WARNING, 'warning');
    rerender(
      <>
        <div data-testid="data-workspace" />
        <ToastStack />
      </>,
    );
    expect(floating()).toEqual(['Nothing pasted.']);
    pass(8600);
    expect(floating()).toEqual([]);
  });
});

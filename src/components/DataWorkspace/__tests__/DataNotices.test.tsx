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
  act(() => useUIStore.setState({ toasts: [], inlineToastKeys: [], activeDialog: null, toastCapacity: 5 }));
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

  it('a refusal gives way to the next outcome of its kind, good or bad', () => {
    renderBoth();
    show('1 skipped', TOAST_KEYS.DATA_TABLE_PASTE, 'warning');
    pass(3000);
    show('2 skipped', TOAST_KEYS.DATA_TABLE_PASTE, 'warning');
    expect(notices()).toEqual(['2 skipped']);
    show('Undo failed', TOAST_KEYS.UNDO_FAILED, 'error');
    // The latest first.
    expect(notices()).toEqual(['Undo failed', '2 skipped']);
    pass(3000);
    show('Pasted 4 cells', TOAST_KEYS.DATA_TABLE_PASTE, 'success');
    expect(notices()).toEqual(['Undo failed']);
    expect(floating()).toEqual(['Pasted 4 cells']);
  });

  it('a report of what happened stays beside the next one, unless it says the same', () => {
    renderBoth();
    show('5 is now 5a', TOAST_KEYS.STATION_IDENTITIES, 'warning');
    pass(2000);
    show('7 is now 7a', TOAST_KEYS.STATION_IDENTITIES, 'warning');
    expect(notices()).toEqual(['7 is now 7a', '5 is now 5a']);
    pass(2000);
    show('7 is now 7a', TOAST_KEYS.STATION_IDENTITIES, 'warning');
    expect(notices()).toEqual(['7 is now 7a', '5 is now 5a']);
  });

  it('takes over what is still running when Data is entered, two of a kind included', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = render(<ToastStack />);
    show('First failure', TOAST_KEYS.COMMAND_FAILED, 'error');
    pass(1500);
    show('Second failure', TOAST_KEYS.COMMAND_FAILED, 'error');
    expect(floating()).toHaveLength(2);
    unmount();
    renderBoth();
    expect(notices()).toEqual(['Second failure', 'First failure']);
    expect(floating()).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: /First failure/ }));
    expect(notices()).toEqual(['Second failure']);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it('floats over a dialog, which would cover the row; not for the context menu', () => {
    renderBoth();
    show('Read-only', TOAST_KEYS.EDIT_DISABLED, 'warning');
    act(() => useUIStore.setState({ activeDialog: 'new-line' as never }));
    expect(notices()).toEqual([]);
    expect(floating()).toEqual(['Read-only']);
    act(() => useUIStore.setState({ activeDialog: 'context-menu' as never }));
    expect(notices()).toEqual(['Read-only']);
    act(() => useUIStore.setState({ activeDialog: null }));
    expect(notices()).toEqual(['Read-only']);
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

  it("stays within the stack's cap when its messages move there", () => {
    // No stack here: it would measure a capacity of its own.
    const { rerender } = render(<DataNotices />);
    act(() => useUIStore.setState({ toastCapacity: 2 }));
    show('one', 'a', 'info');
    show('two', 'b', 'info');
    show('Undo failed', TOAST_KEYS.UNDO_FAILED, 'error');
    rerender(<div data-testid="data-workspace" />);
    expect(useUIStore.getState().toasts.filter((t) => !t.leaving).map((t) => t.message)).toEqual(['two', 'Undo failed']);
  });
});

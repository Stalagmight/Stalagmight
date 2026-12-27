/**
 * Component test - a refused delete does not silently close as success.
 *
 * A backend refusal (a read-only or SpeleoDB-locked project) comes back as a
 * result, not a rejection: every path checks `result.success`, surfaces the
 * error and keeps the dialog open; a thrown transport error is caught the same
 * way. The focus starts on Cancel.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../utils/telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/telemetry')>()),
  trackDialogComplete: vi.fn(),
}));

import ConfirmDialog from './ConfirmDialog';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { CommandResult } from '../../types/commands';
import { accessibleText } from '../../test/accessibleText';

const LINE_ID = 1;
const SHOT_ID = 2;

let deleteLastShotAndLine: ReturnType<typeof vi.fn>;
let closeDialog: ReturnType<typeof vi.fn>;
let clearSelection: ReturnType<typeof vi.fn>;

beforeEach(() => {
  // jsdom lays nothing out, and the dialog focuses only what has a layout.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  deleteLastShotAndLine = vi.fn();
  closeDialog = vi.fn();
  clearSelection = vi.fn();
  useProjectStore.setState({ deleteLine: vi.fn(), deleteLastShotAndLine });
  useUIStore.setState({
    activeDialog: 'confirm-delete', // the success path only closes if still active
    closeDialog,
    clearSelection,
    dialogData: { type: 'last-shot', lineId: LINE_ID, shotId: SHOT_ID },
  });
});

describe('ConfirmDialog refusal', () => {
  it('starts on Cancel, so Delete then Enter deletes nothing', async () => {
    render(<ConfirmDialog />);
    await waitFor(() => expect(screen.getByTestId('confirm-dialog-cancel')).toHaveFocus());
  });

  it('surfaces a refused delete and keeps the dialog open (does not close/clear)', async () => {
    deleteLastShotAndLine.mockResolvedValue({
      success: false,
      error: 'Project is read-only',
    } as CommandResult);

    render(<ConfirmDialog />);
    fireEvent.click(screen.getByText('Delete'));

    expect(await screen.findByText('Project is read-only')).toBeInTheDocument();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
  });

  it('surfaces a thrown transport error instead of leaving the click dead', async () => {
    deleteLastShotAndLine.mockRejectedValue(new Error('IPC channel closed'));

    render(<ConfirmDialog />);
    fireEvent.click(screen.getByText('Delete'));

    expect(await screen.findByTestId('delete-error')).toHaveTextContent('IPC channel closed');
    expect(closeDialog).not.toHaveBeenCalled();
    expect(clearSelection).not.toHaveBeenCalled();
  });

  it('closes on a successful delete', async () => {
    deleteLastShotAndLine.mockResolvedValue({ success: true, error: null } as CommandResult);

    render(<ConfirmDialog />);
    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() => expect(closeDialog).toHaveBeenCalled());
    expect(clearSelection).toHaveBeenCalled();
  });

  it('does not close a now-different dialog if this one was dismissed mid-flight', async () => {
    // The user dismisses the confirm dialog (activeDialog moves on) while the delete
    // IPC is still in flight. closeDialog is global UI state, so the late success-path
    // close must NOT fire -- otherwise it would close whatever dialog is open now.
    deleteLastShotAndLine.mockImplementation(async () => {
      useUIStore.setState({ activeDialog: 'edit-line' });
      return { success: true, error: null } as CommandResult;
    });

    render(<ConfirmDialog />);
    fireEvent.click(screen.getByText('Delete'));

    await waitFor(() => expect(clearSelection).toHaveBeenCalled());
    expect(closeDialog).not.toHaveBeenCalled();
  });
});

/**
 * Demo finding I-9: the Delete Line confirm said "this line" and never named
 * it, so a right-click on a crowded map gave no check of what would go. It now
 * names the line with its shot count and length. Injection: restoring the old
 * fixed message fails the first case.
 */
describe('ConfirmDialog names the line it deletes (I-9)', () => {
  const shot = (length: number) => ({ id: length, length });
  /** The message as a screen reader reads it, after checking the line is a pill (RS-PROSE). */
  const message = () => {
    const el = screen.getByTestId('confirm-dialog-message');
    expect(el.querySelector('.sh-ppill[data-prose-kind="line"]')).not.toBeNull();
    return accessibleText(el);
  };
  beforeEach(() => {
    useProjectStore.setState({
      project: {
        lines: [
          { id: 4, name: 'Upstream Side', shots: [shot(5.5), shot(7.5)] },
          { id: 5, name: 'Sump Tail', shots: [shot(3)] },
          { id: 6, name: null, shots: [] },
        ],
      },
    } as never);
  });

  it('says which line, how many shots and how long', () => {
    useUIStore.setState({ dialogData: { type: 'line', lineId: 4 } });
    render(<ConfirmDialog />);
    expect(message()).toBe('Delete the line "Upstream Side" and its 2 shots (13.0 m)?');
    // The pill draws the bare name; the quotes are the plain words'.
    expect(screen.getByTestId('confirm-dialog-message').querySelector('[aria-hidden="true"]')!.textContent).toBe(
      'Upstream Side',
    );
  });

  it('counts one shot as one, and names a line with no shots alone', () => {
    useUIStore.setState({ dialogData: { type: 'line', lineId: 5 } });
    const { unmount } = render(<ConfirmDialog />);
    expect(message()).toBe('Delete the line "Sump Tail" and its 1 shot (3.0 m)?');
    unmount();
    useUIStore.setState({ dialogData: { type: 'line', lineId: 6 } });
    render(<ConfirmDialog />);
    expect(message()).toMatch(/^Delete the line ".+"\?$/);
  });

  it('names the line the last shot takes with it', () => {
    useUIStore.setState({ dialogData: { type: 'last-shot', lineId: 5, shotId: 3 } });
    render(<ConfirmDialog />);
    expect(message()).toMatch(/^Shot .+ is the only shot of its line\. Deleting it will remove the entire line "Sump Tail"\.$/);
  });
});

describe('a caller message of null (RS-PROSE delta fix 6)', () => {
  // A caller may pass `message: null` for "no message of mine": the default
  // is shown, as before the prose change. Since 597213295 null reached
  // proseValue and <Prose>, which threw. Injection: test `!== undefined` again.
  it('shows the default message, and a message of its own is cleaned of markers', () => {
    useUIStore.setState({ dialogData: { type: 'line', lineId: LINE_ID, message: null } });
    expect(() => render(<ConfirmDialog />)).not.toThrow();
    expect(screen.getByTestId('confirm-dialog-message').textContent).not.toBe('');
    cleanup();
    useUIStore.setState({ dialogData: { type: 'line', lineId: LINE_ID, message: 'Delete \u0001x\u0002 now?' } });
    render(<ConfirmDialog />);
    expect(screen.getByTestId('confirm-dialog-message').textContent).toBe('Delete x now?');
  });
});

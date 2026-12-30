/**
 * Regression tests for CorruptionRecoveryDialog `handleSalvage` (U-01):
 * - empty `linesJson: "[]"` or `null` shows "Salvage Failed", never green "Data Exported"
 * - cancelling the OS save dialog returns cleanly to the 'choose' step (not blank 'result')
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));
const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../utils/ipc')>()),
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));
const saveDialog = vi.fn();
vi.mock('../../../utils/fileDialogs', () => ({
  saveDialog: (...args: unknown[]) => saveDialog(...args),
}));
import CorruptionRecoveryDialog from '../CorruptionRecoveryDialog';
import { useUIStore } from '../../../store/uiStore';

const closeDialog = vi.fn();
const PATH = '/caves/Broken.stalx';

beforeEach(() => {
  vi.clearAllMocks();
  useUIStore.setState({ closeDialog, dialogData: { corruptPath: PATH, mode: 'recovery' } } as never);
});

describe('CorruptionRecoveryDialog handleSalvage (U-01)', () => {
  it('shows Salvage Failed when backend returns empty linesJson "[]"', async () => {
    invokeIpc.mockResolvedValueOnce({
      lineCount: 0,
      shotCount: 0,
      mergeCount: 0,
      linesJson: '[]',
      fullProjectJson: null,
      errors: ['No lines recovered'],
    });

    render(<CorruptionRecoveryDialog />);
    fireEvent.click(screen.getByTestId('recovery-export-salvage'));

    await waitFor(() => {
      expect(screen.getByText('Salvage Failed')).toBeTruthy();
    });
    expect(screen.queryByText('Data Exported')).toBeNull();
    expect(saveDialog).not.toHaveBeenCalled();
    expect(invokeIpc).toHaveBeenCalledTimes(1);
  });

  it('returns to the choose step when the user cancels the save dialog', async () => {
    invokeIpc.mockResolvedValueOnce({
      lineCount: 1,
      shotCount: 2,
      mergeCount: 0,
      linesJson: '[{"name":"L1"}]',
      fullProjectJson: null,
      errors: [],
    });
    saveDialog.mockResolvedValueOnce(null);

    render(<CorruptionRecoveryDialog />);
    fireEvent.click(screen.getByTestId('recovery-export-salvage'));

    await waitFor(() => {
      expect(saveDialog).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(screen.getByTestId('recovery-export-salvage')).toBeTruthy();
    });
    expect(screen.queryByText('Data Exported')).toBeNull();
    expect(screen.queryByText('Salvage Failed')).toBeNull();
  });

  it('writes salvaged JSON and shows Data Exported on success', async () => {
    invokeIpc.mockResolvedValueOnce({
      lineCount: 1,
      shotCount: 2,
      mergeCount: 0,
      linesJson: null,
      fullProjectJson: '{"format":"stalx","version":2}',
      errors: [],
    });
    saveDialog.mockResolvedValueOnce('/tmp/salvaged.json');
    invokeIpc.mockResolvedValueOnce(undefined);

    render(<CorruptionRecoveryDialog />);
    fireEvent.click(screen.getByTestId('recovery-export-salvage'));

    await waitFor(() => {
      expect(screen.getByText('Data Exported')).toBeTruthy();
    });
    expect(invokeIpc).toHaveBeenLastCalledWith(
      'save_salvaged_data',
      { source: PATH, path: '/tmp/salvaged.json', content: '{"format":"stalx","version":2}' },
      expect.any(Object),
    );
    expect(screen.getByText(/change the end of its name from \.json to \.stalx/)).toBeTruthy();
  });

  it('falls back to non-empty linesJson when fullProjectJson is empty object', async () => {
    invokeIpc.mockResolvedValueOnce({
      lineCount: 1,
      shotCount: 12,
      mergeCount: 3,
      linesJson: '[{"name":"L1"}]',
      fullProjectJson: '{}',
      errors: [],
    });
    saveDialog.mockResolvedValueOnce('/tmp/lines.json');
    invokeIpc.mockResolvedValueOnce(undefined);

    render(<CorruptionRecoveryDialog />);
    fireEvent.click(screen.getByTestId('recovery-export-salvage'));

    await waitFor(() => {
      expect(screen.getByText('Data Exported')).toBeTruthy();
    });
    expect(invokeIpc).toHaveBeenLastCalledWith(
      'save_salvaged_data',
      { source: PATH, path: '/tmp/lines.json', content: '[{"name":"L1"}]' },
      expect.any(Object),
    );
    // Only what is in the saved file is claimed.
    const message = screen.getByText(/Recovered: 1 line\(s\)/);
    expect(message).not.toHaveTextContent(/shot\(s\)|merge\(s\)/);
    expect(message).toHaveTextContent('Only the list of lines could be saved');
    // A bare list of lines is no project: no advice on how to open it.
    expect(screen.queryByText(/\.stalx/)).toBeNull();
  });

  it('offers retry when the atomic write fails', async () => {
    invokeIpc.mockResolvedValueOnce({ linesJson: '[{"name":"L1"}]', errors: [] });
    saveDialog.mockResolvedValueOnce('/tmp/lines.json');
    invokeIpc.mockRejectedValueOnce('Could not replace the export.');

    render(<CorruptionRecoveryDialog />);
    fireEvent.click(screen.getByTestId('recovery-export-salvage'));

    expect(await screen.findByText('Could not replace the export.')).toBeTruthy();
    expect(screen.queryByText('Data Exported')).toBeNull();
    fireEvent.click(screen.getByTestId('recovery-result-retry'));
    expect(screen.getByTestId('recovery-export-salvage')).toBeTruthy();
  });
});

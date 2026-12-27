/** The banner for an app that was opened without installing it first. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import '../../i18n';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

import { RunLocationBanner } from '../RunLocationBanner';

beforeEach(() => {
  invokeIpcMock.mockReset();
});

describe('RunLocationBanner', () => {
  it.each([
    ['read_only_volume', 'read-only volume'],
    ['translocated', 'running a temporary copy'],
  ])('for %s says where the app runs and what to do about it', async (location, where) => {
    invokeIpcMock.mockResolvedValue(location);
    render(<RunLocationBanner />);

    const banner = await screen.findByRole('status');
    expect(banner).toHaveTextContent(where);
    expect(banner).toHaveTextContent(/drag (Stalagmight|the original app) to Applications and open it there/i);
    expect(banner).toHaveTextContent(/cannot update/i);
    if (location === 'read_only_volume') {
      expect(banner).toHaveTextContent(/save your work and quit before ejecting/i);
    }
  });

  it('stays away once dismissed', async () => {
    invokeIpcMock.mockResolvedValue('read_only_volume');
    const { rerender } = render(<RunLocationBanner />);
    await userEvent.click(await screen.findByTestId('run-location-dismiss-button'));
    rerender(<RunLocationBanner />);
    expect(screen.queryByTestId('run-location-banner')).not.toBeInTheDocument();
  });

  it('says nothing for an installed app, or when the question fails', async () => {
    invokeIpcMock.mockResolvedValueOnce('installed');
    const first = render(<RunLocationBanner />);
    await waitFor(() => expect(invokeIpcMock).toHaveBeenCalledTimes(1));
    expect(first.container).toBeEmptyDOMElement();
    first.unmount();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    invokeIpcMock.mockRejectedValueOnce(new Error('no backend'));
    const second = render(<RunLocationBanner />);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(second.container).toBeEmptyDOMElement();
    warn.mockRestore();
  });
});

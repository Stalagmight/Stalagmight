import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import '../../../i18n';
import { OfflineIndicator } from '../OfflineIndicator';
import { useNetworkStore } from '../../../store/networkStore';

describe('OfflineIndicator', () => {
  beforeEach(() => {
    useNetworkStore.setState({ isOnline: true, offlineReason: null, tileReloadGeneration: 0 });
  });

  afterEach(() => {
    cleanup();
  });

  it('renders nothing while online', () => {
    const { container } = render(<OfflineIndicator />);
    expect(container.firstChild).toBeNull();
  });

  it('renders Offline when the browser itself is offline', () => {
    useNetworkStore.setState({ isOnline: false, offlineReason: 'browser-offline' });
    render(<OfflineIndicator />);

    const indicator = screen.getByTestId('offline-indicator');
    expect(indicator).toHaveAttribute('data-offline-reason', 'browser-offline');
    expect(indicator).toHaveTextContent('Offline');
    expect(indicator).not.toHaveTextContent('?');
  });

  it('renders blocked-imagery label and pins firewall/antivirus details on click for timeout', () => {
    useNetworkStore.setState({ isOnline: false, offlineReason: 'timeout' });
    render(<OfflineIndicator />);

    const indicator = screen.getByTestId('offline-indicator');
    expect(indicator).toHaveAttribute('data-offline-reason', 'timeout');
    expect(indicator).toHaveTextContent('Map imagery unreachable');

    const trigger = screen.getByTestId('offline-indicator-trigger');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const tooltip = screen.getByTestId('offline-indicator-tooltip');
    expect(tooltip).toHaveTextContent(/firewall, antivirus, or network proxy/i);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('offline-indicator-tooltip')).toBeNull();
  });

  it('renders TLS-specific copy for tls transport failures', () => {
    useNetworkStore.setState({ isOnline: false, offlineReason: 'tls' });
    render(<OfflineIndicator />);

    const indicator = screen.getByTestId('offline-indicator');
    expect(indicator).toHaveAttribute('data-offline-reason', 'tls');
    expect(indicator).toHaveTextContent('Map imagery blocked');

    fireEvent.click(screen.getByTestId('offline-indicator-trigger'));
    const tooltip = screen.getByTestId('offline-indicator-tooltip');
    expect(tooltip).toHaveTextContent(/HTTPS scanning/i);
  });

  it('renders DNS-specific copy for dns transport failures', () => {
    useNetworkStore.setState({ isOnline: false, offlineReason: 'dns' });
    render(<OfflineIndicator />);

    fireEvent.click(screen.getByTestId('offline-indicator-trigger'));
    const tooltip = screen.getByTestId('offline-indicator-tooltip');
    expect(tooltip).toHaveTextContent(/server address couldn't be found/i);
  });

  it('shows details on hover and hides on mouse leave when not pinned', () => {
    useNetworkStore.setState({ isOnline: false, offlineReason: 'refused' });
    render(<OfflineIndicator />);

    const indicator = screen.getByTestId('offline-indicator');
    expect(screen.queryByTestId('offline-indicator-tooltip')).toBeNull();

    fireEvent.mouseEnter(indicator);
    expect(screen.getByTestId('offline-indicator-tooltip')).toHaveTextContent(
      /firewall, antivirus, or network proxy/i,
    );

    fireEvent.mouseLeave(indicator);
    expect(screen.queryByTestId('offline-indicator-tooltip')).toBeNull();
  });
});

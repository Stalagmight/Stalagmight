import { test, expect } from './fixtures/coverage';
import { setupMockedPage, createProject } from './helpers/app';

test.describe('Offline Cache Resilience', () => {
  test('shows offline status and maintains cache controls while connectivity changes', async ({ page }) => {
    test.setTimeout(60000);

    await setupMockedPage(page);
    await createProject(page, 'Offline Cache Scenario');

    await page.evaluate(() => {
      const setNetworkStatus = (window as unknown as Record<string, unknown>).__MOCK_SET_NETWORK_STATUS__;
      if (typeof setNetworkStatus !== 'function') {
        throw new Error('Network mock setter unavailable');
      }
      (setNetworkStatus as (status: boolean) => void)(false);
      window.dispatchEvent(new Event('offline'));
    });

    await expect(page.getByTestId('offline-indicator')).toBeVisible({ timeout: 10000 });

    await page.evaluate(() => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: {
          uiStore: { getState: () => { openDialog: (dialog: string) => void } };
        };
      }).__E2E_TEST__;
      e2e?.uiStore.getState().openDialog('settings');
    });

    await expect(page.getByTestId('settings-dialog')).toBeVisible({ timeout: 5000 });
    await page.getByTestId('settings-tab-cache').click();

    await expect(page.getByTestId('cache-stats')).toBeVisible({ timeout: 5000 });
    await expect(page.getByTestId('cache-tile-count')).not.toHaveText('0');

    await page.getByTestId('clear-cache-button').click();
    await expect(page.getByTestId('cache-tile-count')).toHaveText('0');

    await page.evaluate(() => {
      const setNetworkStatus = (window as unknown as Record<string, unknown>).__MOCK_SET_NETWORK_STATUS__;
      if (typeof setNetworkStatus !== 'function') {
        throw new Error('Network mock setter unavailable');
      }
      (setNetworkStatus as (status: boolean) => void)(true);
      window.dispatchEvent(new Event('online'));
    });

    await expect(page.getByTestId('offline-indicator')).toBeHidden({ timeout: 10000 });
  });

  test('surfaces blocked-imagery details on tile-transport-error while online and recovers on success (#833)', async ({ page }) => {
    test.setTimeout(60000);

    await setupMockedPage(page);
    await createProject(page, 'Blocked Imagery Scenario');

    // Keep browser online, make backend probe fail, and emit a typed tile-transport-error.
    await page.evaluate(() => {
      const w = window as unknown as {
        __MOCK_SET_NETWORK_STATUS__?: (status: boolean) => void;
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> };
      };
      w.__MOCK_SET_NETWORK_STATUS__?.(false);
      void w.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
        event: 'tile-transport-error',
        payload: { cause: 'timeout' },
      });
    });

    const indicator = page.getByTestId('offline-indicator');
    await expect(indicator).toBeVisible({ timeout: 5000 });
    await expect(indicator).toHaveAttribute('data-offline-reason', 'timeout');
    await expect(indicator).toContainText('Map imagery unreachable');

    // Clicking pins the actionable tooltip naming firewall / antivirus / proxy.
    await page.getByTestId('offline-indicator-trigger').click();
    const tooltip = page.getByTestId('offline-indicator-tooltip');
    await expect(tooltip).toBeVisible({ timeout: 5000 });
    await expect(tooltip).toContainText(/firewall, antivirus, or network proxy/i);

    // TLS cause switches to the certificate / HTTPS scanning hint.
    await page.evaluate(() => {
      const w = window as unknown as {
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> };
      };
      void w.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
        event: 'tile-transport-error',
        payload: { cause: 'tls' },
      });
    });
    await expect(indicator).toHaveAttribute('data-offline-reason', 'tls');
    await expect(indicator).toContainText('Map imagery blocked');
    await expect(tooltip).toContainText(/HTTPS scanning/i);

    // Recovery via tile-transport-success clears the indicator.
    await page.evaluate(() => {
      const w = window as unknown as {
        __MOCK_SET_NETWORK_STATUS__?: (status: boolean) => void;
        __TAURI_INTERNALS__?: { invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown> };
      };
      w.__MOCK_SET_NETWORK_STATUS__?.(true);
      void w.__TAURI_INTERNALS__?.invoke('plugin:event|emit', {
        event: 'tile-transport-success',
        payload: null,
      });
    });
    await expect(indicator).toBeHidden({ timeout: 5000 });
  });
});

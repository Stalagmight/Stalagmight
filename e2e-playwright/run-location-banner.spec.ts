import { test, expect } from './fixtures/coverage';
import { setupMockedPage, createProject, openSettingsFromMenu } from './helpers/app';

/**
 * A Mac that opened the app from its disk image: the banner is there from the
 * start screen on, stays over an open project, and returns on the next launch
 * after dismissal. About gives the same reason for not updating.
 */
test.describe('An app opened from its disk image', () => {
  test.beforeEach(async ({ page }) => {
    // Before the app loads: the banner asks once, as it mounts.
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).__MOCK_IPC_OVERRIDES__ = {
        get_run_location: 'read_only_volume',
        check_for_app_update: {
          status: { kind: 'not_installed' },
          current_version: '0.6.0',
          installs_on_quit: false,
        },
      };
    });
    await setupMockedPage(page);
  });

  test('says so until it is dismissed', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 656 });
    const banner = page.getByTestId('run-location-banner');
    await expect(banner).toContainText('read-only volume');

    const startFooterBox = await page.locator('[data-testid="global-view"] > footer').boundingBox();
    expect(startFooterBox).not.toBeNull();
    expect(startFooterBox!.y + startFooterBox!.height).toBeLessThanOrEqual(656);

    await createProject(page, 'Opened From The Image');
    await expect(banner).toBeVisible();

    const projectFooterBox = await page.getByTestId('status-bar').boundingBox();
    expect(projectFooterBox).not.toBeNull();
    expect(projectFooterBox!.y + projectFooterBox!.height).toBeLessThanOrEqual(656);

    await page.getByTestId('run-location-dismiss-button').click();
    await expect(banner).toHaveCount(0);

    await page.reload();
    await expect(banner).toBeVisible();
  });

  test('About says why it cannot update', async ({ page }) => {
    await page.getByTestId('run-location-dismiss-button').click();
    await openSettingsFromMenu(page);
    await page.getByTestId('settings-about-button').click();
    await page.getByTestId('about-check-updates').click();

    await expect(page.getByTestId('about-check-updates-result')).toContainText('Applications');
    await expect(page.getByTestId('update-banner')).toHaveCount(0);
  });
});

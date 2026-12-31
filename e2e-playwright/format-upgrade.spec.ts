import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject } from './helpers/app';

/**
 * An older-format project asks before it is upgraded
 * (docs/plans/2026-12-30_upgrade-gate.md): it opens read-only with the
 * prompt, Keep read-only leaves the banner's Upgrade button, and Upgrade
 * saves it in the new format, makes it editable and names the kept original.
 * A difference the conversion cannot explain is accepted only as "Upgrade
 * anyway"; a SpeleoDB-linked one waits until its server accepts the format.
 *
 * The mock answers through `__MOCK_SET_AWAITING_UPGRADE__`; the file status is
 * read once a project is open, so it is seeded before the project is created.
 */

type MockWindow = {
  __MOCK_SET_AWAITING_UPGRADE__: (
    view: { mismatch?: string | null; held_by_speleodb?: boolean; can_upgrade?: boolean } | null,
  ) => void;
  __MOCK_ACCEPT_FORMAT_UPGRADE_CALLS__: Array<{ acknowledgeMismatch: boolean }>;
  __MOCK_GET_SAVE_CALLS__: () => Array<{ command: string; path: string | null }>;
  __MOCK_SET_SPELEODB_ACCEPTS_V2__: (on: boolean) => void;
  __MOCK_SET_UPGRADE_SAVE_ERROR__: (error: string | null) => void;
};

const upgradeSaves = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as MockWindow).__MOCK_GET_SAVE_CALLS__().filter((c) => c.command === 'accept_format_upgrade'),
  );

const acceptCalls = (page: Page) =>
  page.evaluate(() => [...(window as unknown as MockWindow).__MOCK_ACCEPT_FORMAT_UPGRADE_CALLS__]);

test.describe('the format upgrade prompt', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
  });

  test('an older-format project asks, stays read-only until Upgrade, then names the kept original', async ({ page }) => {
    await page.evaluate(() => (window as unknown as MockWindow).__MOCK_SET_AWAITING_UPGRADE__({}));
    await createProject(page, 'Older Cave');

    const dialog = page.getByTestId('format-upgrade-dialog');
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId('format-upgrade-kept-where')).toContainText('/mock/backups');
    await page.getByTestId('format-upgrade-keep-read-only').click();
    await expect(dialog).toHaveCount(0);

    // Kept read-only: the banner keeps the question open, editing is off.
    const banner = page.getByTestId('format-upgrade-banner');
    await expect(banner).toBeVisible();
    await expect(page.getByTestId('read-only-file-banner')).toHaveCount(0);
    await expect(page.getByTestId('sections-add-button')).toBeDisabled();
    expect(await acceptCalls(page)).toEqual([]);

    await page.getByTestId('format-upgrade-banner-upgrade').click();
    await expect(dialog).toBeVisible();
    await page.getByTestId('format-upgrade-accept').click();

    await expect(dialog).toHaveCount(0);
    expect(await acceptCalls(page)).toEqual([{ acknowledgeMismatch: false }]);
    expect(await upgradeSaves(page)).toHaveLength(1);
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId('format-upgrade-kept-path')).toContainText('/mock/backups/');
    await expect(page.getByTestId('sections-add-button')).toBeEnabled();
    await page.getByTestId('format-upgrade-kept-dismiss').click();
    await expect(page.getByTestId('format-upgrade-kept-banner')).toHaveCount(0);
  });

  test('a difference the conversion cannot explain is accepted only as Upgrade anyway', async ({ page }) => {
    await page.evaluate(() =>
      (window as unknown as MockWindow).__MOCK_SET_AWAITING_UPGRADE__({
        mismatch: 'the conversion found 2 differences from the old version that no conversion rule explains',
      }),
    );
    await createProject(page, 'Mismatched Cave');

    await expect(page.getByTestId('format-upgrade-mismatch')).toContainText('2 differences');
    const accept = page.getByTestId('format-upgrade-accept');
    await expect(accept).toHaveText('Upgrade anyway');
    await accept.click();

    await expect(page.getByTestId('format-upgrade-dialog')).toHaveCount(0);
    expect(await acceptCalls(page)).toEqual([{ acknowledgeMismatch: true }]);
  });

  test('a SpeleoDB project waiting for the server says why and offers no upgrade', async ({ page }) => {
    await page.evaluate(() =>
      (window as unknown as MockWindow).__MOCK_SET_AWAITING_UPGRADE__({ held_by_speleodb: true, can_upgrade: false }),
    );
    await createProject(page, 'Linked Cave');

    await expect(page.getByTestId('format-upgrade-waits')).toContainText('SpeleoDB');
    await expect(page.getByTestId('format-upgrade-accept')).toHaveCount(0);
    await page.getByTestId('format-upgrade-close').click();
    await expect(page.getByTestId('format-upgrade-banner')).toContainText('SpeleoDB');
    await expect(page.getByTestId('format-upgrade-banner-upgrade')).toHaveCount(0);
    expect(await acceptCalls(page)).toEqual([]);
  });

  test('a SpeleoDB project is offered the upgrade once its server accepts the new format', async ({ page }) => {
    await page.evaluate(() => {
      const w = window as unknown as MockWindow;
      w.__MOCK_SET_AWAITING_UPGRADE__({ held_by_speleodb: true, can_upgrade: false });
      w.__MOCK_SET_SPELEODB_ACCEPTS_V2__(true);
    });
    await createProject(page, 'Linked Cave');

    // The open asks the server at once; the prompt then offers Upgrade.
    await page.getByTestId('format-upgrade-accept').click();
    await expect(page.getByTestId('format-upgrade-dialog')).toHaveCount(0);
    expect(await acceptCalls(page)).toEqual([{ acknowledgeMismatch: false }]);
    await expect(page.getByTestId('sections-add-button')).toBeEnabled();
  });

  test('an upgrade whose save fails leaves the project editable and says why', async ({ page }) => {
    await page.evaluate(() => {
      const w = window as unknown as MockWindow;
      w.__MOCK_SET_AWAITING_UPGRADE__({});
      w.__MOCK_SET_UPGRADE_SAVE_ERROR__('Failed to save project: the disk is full');
    });
    await createProject(page, 'Full Disk Cave');

    await page.getByTestId('format-upgrade-accept').click();

    await expect(page.getByTestId('format-upgrade-dialog')).toHaveCount(0);
    await expect(page.getByTestId('error-dialog')).toContainText('the disk is full');
    await expect(page.getByTestId('format-upgrade-kept-banner')).toHaveCount(0);
    await expect(page.getByTestId('format-upgrade-banner')).toHaveCount(0);
  });
});

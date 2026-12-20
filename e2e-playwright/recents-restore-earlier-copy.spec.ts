import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage } from './helpers/app';
import { recoveryBackupItems, systemCardTestId } from './helpers/testIds';

/**
 * Recent Projects: right-click a project, "Restore an earlier copy" (real-app
 * demo I-2). Each copy is listed in words with a local date and size, the raw
 * file name only in a tooltip; a click on a row only selects it, the sentence
 * under the list says what Restore does, and only Restore restores. The copy a
 * restore keeps is listed next time, so the restore can be undone.
 *
 * Uses the shared IPC mock's list_backups / restore_from_backup (no
 * overrides): every project has the original its first save kept, and a
 * restore adds `<project>.stalx.pre-restore` to the next listing.
 */

const ALPHA = '/projects/cave-alpha.stalx';
const ORIGINAL = '/mock/app-data/backups/cave-alpha.0123456789ab.20261120T101112.123456789Z.pre-v2.stalx';

async function openRestore(page: Page): Promise<void> {
  await page.getByTestId(systemCardTestId(ALPHA)).click({ button: 'right' });
  await page.getByTestId('context-menu-restore-backup').click();
  await expect(page.getByTestId('corruption-recovery-dialog')).toContainText('Restore an Earlier Copy');
  await expect(recoveryBackupItems(page).first()).toBeVisible();
}

async function restoreCalls(page: Page): Promise<Array<{ projectPath: string; backupPath: string }>> {
  return page.evaluate(() =>
    (window as unknown as { __MOCK_GET_RESTORE_CALLS__: () => Array<{ projectPath: string; backupPath: string }> })
      .__MOCK_GET_RESTORE_CALLS__(),
  );
}

test.describe('Recent Projects - Restore an earlier copy', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await expect(page.getByTestId('global-view')).toBeVisible({ timeout: 10000 });
  });

  test('lists the original in words, asks before restoring, then restores it @smoke', async ({ page }) => {
    await openRestore(page);
    const dialog = page.getByTestId('corruption-recovery-dialog');
    await expect(dialog).toContainText('Choose the copy to put back in place of cave-alpha.stalx.');

    const row = page.getByTestId('recovery-backup-row-0');
    await expect(row).toContainText('Original before the upgrade to the new format');
    await expect(row).toContainText('Nov 20, 2026');
    await expect(row).toContainText('184.3 kB');
    await expect(row).not.toContainText('pre-v2');
    await expect(row).toHaveAttribute('title', 'cave-alpha.0123456789ab.20261120T101112.123456789Z.pre-v2.stalx');

    const restore = page.getByTestId('recovery-backup-restore');
    await expect(restore).toBeDisabled();

    // One click on the row selects it and restores nothing.
    await row.click();
    await expect(recoveryBackupItems(page).first()).toBeChecked();
    await expect(page.getByTestId('recovery-backup-confirm')).toHaveText(
      'Replace cave-alpha.stalx with this copy? The current file is kept as cave-alpha.stalx.pre-restore ' +
        'and is listed here, so you can switch back.',
    );
    expect(await restoreCalls(page)).toEqual([]);

    await restore.click();
    await expect(dialog).toContainText('Restore Succeeded');
    await expect(dialog).toContainText('Restored the original from before the upgrade to the new format.');
    await expect(dialog).not.toContainText('/mock/app-data');
    expect(await restoreCalls(page)).toEqual([{ projectPath: ALPHA, backupPath: ORIGINAL }]);

    await page.getByTestId('recovery-result-close').click();
    await expect(dialog).toBeHidden();
  });

  test('Cancel closes without restoring', async ({ page }) => {
    await openRestore(page);
    await page.getByTestId('recovery-backup-row-0').click();
    await page.getByTestId('recovery-backup-cancel').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toBeHidden();
    expect(await restoreCalls(page)).toEqual([]);
  });

  test('the copy a restore kept is listed next, and restoring it swaps back', async ({ page }) => {
    await openRestore(page);
    await page.getByTestId('recovery-backup-row-0').click();
    await page.getByTestId('recovery-backup-restore').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toContainText('Restore Succeeded');
    await page.getByTestId('recovery-result-close').click();

    await openRestore(page);
    await expect(recoveryBackupItems(page)).toHaveCount(2);
    await expect(page.getByTestId('recovery-backup-row-0')).toContainText('The file as it was before the last restore');
    await expect(page.getByTestId('recovery-backup-row-1')).toContainText('Original before the upgrade to the new format');

    // Picking the original again warns that the kept copy is overwritten.
    await page.getByTestId('recovery-backup-row-1').click();
    await expect(page.getByTestId('recovery-backup-overwrite-warning')).toContainText(
      'The copy kept by the last restore',
    );
    await expect(page.getByTestId('recovery-backup-overwrite-warning')).toContainText(
      'is overwritten and cannot be restored afterwards.',
    );

    await page.getByTestId('recovery-backup-row-0').click();
    await expect(page.getByTestId('recovery-backup-overwrite-warning')).toHaveCount(0);
    await expect(page.getByTestId('recovery-backup-confirm')).toHaveText(
      'Put cave-alpha.stalx back as it was before the last restore? The two files swap places: the current ' +
        'file is kept as cave-alpha.stalx.pre-restore, so you can switch back.',
    );
    await page.getByTestId('recovery-backup-restore').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toContainText('swapped places');
    expect((await restoreCalls(page)).map((c) => c.backupPath)).toEqual([
      ORIGINAL,
      '/projects/cave-alpha.stalx.pre-restore',
    ]);
  });

  test('Restore -> Close updates card metadata immediately and invalidates only that project map cache (D6)', async ({ page }) => {
    const BETA = '/projects/cave-beta.stalx';
    const card = page.getByTestId(systemCardTestId(ALPHA));
    await expect(card).toContainText('Lines: 5');
    await expect(card).toContainText('Length: 1.3 km');

    // Seed map geometry cache for both ALPHA and BETA, and configure
    // list_recent_projects to return the smaller restored survey on refresh.
    await page.evaluate(({ alpha, beta }) => {
      const e2e = (window as any).__E2E_TEST__;
      const fakeGeom = () => ({
        origin: [-87.4631, 20.2137],
        shots: [
          { from: [-87.4631, 20.2137], to: [-87.462, 20.2137], kind: 'Normal', line_id: 1 },
        ],
      });
      e2e.globalViewStore.setState({
        geometryStates: new Map([
          [alpha, { state: 'loaded', geometry: fakeGeom() }],
          [beta, { state: 'loaded', geometry: fakeGeom() }],
        ]),
        geometryData: new Map([
          [alpha, fakeGeom()],
          [beta, fakeGeom()],
        ]),
      });

      const overrides = (window as any).__MOCK_IPC_OVERRIDES__ ?? {};
      overrides.list_recent_projects = [
        {
          name: 'Cave System Alpha',
          location: 'Yucatan, Mexico',
          file_path: alpha,
          modified_at: new Date().toISOString(),
          line_count: 1,
          total_length: 20.0,
          gps_center: [-87.4631, 20.2137],
          gps_bounds: null,
        },
        {
          name: 'Underwater Cave Beta',
          location: 'Florida, USA',
          file_path: beta,
          modified_at: new Date(Date.now() - 86400000).toISOString(),
          line_count: 3,
          total_length: 820.0,
          gps_center: [-82.4584, 29.6516],
          gps_bounds: null,
        },
      ];
      (window as any).__MOCK_IPC_OVERRIDES__ = overrides;
    }, { alpha: ALPHA, beta: BETA });

    await openRestore(page);
    await page.getByTestId('recovery-backup-row-0').click();
    await page.getByTestId('recovery-backup-restore').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toContainText('Restore Succeeded');

    await page.getByTestId('recovery-result-close').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toBeHidden();

    // Card reflects the restored survey immediately without manually refreshing.
    await expect(card).toContainText('Lines: 1');
    await expect(card).toContainText('Length: 20.0 m');

    // ALPHA's overview map geometry cache was invalidated; BETA's was preserved.
    const cacheAfter = await page.evaluate(({ alpha, beta }) => {
      const gv = (window as any).__E2E_TEST__.globalViewStore.getState();
      return {
        alphaHasData: gv.geometryData.has(alpha),
        alphaState: gv.getLoadingState(alpha),
        betaHasData: gv.geometryData.has(beta),
        betaState: gv.getLoadingState(beta),
      };
    }, { alpha: ALPHA, beta: BETA });

    expect(cacheAfter).toEqual({
      alphaHasData: false,
      alphaState: 'idle',
      betaHasData: true,
      betaState: 'loaded',
    });
  });

  test('failed restore preserves existing card metadata and overview map cache (D6)', async ({ page }) => {
    const card = page.getByTestId(systemCardTestId(ALPHA));
    await expect(card).toContainText('Lines: 5');

    await page.evaluate(({ alpha }) => {
      const e2e = (window as any).__E2E_TEST__;
      const fakeGeom = {
        origin: [-87.4631, 20.2137],
        shots: [
          { from: [-87.4631, 20.2137], to: [-87.462, 20.2137], kind: 'Normal', line_id: 1 },
        ],
      };
      e2e.globalViewStore.setState({
        geometryStates: new Map([[alpha, { state: 'loaded', geometry: fakeGeom }]]),
        geometryData: new Map([[alpha, fakeGeom]]),
      });
      const overrides = (window as any).__MOCK_IPC_OVERRIDES__ ?? {};
      overrides.restore_from_backup = { __throw: 'Restore failed: permission denied' };
      (window as any).__MOCK_IPC_OVERRIDES__ = overrides;
    }, { alpha: ALPHA });

    await openRestore(page);
    await page.getByTestId('recovery-backup-row-0').click();
    await page.getByTestId('recovery-backup-restore').click();
    await expect(page.getByTestId('corruption-recovery-dialog')).toContainText('Restore Failed');
    await page.getByTestId('recovery-result-close').click();

    await expect(card).toContainText('Lines: 5');
    const stillCached = await page.evaluate(({ alpha }) => {
      const gv = (window as any).__E2E_TEST__.globalViewStore.getState();
      return gv.geometryData.has(alpha) && gv.getLoadingState(alpha) === 'loaded';
    }, { alpha: ALPHA });
    expect(stillCached).toBe(true);
  });
});

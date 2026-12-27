import { test, expect, type Page } from './fixtures/coverage';
import { enterExportWorkspace, closeExportWorkspace, createLineViaStore, createProject, openSettingsFromMenu, selectDropdownOption, setupMockedPage } from './helpers/app';

/** Settings > Export holds what a map image export starts with, including after reopening the workspace. */

type ImageOptions = { format: string; dpi: number; show_penetration_labels: boolean; branching_threshold: number };

async function openExportSettings(page: Page): Promise<void> {
  await openSettingsFromMenu(page);
  await page.getByTestId('settings-tab-export').click();
  await expect(page.getByTestId('settings-panel-export')).toBeVisible();
}

async function saveSettings(page: Page): Promise<void> {
  await page.getByTestId('settings-save-button').click();
  await expect(page.getByTestId('settings-dialog')).toBeHidden();
}

/** Open the Export workspace on Map Image, with the label options unfolded. */
async function openImageExport(page: Page): Promise<void> {
  await enterExportWorkspace(page);
  await page.getByTestId('export-type-image').click();
  await page.getByTestId('export-labels-options-toggle').click();
}

/** Click Export and return the options the backend was asked to write. */
async function exportAndReadOptions(page: Page): Promise<ImageOptions> {
  await page.evaluate(() => {
    (window as unknown as { __E2E_MOCKS__: { clearLastExportImageArgs: () => void } }).__E2E_MOCKS__.clearLastExportImageArgs();
  });
  await page.getByTestId('export-button').click();
  const read = () =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            __E2E_MOCKS__: { getLastExportImageArgs: () => { options?: ImageOptions } | null };
          }
        ).__E2E_MOCKS__.getLastExportImageArgs()?.options ?? null,
    );
  await expect.poll(read).not.toBeNull();
  return (await read()) as ImageOptions;
}

test.describe('Settings > Export defaults', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Export Defaults Project');
    await createLineViaStore(page, {
      name: 'Main Line',
      shots: [{ azimuth_in: 10, azimuth_out: 10, length: 12, depth_in: 1, depth_out: 2 }],
    });
  });

  test('The Export workspace starts from them, and so does the written file', async ({ page }) => {
    await openExportSettings(page);
    await selectDropdownOption(page, 'select-dpi', '600');
    await page.getByTestId('toggle-include-labels').click();
    await saveSettings(page);

    await enterExportWorkspace(page);
    const panel = page.getByTestId('export-panel');
    await expect(panel.getByTestId('image-format-select')).toHaveText('PNG');
    await expect(panel.getByTestId('resolution-select')).toHaveText('Print (600 DPI)');
    await panel.getByTestId('export-labels-options-toggle').click();
    await expect(panel.getByTestId('export-show-labels')).not.toBeChecked();
    expect(await exportAndReadOptions(page)).toMatchObject({ format: 'png', dpi: 600, show_penetration_labels: false });

    await closeExportWorkspace(page);
    await openImageExport(page);
    await expect(page.getByTestId('resolution-select')).toHaveText('Print (600 DPI)');
    await expect(page.getByTestId('export-show-labels')).not.toBeChecked();
    expect(await exportAndReadOptions(page)).toMatchObject({ format: 'png', dpi: 600, show_penetration_labels: false });
  });

  test('a default changed while Export mode is open applies at once', async ({ page }) => {
    await enterExportWorkspace(page);
    await expect(page.getByTestId('image-format-select')).toHaveText('PNG');

    await openExportSettings(page);
    await selectDropdownOption(page, 'select-image-format', 'pdf');
    await saveSettings(page);

    await expect(page.getByTestId('image-format-select')).toHaveText('PDF');
    await expect(page.getByTestId('resolution-select')).toBeHidden();
    expect(await exportAndReadOptions(page)).toMatchObject({ format: 'pdf' });
  });

  test('an option picked for the open project outlives a change of its default', async ({ page }) => {
    await enterExportWorkspace(page);
    await selectDropdownOption(page, 'image-format-select', 'svg');

    await openExportSettings(page);
    await selectDropdownOption(page, 'select-image-format', 'pdf');
    await page.getByTestId('toggle-include-labels').click();
    await saveSettings(page);

    await expect(page.getByTestId('image-format-select')).toHaveText('SVG');
    // The labels were never picked here, so they follow.
    await page.getByTestId('export-labels-options-toggle').click();
    await expect(page.getByTestId('export-show-labels')).not.toBeChecked();

    // Returning to Export keeps this project’s explicit choice.
    await closeExportWorkspace(page);
    await openImageExport(page);
    await expect(page.getByTestId('image-format-select')).toHaveText('SVG');
  });
});

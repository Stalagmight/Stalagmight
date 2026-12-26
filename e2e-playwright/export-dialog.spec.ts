import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, createLineViaStore } from './helpers/app';

test.describe('Export Dialog', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
  });

  test('should open export dialog with Ctrl+E @smoke', async ({ page }) => {
    // Create a project first (export requires open project)
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog with keyboard shortcut
    await page.keyboard.press('Control+e');

    // Verify export dialog appears with proper ARIA attributes
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Verify dialog has correct role and aria attributes
    const dialogWrapper = page.locator('[role="dialog"]');
    await expect(dialogWrapper).toBeVisible();
    await expect(dialogWrapper).toHaveAttribute('aria-modal', 'true');

    // Verify dialog title is present (use specific h2 within dialog)
    const dialogTitle = exportDialog.locator('h2');
    await expect(dialogTitle).toContainText('Export');
  });

  test('should show CSV format options and preview', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // By default, data export type should be selected
    const dataRadio = page.locator('[data-testid="export-type-data"]');
    await expect(dataRadio).toBeChecked();

    // Format dropdown (custom Select component) should be visible
    const formatSelect = page.locator('[data-testid="data-format-select"]');
    await expect(formatSelect).toBeVisible();

    // CSV should be the default selection (check button text)
    await expect(formatSelect).toHaveText('CSV');

    // Click to open dropdown and verify CSV option is available
    await formatSelect.click();
    // The dropdown renders via portal to document.body - locate by role
    const dropdown = page.getByRole('listbox');
    await expect(dropdown.locator('[role="option"]:has-text("CSV")')).toBeVisible();
    // Click CSV to close dropdown (selecting default value)
    await dropdown.locator('[role="option"]:has-text("CSV")').click();

    // Preview should not be visible for data export (only for image export)
    const preview = page.locator('[data-testid="export-preview"]');
    await expect(preview).not.toBeVisible();
  });

  test('should show JSON format options and preview', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Select data export type (should already be selected)
    const dataRadio = page.locator('[data-testid="export-type-data"]');
    await expect(dataRadio).toBeChecked();

    // Change format to JSON using custom Select component
    const formatSelect = page.locator('[data-testid="data-format-select"]');
    // Click to open dropdown
    await formatSelect.click();
    // Click JSON option (portaled listbox - locate globally by role)
    await page.getByRole('listbox').locator('[role="option"]:has-text("JSON")').click();

    // Verify JSON is now selected (check button text)
    await expect(formatSelect).toHaveText('JSON');

    // Preview should not be visible for data export
    const preview = page.locator('[data-testid="export-preview"]');
    await expect(preview).not.toBeVisible();
  });

  test('should show image export options', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Switch to image export type
    await page.click('[data-testid="export-type-image"]');

    // Verify image export is now selected
    const imageRadio = page.locator('[data-testid="export-type-image"]');
    await expect(imageRadio).toBeChecked();

    // Image format select (custom Select component) should be visible
    const imageFormatSelect = page.locator('[data-testid="image-format-select"]');
    await expect(imageFormatSelect).toBeVisible();

    // Verify available image formats by opening dropdown
    await imageFormatSelect.click();
    // The dropdown renders via portal to document.body - locate by role
    const imageDropdown = page.getByRole('listbox');
    await expect(imageDropdown.locator('[role="option"]:has-text("PNG")')).toBeVisible();
    await expect(imageDropdown.locator('[role="option"]:has-text("SVG")')).toBeVisible();
    await expect(imageDropdown.locator('[role="option"]:has-text("PDF")')).toBeVisible();
    // Click PNG to close dropdown (selecting default value)
    await imageDropdown.locator('[role="option"]:has-text("PNG")').click();

    // Resolution select (custom Select component) should be visible for PNG format
    const resolutionSelect = page.locator('[data-testid="resolution-select"]');
    await expect(resolutionSelect).toBeVisible();

    // Branching threshold slider should be visible with default value 2
    const slider = page.locator('[data-testid="branching-threshold-slider"]');
    await expect(slider).toBeVisible();
    await expect(slider).toHaveValue('2');
    await expect(page.locator('[data-testid="branching-threshold-value"]')).toHaveText('2');

    // Preview should be visible for image export
    const preview = page.locator('[data-testid="export-preview"]');
    await expect(preview).toBeVisible({ timeout: 5000 });
  });

  test('should hide DPI select for non-PNG formats', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    await page.keyboard.press('Control+e');
    await expect(page.locator('[data-testid="export-dialog"]')).toBeVisible({ timeout: 5000 });

    await page.click('[data-testid="export-type-image"]');

    // PNG (default): resolution visible
    await expect(page.locator('[data-testid="resolution-select"]')).toBeVisible();

    // Switch to SVG → resolution should disappear
    const imageFormatSelect = page.locator('[data-testid="image-format-select"]');
    await imageFormatSelect.click();
    await page.getByRole('listbox').locator('[role="option"]:has-text("SVG")').click();
    await expect(page.locator('[data-testid="resolution-select"]')).not.toBeVisible();

    // Switch to PDF → still hidden
    await imageFormatSelect.click();
    await page.getByRole('listbox').locator('[role="option"]:has-text("PDF")').click();
    await expect(page.locator('[data-testid="resolution-select"]')).not.toBeVisible();
  });

  test('threshold slider updates the displayed value and is passed to export', async ({ page }) => {
    await createProject(page, 'Export Dialog Threshold Project');

    await page.keyboard.press('Control+e');
    await expect(page.locator('[data-testid="export-dialog"]')).toBeVisible({ timeout: 5000 });
    await page.click('[data-testid="export-type-image"]');

    const slider = page.locator('[data-testid="branching-threshold-slider"]');
    await slider.fill('5');
    await expect(page.locator('[data-testid="branching-threshold-value"]')).toHaveText('5');

    // Clear captured args, then export and confirm the threshold lands in backend args.
    await page.evaluate(() => {
      const mocks = (window as unknown as { __E2E_MOCKS__?: { clearLastExportImageArgs?: () => void } }).__E2E_MOCKS__;
      mocks?.clearLastExportImageArgs?.();
    });

    await page.getByTestId('export-button').click();
    await expect(page.locator('[data-testid="export-dialog"]')).not.toBeVisible({ timeout: 10000 });

    const exportArgs = await page.evaluate(() => {
      const mocks = (window as unknown as {
        __E2E_MOCKS__?: { getLastExportImageArgs: () => { options?: Record<string, unknown> } | null };
      }).__E2E_MOCKS__;
      return mocks?.getLastExportImageArgs?.() ?? null;
    });
    expect(exportArgs).not.toBeNull();
    expect(exportArgs?.options?.branching_threshold).toBe(5);
    expect(exportArgs?.options?.format).toBe('png');
  });

  test('should execute export and show success @smoke', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Data export is selected by default (CSV)
    const exportButton = page.locator('[data-testid="export-button"]');
    await expect(exportButton).toBeVisible();
    await expect(exportButton).toHaveText('Export');

    // Click export button - this triggers the save dialog (mocked)
    // The mock returns a path, triggering the export flow
    await exportButton.click();

    // After successful export, dialog should close
    await expect(exportDialog).not.toBeVisible({ timeout: 5000 });
  });

  test('should warn for TML export when lines are not anchored and allow cancel', async ({ page }) => {
    await createProject(page, 'TML Warning Cancel Project');

    await createLineViaStore(page, {
      name: 'Anchored Line',
      shots: [{
        azimuth_in: 45,
        azimuth_out: 45,
        length: 10,
        depth_in: 0,
        depth_out: 0,
      }],
    });
    await createLineViaStore(page, {
      name: 'Floating Line',
      shots: [{
        azimuth_in: 120,
        azimuth_out: 120,
        length: 8,
        depth_in: 1,
        depth_out: 1,
      }],
    });

    await page.evaluate(async () => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: {
          projectStore: {
            getState: () => {
              setZeroDatum: (
                stationRef: { line_id: number; station_index: number },
                coordinates: { latitude: number; longitude: number; depth_reference: number }
              ) => Promise<unknown>;
            };
          };
        };
      }).__E2E_TEST__;
      if (!e2e) throw new Error('E2E stores not available on window');
      await e2e.projectStore.getState().setZeroDatum(
        { line_id: 1, station_index: 0 },
        { latitude: 24.55, longitude: -81.78, depth_reference: 0 }
      );
    });

    await page.evaluate(() => {
      const win = window as unknown as Record<string, unknown>;
      win.__E2E_SAVE_CALLS__ = 0;
      const dialogMock = win.__TAURI_DIALOG_MOCK__ as { save?: () => Promise<string | null> } | undefined;
      if (dialogMock) {
        dialogMock.save = async () => {
          const previous = (win.__E2E_SAVE_CALLS__ as number) ?? 0;
          win.__E2E_SAVE_CALLS__ = previous + 1;
          return '/mock/export-warning.tml';
        };
      }
    });

    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    const formatSelect = page.locator('[data-testid="data-format-select"]');
    await formatSelect.click();
    await page.getByRole('listbox').locator('[role="option"]:has-text("TML (Ariane)")').click();
    await expect(formatSelect).toHaveText('TML (Ariane)');

    await page.getByTestId('export-button').click();

    const warningDialog = page.getByTestId('tml-unanchored-warning-dialog');
    await expect(warningDialog).toBeVisible();
    // The claims a7d12ad0 settled this copy on, as #741 corrected it: no GPS
    // reading places the line (it exports at the spot the map shows),
    // nothing is discarded, and the fix is named.
    // It must NOT promise entrance topology - that is merge-derived in the
    // exporter while this dialog classifies by zero-datum reachability, and the
    // two predicates disagree in both directions (see the comment above the
    // AlertDialog in ExportControls.tsx, and ExportControls.test.tsx).
    await expect(warningDialog).toContainText('1 of 2 lines is not connected to a zero datum');
    await expect(warningDialog).toContainText('no GPS reading places it');
    await expect(warningDialog).toContainText('Nothing is discarded');
    await expect(warningDialog).toContainText('Set Zero Datum');
    await expect(warningDialog).not.toContainText('entrance');
    await expect(warningDialog).not.toContainText('only include lines');
    // A line is named by its project-unique name, never its id (SPEC 4.2).
    await expect(page.locator('[data-testid^="tml-unanchored-section-item-"]')).toHaveText(['Floating Line']);
    await expect(warningDialog).not.toContainText('(#');
    await expect(warningDialog).not.toContainText('Anchored Line');
    await expect(page.getByTestId('tml-unanchored-warning-continue')).toHaveAttribute('data-primary-action', '');

    await page.getByTestId('tml-unanchored-warning-cancel').click();
    await expect(warningDialog).not.toBeVisible({ timeout: 3000 });
    await expect(exportDialog).toBeVisible();

    const saveCalls = await page.evaluate(() => ((window as unknown as Record<string, unknown>).__E2E_SAVE_CALLS__ as number) ?? 0);
    expect(saveCalls).toBe(0);
  });

  test('should continue TML export after unanchored warning confirmation', async ({ page }) => {
    await createProject(page, 'TML Warning Continue Project');

    await createLineViaStore(page, {
      name: 'Anchored Line',
      shots: [{
        azimuth_in: 30,
        azimuth_out: 30,
        length: 12,
        depth_in: 0,
        depth_out: 0,
      }],
    });
    await createLineViaStore(page, {
      name: 'Unanchored Line',
      shots: [{
        azimuth_in: 210,
        azimuth_out: 210,
        length: 5,
        depth_in: 2,
        depth_out: 2,
      }],
    });

    await page.evaluate(async () => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: {
          projectStore: {
            getState: () => {
              setZeroDatum: (
                stationRef: { line_id: number; station_index: number },
                coordinates: { latitude: number; longitude: number; depth_reference: number }
              ) => Promise<unknown>;
            };
          };
        };
      }).__E2E_TEST__;
      if (!e2e) throw new Error('E2E stores not available on window');
      await e2e.projectStore.getState().setZeroDatum(
        { line_id: 1, station_index: 0 },
        { latitude: 24.55, longitude: -81.78, depth_reference: 0 }
      );
    });

    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    const formatSelect = page.locator('[data-testid="data-format-select"]');
    await formatSelect.click();
    await page.getByRole('listbox').locator('[role="option"]:has-text("TML (Ariane)")').click();

    await page.getByTestId('export-button').click();
    await expect(page.getByTestId('tml-unanchored-warning-dialog')).toBeVisible();

    await page.getByTestId('tml-unanchored-warning-continue').click();
    await expect(exportDialog).not.toBeVisible({ timeout: 5000 });
  });

  /** Export a small placed cave to Ariane; the mocked backend returns `notes`. */
  async function exportTmlReturning(page: Page, notes: { code: string; count: number | null }[]) {
    await createProject(page, 'TML Export Notes Project');
    await createLineViaStore(page, {
      name: 'Main Line',
      shots: [{ azimuth_in: 45, azimuth_out: 45, length: 10, depth_in: 0, depth_out: 0 }],
    });
    await page.evaluate(async (returned) => {
      const win = window as unknown as {
        __E2E_TEST__: {
          projectStore: {
            getState: () => {
              setZeroDatum: (
                stationRef: { line_id: number; station_index: number },
                coordinates: { latitude: number; longitude: number; depth_reference: number },
              ) => Promise<unknown>;
            };
          };
        };
        __E2E_MOCKS__: { setExportTmlNotes: (notes: { code: string; count: number | null }[]) => void };
      };
      // A placed line, so the export asks nothing about unanchored lines.
      await win.__E2E_TEST__.projectStore.getState().setZeroDatum(
        { line_id: 1, station_index: 0 },
        { latitude: 24.55, longitude: -81.78, depth_reference: 0 },
      );
      win.__E2E_MOCKS__.setExportTmlNotes(returned);
    }, notes);

    await page.keyboard.press('Control+e');
    const exportDialog = page.getByTestId('export-dialog');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });
    await page.getByTestId('data-format-select').click();
    await page.getByRole('listbox').locator('[role="option"]:has-text("TML (Ariane)")').click();
    await page.getByTestId('export-button').click();
    await expect(exportDialog).not.toBeVisible({ timeout: 5000 });
    // The file is written whatever the notes say: they come beside this.
    await expect(page.locator('[data-toast-key="export-succeeded"]')).toContainText('Exported to saved-project.tml');
  }

  const exportNote = (page: Page) => page.locator('[data-testid="toast"][data-toast-key="export-note"]');

  // Ariane pins every GPS fix, so a fix the app only pulls the survey
  // toward (it has an accuracy) is held harder there, and the export says so.
  for (const { count, words } of [
    { count: 1, words: 'Ariane pins 1 GPS fix exactly, ignoring its accuracy' },
    { count: 2, words: 'Ariane pins 2 GPS fixes exactly, ignoring their accuracy' },
  ]) {
    test(`TML export says how many fixes Ariane pins, ignoring their accuracy: ${count}`, async ({ page }) => {
      await exportTmlReturning(page, [{ code: 'gps-accuracy-not-written', count }]);
      await expect(exportNote(page)).toHaveAttribute('data-toast-kind', 'warning');
      await expect(exportNote(page)).toHaveText(words);
    });
  }

  test('TML export with nothing to tell raises no note', async ({ page }) => {
    await exportTmlReturning(page, []);
    await expect(exportNote(page)).toHaveCount(0);
  });

  test('every note of a TML export stays on screen in the smallest window', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 600 });
    await exportTmlReturning(page, [
      { code: 'azimuth-rotated-to-true', count: null },
      { code: 'gps-accuracy-not-written', count: 2 },
      { code: 'station-comments-not-written', count: 1 },
    ]);
    // Two toasts are all this window shows: the notes are one of them, each on
    // a line of its own.
    await expect(page.locator('[data-testid="toast"]:not([data-toast-leaving])')).toHaveCount(2);
    await expect(exportNote(page)).toBeInViewport({ ratio: 1 });
    const lines = (await exportNote(page).locator('span').first().innerText()).split('\n');
    expect(lines).toEqual([
      'Bearings rotated to true north for Ariane',
      'Ariane pins 2 GPS fixes exactly, ignoring their accuracy',
      'Comments on entrance stations were left out - Ariane has no place for them',
    ]);
  });

  test('should close dialog on Cancel', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Click Cancel button
    const cancelButton = page.locator('button:has-text("Cancel")');
    await cancelButton.click();

    // Dialog should be closed
    await expect(exportDialog).not.toBeVisible({ timeout: 3000 });
  });

  test('should include 600 DPI option in resolution selector', async ({ page }) => {
    await createProject(page, 'Export Dialog Test Project');

    // Open export dialog
    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    // Switch to image export (PNG is default, which shows resolution selector)
    await page.click('[data-testid="export-type-image"]');

    // Resolution select should be visible
    const resolutionSelect = page.locator('[data-testid="resolution-select"]');
    await expect(resolutionSelect).toBeVisible();

    // Open the dropdown
    await resolutionSelect.click();

    // Verify 600 DPI option is available (portaled listbox)
    const dropdown = page.getByRole('listbox');
    await expect(dropdown.locator('[role="option"]:has-text("600")')).toBeVisible();
  });

  test('should show progress for image export and disable cancel', async ({ page }) => {
    await createProject(page, 'Export Dialog Progress Project');

    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    await page.click('[data-testid="export-type-image"]');

    const exportButton = page.getByTestId('export-button');
    await exportButton.click();

    const progress = page.getByTestId('loading-progress');
    await expect(progress).toBeVisible({ timeout: 5000 });

    const cancelButton = exportDialog.getByRole('button', { name: 'Cancel' });
    await expect(cancelButton).toBeDisabled();

    await expect(exportDialog).not.toBeVisible({ timeout: 10000 });
  });

  test('should close dialog when save is canceled', async ({ page }) => {
    await createProject(page, 'Export Dialog Save Cancel');

    await page.keyboard.press('Control+e');
    const exportDialog = page.locator('[data-testid="export-dialog"]');
    await expect(exportDialog).toBeVisible({ timeout: 5000 });

    await page.evaluate(() => {
      const dialogMock = (window as unknown as Record<string, unknown>).__TAURI_DIALOG_MOCK__ as {
        save?: () => Promise<string | null>;
      } | undefined;
      if (dialogMock) {
        dialogMock.save = async () => null;
      }
    });

    await page.getByTestId('export-button').click();
    await expect(exportDialog).not.toBeVisible({ timeout: 5000 });
  });
});

import { test, expect } from './fixtures/coverage';
import { setupMockedPage, createProject } from './helpers/app';

/**
 * Coverage for the post-import receipt (#391): the "what landed" summary shown
 * after a foreign-format import, and the "import as new project?" confirm
 * dialog that replaces the old close-first dead end when a new-project-only
 * format is picked while a project is already open.
 */

async function setImportPath(page: import('./fixtures/coverage').Page, path: string): Promise<void> {
  await page.evaluate((selectedPath) => {
    const overrides = (window as unknown as Record<string, unknown>).__MOCK_IPC_OVERRIDES__ as
      | Record<string, unknown>
      | undefined;
    const next = overrides ?? {};
    next['plugin:dialog|open'] = selectedPath;
    (window as unknown as Record<string, unknown>).__MOCK_IPC_OVERRIDES__ = next;
  }, path);
}

test.describe('Import receipt dialog', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
  });

  test('shows counts and a details toggle for hidden warnings', async ({ page }) => {
    await createProject(page, 'Receipt Content Project');

    await page.evaluate(() => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: { uiStore: { getState: () => { openDialog: (k: string, d: unknown) => void } } };
      }).__E2E_TEST__;
      e2e?.uiStore.getState().openDialog('import-receipt', {
        receipt: {
          source_format: 'Compass',
          file_name: 'cave.dat',
          lines_found: 6,
          lines_imported: 5,
          shot_count: 42,
          closures_requested: 2,
          closures_created: 1,
          unit_conversion: 'Lengths converted from feet to meters',
          warnings: ['Survey A had 2 unresolved stations', 'Survey B date is missing'],
          info: [],
        },
      });
    });

    const dialog = page.getByTestId('import-receipt-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('Compass');
    await expect(dialog).toContainText('cave.dat');

    await expect(page.getByTestId('import-receipt-summary')).toContainText('5');
    await expect(page.getByTestId('import-receipt-summary')).toContainText('42');
    // Exact text, not a substring: the rendered line must be exactly the
    // backend's already-complete sentence, never doubled up with frontend
    // prose (e.g. "Converted Lengths converted from feet to meters").
    await expect(page.getByTestId('import-receipt-unit-conversion')).toHaveText(
      'Lengths converted from feet to meters',
    );

    // 2 real warnings, no frontend-derived "not imported" note (lines_found >
    // lines_imported is not a warning - the wizards let users deliberately
    // deselect surveys) = 2 visible, none hidden yet.
    await expect(page.getByTestId('import-receipt-warnings')).toBeVisible();
    await expect(page.getByTestId('import-receipt-details')).toBeHidden();

    await page.evaluate(() => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: { uiStore: { getState: () => { openDialog: (k: string, d: unknown) => void } } };
      }).__E2E_TEST__;
      e2e?.uiStore.getState().openDialog('import-receipt', {
        receipt: {
          source_format: 'Compass',
          file_name: 'cave.dat',
          lines_found: 6,
          lines_imported: 4,
          shot_count: 42,
          closures_requested: 0,
          closures_created: 0,
          unit_conversion: null,
          warnings: [
            'Survey A had 2 unresolved stations',
            'Survey B date is missing',
            'Survey C was empty',
            'Survey D had a zero-shot line',
          ],
          info: [],
        },
      });
    });

    const detailsButton = page.getByTestId('import-receipt-details');
    await expect(detailsButton).toBeVisible();
    await expect(page.getByTestId('import-receipt-warnings-more')).toBeHidden();
    await detailsButton.click();
    await expect(page.getByTestId('import-receipt-warnings-more')).toBeVisible();

    await page.getByTestId('import-receipt-continue').click();
    await expect(dialog).toBeHidden();
  });

  test('renders counts separately from collapsible notes below line problems and warnings, with keyboard access (#839 I7)', async ({
    page,
  }) => {
    await createProject(page, 'Receipt Notes Order Project');

    const openReceipt = async (receipt: Record<string, unknown>) => {
      await page.evaluate((payload) => {
        const e2e = (window as unknown as {
          __E2E_TEST__?: { uiStore: { getState: () => { openDialog: (k: string, d: unknown) => void } } };
        }).__E2E_TEST__;
        e2e?.uiStore.getState().openDialog('import-receipt', { receipt: payload });
      }, receipt);
    };

    // Zero notes: no notes section shown.
    await openReceipt({
      source_format: 'Compass',
      file_name: 'zero-notes.dat',
      lines_found: 2,
      lines_imported: 2,
      shot_count: 10,
      closures_requested: 0,
      closures_created: 0,
      unit_conversion: null,
      warnings: ['Survey date is missing'],
      info: [],
      zero_datum_created: null,
    });
    await expect(page.getByTestId('import-receipt-dialog')).toBeVisible();
    await expect(page.getByTestId('import-receipt-notes-section')).toBeHidden();

    // One note: stays out of summary, collapsed by default, individually readable on expand.
    await openReceipt({
      source_format: 'Compass',
      file_name: 'one-note.dat',
      lines_found: 2,
      lines_imported: 2,
      shot_count: 10,
      closures_requested: 0,
      closures_created: 0,
      unit_conversion: 'Lengths converted from feet to meters',
      warnings: [],
      info: ['2 lines are not connected to a zero datum'],
      zero_datum_created: null,
    });
    await expect(page.getByTestId('import-receipt-summary')).toHaveText('2 lines - 10 shots');
    const oneToggle = page.getByTestId('import-receipt-notes-toggle');
    await expect(oneToggle).toHaveText('Notes (1)');
    await expect(oneToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('import-receipt-notes')).toBeHidden();
    await oneToggle.click();
    await expect(oneToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId('import-receipt-notes').locator('li')).toHaveText([
      '2 lines are not connected to a zero datum',
    ]);

    // 50 notes (including an unbroken 300-char note) plus a backend overflow
    // sentinel with a skipped line + warning: counts stay clean, line problems
    // and warnings sit visually above the collapsed Notes (61) header, and
    // keyboard Enter/Space toggles the scrollable list without horizontal overflow.
    const unbrokenLongNote = 'A'.repeat(300);
    const fiftyNotes = [
      unbrokenLongNote,
      ...Array.from({ length: 49 }, (_, i) => `Loop note ${i + 2}: kept station A${i + 2}`),
      '... and 11 more notes',
    ];
    await openReceipt({
      source_format: 'Compass',
      file_name: 'many-loops.dat',
      lines_found: 63,
      lines_imported: 62,
      shot_count: 124,
      closures_requested: 61,
      closures_created: 61,
      unit_conversion: null,
      line_problems: ['Line "ZeroShot" was not imported: Shot ZeroShot: Z1 -> Z2 has zero length'],
      warnings: ['1 line could not be imported'],
      info: fiftyNotes,
      zero_datum_created: null,
    });

    const summary = page.getByTestId('import-receipt-summary');
    const problems = page.getByTestId('import-receipt-line-problems');
    const warnings = page.getByTestId('import-receipt-warnings');
    const toggle = page.getByTestId('import-receipt-notes-toggle');

    await expect(summary).toHaveText('62 lines - 124 shots - 61 loops reconstructed');
    await expect(problems).toBeVisible();
    await expect(warnings).toBeVisible();
    await expect(toggle).toHaveText('Notes (61)');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByTestId('import-receipt-notes')).toBeHidden();

    // Verify top-to-bottom visual geometry: summary < problems < warnings < notes toggle.
    const [summaryBox, problemsBox, warningsBox, toggleBox] = await Promise.all([
      summary.boundingBox(),
      problems.boundingBox(),
      warnings.boundingBox(),
      toggle.boundingBox(),
    ]);
    expect(summaryBox).not.toBeNull();
    expect(problemsBox).not.toBeNull();
    expect(warningsBox).not.toBeNull();
    expect(toggleBox).not.toBeNull();
    expect(summaryBox!.y + summaryBox!.height).toBeLessThanOrEqual(problemsBox!.y + 1);
    expect(problemsBox!.y + problemsBox!.height).toBeLessThanOrEqual(warningsBox!.y + 1);
    expect(warningsBox!.y + warningsBox!.height).toBeLessThanOrEqual(toggleBox!.y + 1);

    // Keyboard activation via Enter and Space.
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const notesPanel = page.getByTestId('import-receipt-notes-panel');
    const notesList = page.getByTestId('import-receipt-notes');
    await expect(notesList).toBeVisible();
    await expect(notesList.locator('li')).toHaveCount(50);
    await expect(page.getByTestId('import-receipt-notes-overflow')).toHaveText(
      '... and 11 more notes',
    );

    // Long unbroken note wraps cleanly inside the panel with no horizontal overflow.
    const overflowMetrics = await notesPanel.evaluate((el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    expect(overflowMetrics.scrollWidth).toBeLessThanOrEqual(overflowMetrics.clientWidth);

    // Footer Continue button remains visible inside the viewport even with 50 notes expanded.
    const continueBtn = page.getByTestId('import-receipt-continue');
    await expect(continueBtn).toBeInViewport();

    await page.keyboard.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(notesList).toBeHidden();

    await continueBtn.click();
    await expect(page.getByTestId('import-receipt-dialog')).toBeHidden();
  });

  test('offers to close the current project before a new-project-only import; Confirm re-routes, Cancel keeps it open', async ({
    page,
  }) => {
    await createProject(page, 'Close Before Import Project');
    await setImportPath(page, '/mock/reef-traverse.gpx');

    await page.keyboard.press('Control+i');

    const confirmDialog = page.getByTestId('import-as-new-project-dialog');
    await expect(confirmDialog).toBeVisible({ timeout: 10000 });
    await expect(confirmDialog).toContainText('Close Before Import Project');

    // Cancel: the current project stays open, nothing is imported.
    await page.getByTestId('import-as-new-project-cancel').click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.getByTestId('single-system-view')).toBeVisible();

    const projectNameAfterCancel = await page.evaluate(() => {
      const state = (window as unknown as {
        __E2E_TEST__?: { projectStore: { getState: () => { project: { name: string } | null } } };
      }).__E2E_TEST__?.projectStore.getState();
      return state?.project?.name ?? null;
    });
    expect(projectNameAfterCancel).toBe('Close Before Import Project');

    // Confirm: the project closes and the picked file re-routes into the
    // new-project-for-import flow.
    await page.keyboard.press('Control+i');
    await expect(confirmDialog).toBeVisible({ timeout: 10000 });
    await page.getByTestId('import-as-new-project-confirm').click();

    await expect(page.getByTestId('new-project-for-import-dialog')).toBeVisible({ timeout: 10000 });
  });
});

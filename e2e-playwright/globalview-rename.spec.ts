import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage } from './helpers/app';
import { systemCardTestId } from './helpers/testIds';

/**
 * E2E for renaming a project from the GlobalView metadata panel.
 * The mock's set_project_name_for_path records a per-path name override that
 * list_recent_projects then reflects, so the rename is observable end-to-end.
 */

const ALPHA = '/projects/cave-alpha.stalx';

async function selectAlpha(page: Page): Promise<void> {
  await page.getByTestId(systemCardTestId(ALPHA)).click();
  await expect(page.getByTestId('metadata-name')).toContainText('Cave System Alpha');
}

test.describe('GlobalView - rename project', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await expect(page.getByTestId('global-view')).toBeVisible({ timeout: 10000 });
    await selectAlpha(page);
  });

  test('edits the name and reflects it in the panel and the card', async ({ page }) => {
    await page.getByTestId('metadata-name-edit').click();
    const input = page.getByTestId('metadata-name-input');
    await expect(input).toBeVisible();
    await expect(input).toHaveValue('Cave System Alpha');

    await input.fill('Renamed Cave');
    await page.getByTestId('metadata-name-save').click();

    // Panel reflects the new name (after the recents list refreshes).
    await expect(page.getByTestId('metadata-name')).toContainText('Renamed Cave');
    // And the card in the list updates too.
    await expect(page.getByTestId(systemCardTestId(ALPHA))).toContainText('Renamed Cave');
  });

  test('saves on Enter', async ({ page }) => {
    await page.getByTestId('metadata-name-edit').click();
    await page.getByTestId('metadata-name-input').fill('Enter Named');
    await page.getByTestId('metadata-name-input').press('Enter');
    await expect(page.getByTestId('metadata-name')).toContainText('Enter Named');
  });

  test('Escape cancels without changing the name', async ({ page }) => {
    await page.getByTestId('metadata-name-edit').click();
    await page.getByTestId('metadata-name-input').fill('Should Not Stick');
    await page.getByTestId('metadata-name-input').press('Escape');
    await expect(page.getByTestId('metadata-name')).toContainText('Cave System Alpha');
    await expect(page.getByTestId('metadata-name-input')).toHaveCount(0);
  });

  test('disables save for an empty name', async ({ page }) => {
    await page.getByTestId('metadata-name-edit').click();
    await page.getByTestId('metadata-name-input').fill('   ');
    await expect(page.getByTestId('metadata-name-save')).toBeDisabled();
  });

  test('renaming a closed project does not mark the open project dirty (#841 C2)', async ({ page }) => {
    // Open Cave System Alpha, mark it clean, then return to GlobalView and rename a closed project.
    await page.getByTestId(systemCardTestId(ALPHA)).dblclick();
    await expect(page.getByTestId('single-system-view')).toBeVisible({ timeout: 10000 });
    // Keep Alpha open & clean while switching to GlobalView to rename closed Beta.
    const genBefore = await page.evaluate(() => {
      const e2e = (window as unknown as {
        __E2E_TEST__: {
          projectStore: {
            setState: (s: unknown) => void;
            getState: () => { projectTreeGeneration: number };
          };
          uiStore: { getState: () => { setView: (v: string) => void } };
        };
      }).__E2E_TEST__;
      e2e.projectStore.setState({ isDirty: false });
      e2e.uiStore.getState().setView('global');
      return e2e.projectStore.getState().projectTreeGeneration;
    });
    await expect(page.getByTestId('global-view')).toBeVisible({ timeout: 10000 });

    const BETA = '/projects/cave-beta.stalx';
    await page.getByTestId(systemCardTestId(BETA)).click();
    await page.getByTestId('metadata-name-edit').click();
    await page.getByTestId('metadata-name-input').fill('Renamed Closed Beta');
    await page.getByTestId('metadata-name-save').click();
    await expect(page.getByTestId('metadata-name')).toContainText('Renamed Closed Beta');

    const after = await page.evaluate(() => {
      const s = (window as unknown as {
        __E2E_TEST__: {
          projectStore: { getState: () => { isDirty: boolean; projectTreeGeneration: number } };
        };
      }).__E2E_TEST__.projectStore.getState();
      return { isDirty: s.isDirty, projectTreeGeneration: s.projectTreeGeneration };
    });
    expect(after.isDirty).toBe(false);
    expect(after.projectTreeGeneration).toBe(genBefore);
  });
});

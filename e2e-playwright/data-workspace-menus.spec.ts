/**
 * One menu at a time in the Data workspace, by mouse and by keyboard: the
 * toolbar's menus, the lists inside the Filter menu, a line's Section picker,
 * a column's header menu and the grid's row menu.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

const shot = (azimuth: number, length: number) => ({
  azimuth_in: azimuth,
  azimuth_out: azimuth,
  length,
  depth_in: 1,
  depth_out: 2,
});
const SEEDS: LineSeed[] = [
  { name: 'Main', shots: [shot(45, 8), shot(70, 6.5), shot(110, 11)] },
  { name: 'Branch', shots: [shot(10, 4.5), shot(355, 6)] },
];

const TOOLBAR = [
  ['data-lines-button', 'data-lines-menu'],
  ['data-columns-button', 'data-columns-menu'],
  ['data-tint-button', 'data-tint-menu'],
  ['data-filter-button', 'data-filter-menu'],
  ['data-view-button', 'data-view-menu'],
  ['data-find-options', 'data-find-options-menu'],
] as const;

const grid = (page: Page) => page.getByTestId('data-workspace').getByRole('grid');

/** `ids` are the only menus and lists on the page (a Select marks its trigger, and the box around it). */
async function expectOpen(page: Page, ...ids: string[]): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll('[data-dropdown-open]')]
          .map((el) => el.getAttribute('data-testid') ?? '')
          .filter((id) => !id.endsWith('-root'))
          .sort(),
      ),
    )
    .toEqual([...ids].sort());
}

test.beforeEach(async ({ page }) => {
  await setupMockedPage(page);
  await createProject(page, 'Menu study');
  await seedProjectWithLines(page, SEEDS);
  await page.getByTestId('mode-data').click();
  await expect(grid(page)).toBeVisible();
});

test('a click on another toolbar button switches menus, on its own button closes it @smoke', async ({ page }) => {
  for (const [trigger, menu] of TOOLBAR) {
    await page.getByTestId(trigger).click();
    await expectOpen(page, menu);
  }
  await page.getByTestId('data-find-options').click();
  await expectOpen(page);
});

test('Tab with Enter or Space, and Alt+L, switch menus', async ({ page }) => {
  await page.getByTestId('data-columns-button').focus();
  await page.keyboard.press('Enter');
  await expectOpen(page, 'data-columns-menu');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('data-tint-button')).toBeFocused();
  await page.keyboard.press('Space');
  await expectOpen(page, 'data-tint-menu');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expectOpen(page, 'data-columns-menu');
  await page.keyboard.press('Alt+l');
  await expectOpen(page, 'data-lines-menu');
  await expect(page.getByTestId('data-lines-search')).toBeFocused();
  await page.keyboard.press('Escape');
  await expectOpen(page);
  await expect(page.getByTestId('data-columns-button')).toBeFocused();
});

test('Filter stays under its own lists; one of them is open at a time', async ({ page }) => {
  await page.getByTestId('data-filter-button').click();
  await page.getByTestId('data-filter-add-column').click();
  const search = page.getByTestId('data-filter-add-column-search');
  await expect(search).toBeFocused();
  await search.click();
  await page.keyboard.type('dep');
  await expect(page.getByTestId('data-filter-add-column-option-depth_in')).toBeVisible();
  await expectOpen(page, 'data-filter-menu', 'data-filter-add-column');

  await page.getByTestId('data-filter-add-op').click();
  await expect(search).toHaveCount(0);
  await expectOpen(page, 'data-filter-menu', 'data-filter-add-op');

  await page.getByTestId('data-columns-button').click();
  await expectOpen(page, 'data-columns-menu');
});

test('section, header, row and toolbar menus replace one another', async ({ page }) => {
  const section = page.locator('[data-testid^="data-line-section-"]').first();
  const header = page.getByTestId('data-grid-header-length');

  await page.getByTestId('data-tint-button').click();
  await section.click();
  await expectOpen(page, 'data-section-menu');
  await header.click({ button: 'right' });
  await expectOpen(page, 'data-header-menu');
  // The keyboard stayed in the grid, or went back to it.
  await grid(page).focus();
  await page.keyboard.press('Shift+F10');
  await expectOpen(page, 'data-grid-context-menu');
  await page.getByTestId('data-view-button').click();
  await expectOpen(page, 'data-view-menu');
  await expect(page.getByTestId('data-view-button')).toBeFocused();
  await grid(page).focus();
  await page.keyboard.press('Shift+F10');
  await expectOpen(page, 'data-grid-context-menu');
  await section.click();
  await expectOpen(page, 'data-section-menu');
  await expect(page.getByTestId('data-section-search')).toBeFocused();
  await page.getByTestId('data-lines-button').click();
  await expectOpen(page, 'data-lines-menu');
  await expect(page.getByTestId('data-lines-search')).toBeFocused();
});

test('the app toolbar menus and the Data menus replace one another', async ({ page }) => {
  await page.getByTestId('data-map-toggle').click();
  // The mocked backend keeps no history: one step, for Undo to list.
  await page.evaluate(() => {
    const { projectStore } = (window as unknown as { __E2E_TEST__: { projectStore: { setState: (state: unknown) => void } } }).__E2E_TEST__;
    const step = { index: 0, description: 'Update shot', timestamp: null, commandType: 'update_shot', previewData: null };
    projectStore.setState({ canUndo: true, getUndoStack: () => Promise.resolve([step]) });
  });
  const display = page.getByTestId('display-menu-button');
  const section = page.locator('[data-testid^="data-line-section-"]').first();

  await page.getByTestId('data-columns-button').click();
  await display.click();
  await expectOpen(page, 'display-menu');
  // A section tag keeps its press from the page.
  await section.click();
  await expectOpen(page, 'data-section-menu');
  await page.getByTestId('app-menu-trigger').click();
  await expectOpen(page, 'app-menu-trigger');
  await section.click();
  await expectOpen(page, 'data-section-menu');
  await page.getByTestId('undo-chevron').click();
  await expectOpen(page, 'toolbar-undo-button-dropdown');
  await section.click();
  await expectOpen(page, 'data-section-menu');

  await display.click();
  await page.getByTestId('display-toggle-showGrid').click();
  await page.getByTestId('grid-spacing-select').click();
  await expectOpen(page, 'display-menu', 'grid-spacing-select');
  await page.keyboard.press('Alt+l');
  await expectOpen(page, 'data-lines-menu');
  await page.keyboard.press('Escape');
  await expectOpen(page);
  await expect(display).toBeFocused();
});

test('Alt+L from a clicked checkbox switches; Escape goes back to the button of its menu', async ({ page }) => {
  await page.getByTestId('data-columns-button').click();
  await page.getByTestId('data-columns-col-temperature').click();
  await expect(page.getByTestId('data-columns-col-temperature')).toBeFocused();
  await page.keyboard.press('Alt+l');
  await expectOpen(page, 'data-lines-menu');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('data-columns-button')).toBeFocused();
});

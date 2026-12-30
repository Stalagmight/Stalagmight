import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForNoDialogs,
  type LineSeed,
} from './helpers/app';

/**
 * Data workspace find / replace, filters, chips, sort bar and columns menu
 * (the toolbar above the Data workspace's grid).
 *
 * - Data mode is entered with the mode switcher's `mode-data` button.
 * - The grid inside `data-workspace` uses the `data-grid` test-id prefix
 *   (`data-grid-header-<colKey>`, DATA_GRID_PREFIX).
 * - Cell highlights render as `<mark>` inside the cell (MATCH_MARK).
 * The toolbar's own test ids are stable: `data-find-*`, `data-replace-*`,
 * `data-filter-*`, `data-lines-*`, `data-columns-*`, `data-chip-*`,
 * `data-sort-*`.
 */

const GRID = 'data-grid';
const MATCH_MARK = '[data-testid="data-workspace"] mark';

const shot = (length: number, comment: string | null = null) => ({
  azimuth_in: 90,
  azimuth_out: 90,
  length,
  depth_in: 1,
  depth_out: 2,
  comment,
});

const many = (n: number, at: Record<number, string>, lengthOf = (i: number) => 5 + (i % 7)) =>
  Array.from({ length: n }, (_, i) => shot(lengthOf(i), at[i] ?? null));

/** Four shot comments contain "sump" (one capitalised); the last sits far down the table. */
const lines: LineSeed[] = [
  { name: 'Main', direction: 'in', shots: many(30, { 0: 'sump entrance', 3: 'dry passage' }) },
  { name: 'Side', direction: 'in', shots: many(5, { 2: 'Sump pool' }, () => 40) },
  { name: 'Deep', direction: 'in', shots: many(40, { 10: 'sump two', 38: 'deep sump' }) },
];

async function openData(page: Page): Promise<void> {
  await setupMockedPage(page);
  await createProject(page, 'Data Search');
  await seedProjectWithLines(page, lines);
  await waitForMapReady(page);
  await waitForNoDialogs(page);
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-toolbar')).toBeVisible({ timeout: 10000 });
}

async function find(page: Page, query: string): Promise<void> {
  const input = page.getByTestId('data-find-input');
  await input.click();
  await input.fill(query);
}

async function shotComments(page: Page): Promise<(string | null)[]> {
  return page.evaluate(() => {
    const e2e = (window as unknown as { __E2E_TEST__: { projectStore: { getState: () => { project: { lines: { shots: { comment?: string | null }[] }[] } } } } }).__E2E_TEST__;
    return e2e.projectStore
      .getState()
      .project.lines.flatMap((s) => s.shots.map((x) => x.comment ?? null))
      .filter((c) => c !== null);
  });
}

async function batchCalls(page: Page): Promise<unknown[][]> {
  return page.evaluate(() => ((window as unknown as { __MOCK_EXECUTE_BATCH_CALLS__?: unknown[][] }).__MOCK_EXECUTE_BATCH_CALLS__ ?? []));
}

test.describe('Data workspace - find / replace', () => {
  test.beforeEach(async ({ page }) => {
    await openData(page);
  });

  test('find counts and highlights matches', async ({ page }) => {
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await expect(page.locator(MATCH_MARK).first()).toBeVisible();
    await page.getByTestId('data-find-options').click();
    await page.getByTestId('data-find-match-case').check();
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 3');
    await page.getByTestId('data-find-match-case').uncheck();
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await page.getByTestId('data-find-regex').check();
    await page.keyboard.press('Escape');
    await find(page, 'su(mp');
    await expect(page.getByTestId('data-find-error')).toBeVisible();
  });

  test('a match mode that is on shows as a badge, which turns it off', async ({ page }) => {
    await find(page, 'SUMP');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await page.keyboard.press('Alt+c');
    await expect(page.getByTestId('data-find-count')).toHaveText('No results');
    // From inside the options menu the shortcuts work too.
    await page.getByTestId('data-find-options').click();
    await page.keyboard.press('Alt+w');
    await expect(page.getByTestId('data-find-whole-word')).toBeChecked();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('data-find-options-menu')).toHaveCount(0);
    await expect(page.getByTestId('data-find-input')).toHaveValue('SUMP');
    await page.getByTestId('data-find-badge-whole-word').click();
    await page.getByTestId('data-find-badge-match-case').click();
    await expect(page.locator('[data-testid^="data-find-badge-"]')).toHaveCount(0);
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
  });

  test('keys pressed in the options menu stay in it: matches found, the map pane open', async ({ page }) => {
    await page.getByTestId('data-map-toggle').click();
    await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await page.getByTestId('data-find-options').click();
    const menu = page.getByTestId('data-find-options-menu');
    const focusInMenu = () => expect.poll(() => menu.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    await focusInMenu();
    // Each one moves find to a match in the table, which must not take the keyboard.
    await page.keyboard.press('Alt+c');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 3');
    await focusInMenu();
    await page.keyboard.press('Alt+w');
    await expect(page.getByTestId('data-find-whole-word')).toBeChecked();
    await focusInMenu();
    const satellite = () => page.evaluate(() => (window as unknown as { __E2E_TEST__: { uiStore: { getState: () => { showSatellite: boolean } } } }).__E2E_TEST__.uiStore.getState().showSatellite);
    const before = await satellite();
    await page.keyboard.press('b');
    await page.keyboard.press('Delete');
    expect(await satellite()).toBe(before);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(menu).toBeVisible();
  });

  test('Replace right after typing works on the new query', async ({ page }) => {
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    const before = (await batchCalls(page)).length;
    // No wait for the count: the keys come faster than the search does.
    await page.getByTestId('data-find-input').fill('nowhere');
    await page.keyboard.press('Control+h');
    await expect(page.getByTestId('data-replace-input')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-find-count')).toHaveText('No results');
    expect((await batchCalls(page)).length).toBe(before);
    expect(await shotComments(page)).toContain('sump entrance');
  });

  test('Escape closes the options menu first, then clears, then closes find', async ({ page }) => {
    await find(page, 'sump');
    await page.getByTestId('data-find-options').click();
    await expect(page.getByTestId('data-find-options-menu')).toBeVisible();
    // The menu stays open while Ctrl+F takes the keyboard back to the find box.
    await page.keyboard.press('Control+f');
    await expect(page.getByTestId('data-find-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('data-find-options-menu')).toHaveCount(0);
    await expect(page.getByTestId('data-find-input')).toHaveValue('sump');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('data-find-input')).toHaveValue('');
    await expect(page.getByTestId('data-find-input')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('data-find-input')).not.toBeFocused();
  });

  test('the match pulses when find moves to it, in a cell and in the gutter, and only then', async ({ page }) => {
    // Held time: the pulse lasts until the test lets it run out, on any host.
    await page.clock.install();
    await page.clock.pauseAt(Date.now() + 60_000);
    const grid = page.locator('.dw-grid');
    const typed = async (query: string) => {
      await find(page, query);
      await page.clock.runFor(200);
      await expect(grid).toHaveAttribute('data-find-pulse', /^[01]$/);
    };
    const runOut = async () => {
      await page.clock.runFor(1000);
      await expect(grid).not.toHaveAttribute('data-find-pulse', /./);
    };
    const animationOf = (sel: string) => grid.locator(sel).first().evaluate((el) => getComputedStyle(el).animationName);
    const mark = 'mark.sg-mark-current';
    const cell = '.sg-cell-match-current';

    await typed('sump entrance');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 1');
    const first = await animationOf(mark);
    expect(first).toMatch(/^dw-find-pulse-[01]$/);
    expect(await animationOf(cell)).toBe(first);

    // The only match: stepping stays on it, and starts the pulse over.
    await page.keyboard.press('Enter');
    await expect.poll(() => animationOf(mark)).not.toBe(first);
    expect(await animationOf(mark)).toMatch(/^dw-find-pulse-[01]$/);

    // Run out: a row scrolled away and back is drawn anew, and must not pulse.
    await runOut();
    expect([await animationOf(mark), await animationOf(cell)]).toEqual(['none', 'none']);

    // A match in a row's name: the gutter label glows as a cell would.
    await typed('3 \u2192 4');
    await expect(grid.locator('.sg-gutter .sg-mark-current').first()).toBeVisible();
    expect(await animationOf('.sg-gutter .sg-mark-current')).toMatch(/^dw-find-pulse-[01]$/);
    expect(await animationOf('.dw-gutter-match-current')).toMatch(/^dw-find-pulse-[01]$/);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.keyboard.press('Enter');
    await expect(grid).toHaveAttribute('data-find-pulse', /^[01]$/);
    expect(await animationOf('.sg-gutter .sg-mark-current')).toBe('none');
  });

  test('next / previous scroll the grid to the match', async ({ page }) => {
    await find(page, 'deep sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 1');
    await expect(page.getByTestId('data-workspace').getByText('deep sump')).toBeInViewport();
    // A new query starts from the active row (the "deep sump" one): the last of four.
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('4 of 4');
    // Next wraps to the first match and scrolls back up to it...
    await page.keyboard.press('F3');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await expect(page.getByTestId('data-workspace').getByText('sump entrance')).toBeInViewport();
    // ...and previous wraps back down to the last one.
    await page.getByTestId('data-find-input').press('Shift+Enter');
    await expect(page.getByTestId('data-find-count')).toHaveText('4 of 4');
    await expect(page.getByTestId('data-workspace').getByText('deep sump')).toBeInViewport();
  });

  test('Replace changes only the current match, then moves on', async ({ page }) => {
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await page.keyboard.press('Control+h');
    await page.getByTestId('data-replace-input').fill('siphon');
    await page.getByTestId('data-replace-one').click();
    await expect(page.getByTestId('data-find-count')).toHaveText(/of 3$/);
    expect(await shotComments(page)).toContain('siphon entrance');
    expect(await shotComments(page)).toContain('deep sump');
  });

  test('Replace all asks first, then is ONE batch (one undo step)', async ({ page }) => {
    await find(page, 'sump');
    await page.getByTestId('data-find-options').click();
    await page.getByTestId('data-find-replace-toggle').click();
    await expect(page.getByTestId('data-replace-input')).toBeFocused();
    await page.getByTestId('data-replace-input').fill('siphon');
    const before = (await batchCalls(page)).length;
    await page.getByTestId('data-replace-all').click();
    await expect(page.getByTestId('data-replace-confirm-text')).toHaveText('Replace 4 matches in 4 cells?');
    await page.getByTestId('data-replace-confirm-ok').click();
    await expect(page.getByTestId('data-find-count')).toHaveText('No results');
    const calls = await batchCalls(page);
    expect(calls.length).toBe(before + 1);
    expect(calls[calls.length - 1]).toHaveLength(4);
    expect(await shotComments(page)).toEqual(
      expect.arrayContaining(['siphon entrance', 'siphon pool', 'siphon two', 'deep siphon', 'dry passage']),
    );
  });

  test('searching all rows shows a filtered-out match, marked as revealed', async ({ page }) => {
    await page.getByTestId('data-lines-button').click();
    await page.getByTestId('data-lines-search').fill('Side');
    await page.locator('[data-testid^="data-lines-only-"]').first().click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('data-chip-lines')).toHaveText(/Lines: Side/);
    await find(page, 'deep sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('No results');
    await page.getByTestId('data-find-options').click();
    await page.getByTestId('data-find-rows-all').check();
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 1');
    await expect(page.getByTestId('data-chip-revealed')).toHaveText(/1 row shown by search/);
    await expect(page.getByTestId('data-workspace').getByText('deep sump')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.getByTestId('data-chip-revealed-hide').click();
    await expect(page.getByTestId('data-workspace').getByText('deep sump')).toHaveCount(0);
  });

  test('searching all columns shows a hidden column that holds a match', async ({ page }) => {
    await page.getByTestId('data-columns-button').click();
    await page.getByTestId('data-columns-col-comment').uncheck();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId(`${GRID}-header-comment`)).toHaveCount(0);
    await find(page, 'sump');
    await expect(page.getByTestId('data-find-count')).toHaveText('No results');
    await page.getByTestId('data-find-options').click();
    await page.getByTestId('data-find-cols-all').check();
    await expect(page.getByTestId('data-find-count')).toHaveText('1 of 4');
    await expect(page.getByTestId('data-chip-revealed-columns')).toBeVisible();
    await expect(page.getByTestId(`${GRID}-header-comment`)).toBeVisible();
  });
});

test.describe('Data workspace - filters, sort, columns', () => {
  test.beforeEach(async ({ page }) => {
    await openData(page);
  });

  test('filters show as removable chips; Clear all removes them', async ({ page }) => {
    await page.getByTestId('data-rowtype-shots').click();
    await expect(page.getByTestId('data-chip-rowtype')).toHaveText(/Shots only/);
    await page.getByTestId('data-filter-button').click();
    await page.getByTestId('data-filter-quick-comments').check();
    await page.getByTestId('data-filter-add-op').click();
    await page.getByTestId('data-filter-add-op-option-gt').click();
    await page.getByTestId('data-filter-add-value').fill('30');
    await page.getByTestId('data-filter-add-submit').click();
    await page.keyboard.press('Escape');
    // the label may be icon-only on a narrow toolbar; the accessible name keeps it
    await expect(page.getByTestId('data-filter-button')).toHaveAccessibleName(/Filter \(2\)/);
    await expect(page.getByTestId('data-chip-quick-comments')).toBeVisible();
    // only "Sump pool" (Side, 40 m) has a comment and is longer than 30
    await expect(page.locator('[data-testid^="data-chip-condition-"]').first()).toHaveText(/Length \(m\) > 30/);
    await expect(page.getByTestId('data-workspace').getByText('Sump pool')).toBeVisible();
    await expect(page.getByTestId('data-workspace').getByText('sump entrance')).toHaveCount(0);
    await page.getByTestId('data-chip-quick-comments-remove').click();
    await expect(page.getByTestId('data-chip-quick-comments')).toHaveCount(0);
    await page.getByTestId('data-chips-clear-all').click();
    await expect(page.getByTestId('data-chips')).toHaveCount(0);
    // The whole table again, on the row that was found, with what is around it.
    await expect(page.getByTestId('data-workspace').getByText('Sump pool')).toBeInViewport();
    await expect(page.getByTestId('data-workspace').getByText('Main', { exact: true })).toBeInViewport();
    await expect(page.getByTestId('data-status-filtered')).toHaveCount(0);
  });

  test('sorting shows the sort bar; Back to survey order resets it', async ({ page }) => {
    // The header's sort button (shown on hover) sorts; a plain header click selects the column.
    await page.getByTestId(`${GRID}-header-length`).hover();
    await page.getByTestId(`${GRID}-sort-length`).click();
    await expect(page.getByTestId('data-sort-bar')).toBeVisible();
    await expect(page.getByTestId('data-sort-bar-text')).toHaveText(/Sorted by Length/);
    await page.getByTestId('data-sort-reset').click();
    await expect(page.getByTestId('data-sort-bar')).toHaveCount(0);
  });

  test('columns menu: hide, Show all, Reset to default', async ({ page }) => {
    await page.getByTestId('data-columns-button').click();
    const count = page.getByTestId('data-columns-count');
    const initial = await count.textContent();
    await page.getByTestId('data-columns-show-all').click();
    await expect(count).toHaveText(/^29 of 29 shown$/);
    await expect(page.getByTestId(`${GRID}-header-temperature`)).toBeVisible();
    await page.getByTestId('data-columns-col-temperature').uncheck();
    await expect(page.getByTestId(`${GRID}-header-temperature`)).toHaveCount(0);
    await page.getByTestId('data-columns-reset').click();
    await expect(count).toHaveText(initial ?? '');
  });
});

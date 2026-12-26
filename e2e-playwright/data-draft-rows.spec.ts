/**
 * E2E: new shots typed into the Data table with the keyboard - a missed one
 * inside a line, a run at the end of a short and of a long line - and where the
 * cursor, the view and the other tables' Enter go.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

type Stores = {
  __E2E_TEST__: {
    projectStore: { getState: () => { project: { lines: Array<{ id: number; shots: Array<{ id: number; length: number; depth_in: number; depth_out: number }> }> } | null; undo: () => Promise<unknown>; redo: () => Promise<unknown> } };
    dataWorkspaceStore: { getState: () => { activeRowKey: string | null } };
  };
};

const shot = (i: number, z: number): LineSeed['shots'][number] => ({
  azimuth_in: (40 + i * 11) % 360, azimuth_out: (40 + i * 11) % 360, length: 4 + (i % 7), depth_in: z + i * 0.5, depth_out: z + (i + 1) * 0.5,
  left: 0.5, right: 1, up: 1.5, down: 0.25,
});
const line = (name: string, shots: number, z: number): LineSeed => ({ name, shots: Array.from({ length: shots }, (_, i) => shot(i, z)) });

async function enterData(page: Page, lines: LineSeed[]): Promise<number[]> {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
  });
  await setupMockedPage(page);
  await createProject(page, 'Synthetic new shots');
  await seedProjectWithLines(page, lines);
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
  return page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.map((l) => l.id));
}

const shotsOf = (page: Page, lineId: number) =>
  page.evaluate(
    (id) => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.find((l) => l.id === id)!.shots.map((s) => [s.length, s.depth_in, s.depth_out]),
    lineId,
  );
const activeCell = (page: Page) => page.locator('[data-testid="data-workspace"] [data-active-cell="true"]');
const activeRowKey = (page: Page) => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState().activeRowKey);
/** Press each key; anything that is no key name is typed. */
async function keys(page: Page, ...all: string[]) {
  for (const k of all) {
    if (/^(Tab|Enter|Escape|Insert|Alt\+Arrow\w+|Arrow\w+|Shift\+F10|Control\+z)$/.test(k)) await page.keyboard.press(k);
    else await page.keyboard.type(k);
  }
}

test.describe('New shots in the Data table', () => {
  test('a missed shot goes in from the keyboard, is one undo step, and the cursor stays with it @smoke', async ({ page }) => {
    const [main, next] = await enterData(page, [line('Main', 4, 5), line('Side', 3, 2)]);
    const before = await shotsOf(page, main!);
    await page.getByTestId(`data-cell-sh-${main}-2-length`).click();
    await keys(page, 'Insert');
    const bar = page.getByTestId('data-draft-bar-text');
    await expect(bar).toContainText('New shot 2 → 2a');
    await expect(bar).toContainText('Depth In 6.0 m carried from station 2');
    await keys(page, '5.5', 'Tab', '258', 'Tab', 'Tab', '6.25');
    expect(await shotsOf(page, main!)).toEqual(before);
    await keys(page, 'Enter');
    await expect.poll(() => shotsOf(page, main!)).toEqual([...before.slice(0, 2), [5.5, 6, 6.25], ...before.slice(2)]);
    await expect(activeCell(page)).toHaveText('5.5');
    await expect(page.getByTestId('data-draft-bar')).toHaveCount(0);

    // Undo takes that one shot back; the cursor stays on the line, by its place.
    await keys(page, 'Control+z');
    await expect.poll(() => shotsOf(page, main!)).toEqual(before);
    await expect.poll(async () => (await activeRowKey(page))?.startsWith(`sh:${main}:`)).toBe(true);
    await expect(page.locator('[data-testid="data-workspace"] [role="grid"]')).toBeFocused();
    expect(await shotsOf(page, next!)).toHaveLength(3);
  });

  test('a run at the end of a long line: every shot saved in order, the row being typed always in sight', async ({ page }) => {
    const [main, next] = await enterData(page, [line('Long', 150, 0), line('Side', 3, 2)]);
    await page.getByTestId(`data-line-header-${main}`).hover();
    await page.getByTestId(`data-line-more-${main}`).click();
    await page.getByTestId('data-ctx-add-shots').click();
    // As fast as the keys can be sent: nothing waits for a save.
    for (let i = 0; i < 6; i++) await keys(page, `${i + 1}`, 'Tab', `${10 * i}`, 'Tab', 'Tab', `${76 + i}`, 'Enter');
    await expect.poll(async () => (await shotsOf(page, main!)).slice(150)).toEqual([
      [1, 75, 76], [2, 76, 77], [3, 77, 78], [4, 78, 79], [5, 79, 80], [6, 80, 81],
    ]);
    expect((await shotsOf(page, next!)).map((s) => s[0])).toEqual([4, 5, 6]);
    await expect(activeCell(page)).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId(`data-cell-sh-${main}-156-length`)).toBeInViewport();
    await expect(page.getByTestId('data-draft-bar-text')).toContainText('Depth In 81.0 m');
    // An empty row ends the line.
    await keys(page, 'Enter');
    await expect(page.locator('.dw-row-draft')).toHaveCount(0);
    await expect(activeCell(page)).toHaveText('6.0');
  });

  test('typing goes on while a slow save lands above it', async ({ page }) => {
    const [main] = await enterData(page, [line('Main', 3, 5)]);
    await page.evaluate(() => {
      const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...a: unknown[]) => Promise<unknown> } }).__TAURI_INTERNALS__;
      const invoke = internals.invoke.bind(internals);
      internals.invoke = async (...a: unknown[]) => {
        if (a[0] === 'create_shot') await new Promise((r) => setTimeout(r, 600));
        return invoke(...a);
      };
    });
    await page.getByTestId(`data-cell-sh-${main}-3-length`).click();
    await keys(page, 'Insert', '1', 'Tab', '10', 'Tab', 'Tab', '7', 'Enter');
    await expect(page.locator('.dw-draft-badge').first()).toHaveText('saving');
    await keys(page, '12');
    const editor = page.getByTestId('data-grid-cell-editor');
    await expect(editor).toHaveValue('12');
    await expect.poll(async () => (await shotsOf(page, main!)).length).toBe(4);
    await expect(page.getByText('saving', { exact: true })).toHaveCount(0);
    await expect(editor).toBeFocused();
    await keys(page, '.5', 'Tab', '20', 'Tab', 'Tab', '8', 'Enter');
    await expect.poll(async () => (await shotsOf(page, main!)).slice(3)).toEqual([[1, 6.5, 7], [12.5, 7, 8]]);
  });

  test('cancel changes nothing, and Enter never leaves the line', async ({ page }) => {
    const [main, next] = await enterData(page, [line('Main', 3, 5), line('Side', 3, 2)]);
    const before = [await shotsOf(page, main!), await shotsOf(page, next!)];
    await page.getByTestId(`data-cell-sh-${main}-1-length`).click();
    await keys(page, 'Enter', 'Enter');
    await expect(activeCell(page)).toHaveText('6.0');
    // At the end of the line a plain Enter stays: a number typed now belongs to this shot.
    await keys(page, 'Enter', 'Enter', 'Enter');
    expect(await activeRowKey(page)).toMatch(new RegExp(`^sh:${main}:`));
    await keys(page, 'Alt+ArrowUp', '9', 'Tab', '10', 'Escape', 'Escape');
    await expect(page.locator('.dw-row-draft')).toHaveCount(0);
    expect([await shotsOf(page, main!), await shotsOf(page, next!)]).toEqual(before);
  });

  test('the line menu opens from the keyboard and leads to the section list and Edit Line', async ({ page }) => {
    const [main] = await enterData(page, [line('Main', 3, 5)]);
    await page.getByTestId(`data-cell-st-${main}-0-comment`).click();
    await keys(page, 'ArrowUp', 'Shift+F10');
    await expect(page.getByTestId('data-ctx-add-shots')).toBeFocused();
    await keys(page, 'ArrowDown', 'ArrowDown', 'Enter');
    await expect(page.getByTestId('data-section-menu')).toBeVisible();
    await keys(page, 'Escape');
    await expect(page.locator('[data-testid="data-workspace"] [role="grid"]')).toBeFocused();
    await keys(page, 'Shift+F10', 'ArrowDown', 'Enter');
    await expect(page.getByTestId('edit-line-dialog')).toBeVisible();
    // A shot added there is the one Data goes on from.
    await page.getByTestId('shot-cell-1-length').click({ button: 'right' });
    await page.getByTestId('shot-editor-context-insert-below').click();
    await keys(page, '3.3', 'Tab', '77', 'Tab', '6', 'Tab', '6.2', 'Enter');
    await page.getByTestId('edit-line-save').click();
    await expect(page.getByTestId('edit-line-dialog')).toHaveCount(0);
    await expect(activeCell(page)).toHaveText('3.3');
    await expect(page.locator('[data-testid="data-workspace"] [role="grid"]')).toBeFocused();
  });

  test('Add line: Enter after a run of Tabs starts the next row at its first column', async ({ page }) => {
    await enterData(page, [line('Main', 3, 5)]);
    await page.getByTestId('data-add-line').click();
    await page.getByTestId('new-line-cell-0-length').click();
    await keys(page, '8', 'Tab', '45', 'Tab', '0', 'Tab', '1', 'Enter', '7', 'Tab', '50', 'Tab', '1', 'Tab', '2', 'Enter');
    await expect(page.getByTestId('new-line-cell-1-length')).toHaveText('7.0');
    await expect(page.getByTestId('new-line-cell-1-depth_out')).toHaveText('2.0');
    await expect(page.getByTestId('new-line-cell-2-length')).toHaveAttribute('data-active-cell', 'true');
  });

  test("Survey's data table: the next row is ready at its first column once the shot is stored", async ({ page }) => {
    const [main] = await enterData(page, [line('Main', 3, 5)]);
    await page.getByTestId('mode-survey').click();
    await page.keyboard.press('Control+3');
    await expect(page.getByTestId('grid-row-3')).toHaveClass(/sg-row-draft/);
    await page.getByTestId('grid-cell-3-length').click();
    await keys(page, '5', 'Tab', '45', 'Tab', '6.5', 'Tab', '7', 'Enter');
    await expect.poll(async () => (await shotsOf(page, main!)).length).toBe(4);
    await expect(page.getByTestId('grid-cell-4-length')).toHaveAttribute('data-active-cell', 'true');
    await expect(page.getByTestId('grid-cell-3-length')).toHaveText('5.0');
  });
});

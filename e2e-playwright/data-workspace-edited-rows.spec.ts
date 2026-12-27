/**
 * E2E: the Data workspace keeps meaningful rows on screen while the user sorts,
 * filters, corrects a reading and comes back from Survey - in a real, scrolling
 * grid of about 500 rows (jsdom has no layout, so the offsets are checked here).
 *
 * Fully synthetic: 12 lines of 20 shots with lengths under 10 m, and one 320 m
 * typo at Line 08's 13 -> 14. Undo is the mock's (`__E2E_MOCK_UNDO_EDITS__`).
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

type Store<S> = { getState: () => S };
type Stores = {
  __E2E_TEST__: {
    projectStore: Store<{
      project: { lines: Array<{ id: number; shots: Array<{ id: number }> }> } | null;
      updateShot: (lineId: number, shotId: number, updates: object) => Promise<unknown>;
    }>;
    uiStore: Store<{ setAppMode: (mode: string) => void }>;
    dataWorkspaceStore: Store<{
      activeRowKey: string | null;
      activeColKey: string | null;
      addCondition: (c: object) => void;
    }>;
  };
};

const LINES = 12;
const SHOTS = 20;
const TYPO_LINE = 7;
const TYPO_SHOT = 13;

const seeds: LineSeed[] = Array.from({ length: LINES }, (_, l) => ({
  name: `Line ${String(l + 1).padStart(2, '0')}`,
  direction: 'in',
  shots: Array.from({ length: SHOTS }, (_, i) => ({
    azimuth_in: (l * 30 + i * 7) % 360,
    azimuth_out: (l * 30 + i * 7) % 360,
    length: l === TYPO_LINE && i === TYPO_SHOT ? 320 : 2 + ((l * 7 + i * 3) % 78) / 10,
    depth_in: 5 + i * 0.5,
    depth_out: 5.5 + i * 0.5,
    comment: l === TYPO_LINE && i === TYPO_SHOT ? 'Check tie-off' : null,
  })),
}));

async function openData(page: Page): Promise<{ typo: string; lines: number[] }> {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
  });
  await setupMockedPage(page);
  await createProject(page, 'Edited rows');
  await seedProjectWithLines(page, seeds);
  const lines = await page.evaluate(() =>
    (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.map((l) => l.id));
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
  return { typo: `sh-${lines[TYPO_LINE]}-${TYPO_SHOT + 1}`, lines };
}

const activeCell = (page: Page) =>
  page.evaluate(() => {
    const s = (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState();
    return `${s.activeRowKey} ${s.activeColKey}`;
  });

/** Where the grid stands: its offset, and whether the active row (a line header
 *  has no cells) is fully between the sticky header and the bottom, clear of a
 *  horizontal scrollbar. */
const gridState = (page: Page) =>
  page.getByRole('grid').evaluate((grid) => {
    const header = grid.querySelector('.sg-header-bar')!.getBoundingClientRect();
    const row = grid.querySelector('[role="row"][data-active="true"]')?.getBoundingClientRect();
    const bottom = grid.getBoundingClientRect().top + grid.clientHeight;
    return {
      scrollTop: Math.round(grid.scrollTop),
      activeInView: !!row && row.top >= header.bottom - 1 && row.bottom <= bottom + 1,
      focused: grid === document.activeElement,
    };
  });

const filterLongShots = async (page: Page) => {
  await page.evaluate(() =>
    (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState()
      .addCondition({ id: 'long', colKey: 'length', op: 'gt', value: '50' }));
  await expect(page.getByTestId('data-chips')).toContainText('Length (m) > 50');
};

const typeOver = async (page: Page, cell: string, value: string) => {
  await page.getByTestId(cell).click();
  await page.keyboard.type(value);
  await page.keyboard.press('Enter');
};

test.describe('Data workspace - edited rows stay', () => {
  test('correcting the only match keeps it with its stations; Undo, Reapply and Clear filters all lead back to it', async ({ page }) => {
    const { typo, lines } = await openData(page);
    await filterLongShots(page);
    const line = lines[TYPO_LINE];
    const shown = [`data-row-st-${line}-${TYPO_SHOT}`, `data-row-${typo}`, `data-row-st-${line}-${TYPO_SHOT + 1}`];
    const cell = `data-cell-${typo}-length`;
    await typeOver(page, cell, '12');
    await expect(page.getByTestId(cell)).toHaveText('12.0');
    for (const row of shown) await expect(page.getByTestId(row)).toBeVisible();
    await expect(page.getByTestId(`data-row-edited-${typo}`)).toHaveText('was 320.0');
    await expect(page.getByTestId('data-chip-edited')).toContainText('1 edited shot no longer matches');
    await expect.poll(async () => (await gridState(page)).focused).toBe(true);

    await page.keyboard.press('Control+z');
    await expect(page.getByTestId(cell)).toHaveText('320.0');
    await expect(page.getByTestId('data-chip-edited')).toHaveCount(0);

    await typeOver(page, cell, '12');
    await page.getByTestId('data-chip-edited-reapply').click();
    await expect(page.getByTestId('data-empty-message')).toBeVisible();
    // The keyboard is on the way out of the empty list, not on the page body.
    await expect(page.getByTestId('data-empty-clear-filters')).toBeFocused();
    await page.keyboard.press('Enter');
    // The corrected shot, in survey order, with its neighbours on both sides.
    await expect(page.getByTestId(cell)).toHaveText('12.0');
    await expect(page.getByTestId(`data-row-sh-${line}-${TYPO_SHOT}`)).toBeInViewport();
    await expect(page.getByTestId(`data-row-sh-${line}-${TYPO_SHOT + 2}`)).toBeInViewport();
    await expect.poll(() => gridState(page)).toMatchObject({ activeInView: true, focused: true });
  });

  test('sorting opens on the largest value; an edited row keeps its place until Reapply sort', async ({ page }) => {
    const { typo, lines } = await openData(page);
    // Far down the table, on a station: it has no length.
    await page.keyboard.press('Control+End');
    await expect.poll(async () => (await gridState(page)).scrollTop).toBeGreaterThan(10_000);
    await page.getByTestId(`data-cell-st-${lines[LINES - 1]}-${SHOTS}-comment`).click();

    const sortLength = page.getByTestId('data-grid-sort-length');
    // Findable without hovering the header first.
    expect(Number(await sortLength.evaluate((el) => getComputedStyle(el).opacity))).toBeGreaterThan(0.3);
    await sortLength.click();
    await sortLength.click();
    await expect(page.getByTestId('data-sort-bar-text')).toContainText('Sorted by Length (m), descending');
    await expect.poll(() => gridState(page)).toMatchObject({ scrollTop: 0, activeInView: true });
    await expect.poll(() => activeCell(page)).toMatch(new RegExp(`^sh:${lines[TYPO_LINE]}:\\d+ length$`));

    const first = page.getByRole('row').nth(1);
    await typeOver(page, `data-cell-${typo}-length`, '1.2');
    await expect(first.getByTestId(`data-row-edited-${typo}`)).toHaveText('was 320.0');
    await expect(page.getByTestId('data-sort-bar-edited')).toHaveText('1 edited shot kept its place.');
    const next = await activeCell(page);
    await page.getByTestId('data-sort-reapply').click();
    await expect(page.getByTestId('data-sort-bar-edited')).toHaveCount(0);
    await expect(first.getByTestId(`data-row-${typo}`)).toHaveCount(0);
    expect(await activeCell(page)).toBe(next);
    await expect.poll(() => gridState(page)).toMatchObject({ scrollTop: 0, activeInView: true, focused: true });

    await page.getByTestId('data-sort-reset').click();
    expect(await activeCell(page)).toBe(next);
    await expect.poll(() => gridState(page)).toMatchObject({ activeInView: true, focused: true });
  });

  test('narrowing to a line from far down the table starts at its first row', async ({ page }) => {
    const { lines } = await openData(page);
    await page.keyboard.press('Control+End');
    await expect.poll(async () => (await gridState(page)).scrollTop).toBeGreaterThan(10_000);
    await page.getByTestId('data-lines-button').click();
    await page.getByTestId(`data-lines-item-${lines[2]}`).hover();
    await page.getByTestId(`data-lines-only-${lines[2]}`).click();
    await expect(page.getByTestId(`data-line-header-${lines[2]}`)).toBeInViewport();
    await expect.poll(() => gridState(page)).toMatchObject({ scrollTop: 0, activeInView: true });
    await expect.poll(() => activeCell(page)).toMatch(new RegExp(`^(st|sh):${lines[2]}:`));
  });

  test('the active row is never behind the sticky header: Ctrl+Home, Arrow Up, Page Up', async ({ page }) => {
    const { lines } = await openData(page);
    await page.getByTestId(`data-cell-sh-${lines[0]}-1-length`).click();
    const press = async (key: string, times = 1) => {
      for (let i = 0; i < times; i++) await page.keyboard.press(key);
      await expect.poll(() => gridState(page), `${key} x${times}`).toMatchObject({ activeInView: true, focused: true });
    };
    // Down past the bottom edge, up to the top one, then row by row over it.
    await press('ArrowDown', 30);
    await press('ArrowUp', 14);
    for (let i = 0; i < 6; i++) await press('ArrowUp');
    await press('PageDown', 2);
    await press('PageUp');
    await press('Control+Home');
    expect((await gridState(page)).scrollTop).toBe(0);
    await press('ArrowDown');
    await press('ArrowUp');
  });

  test('coming back from Survey: same cell, also with Find open, and the list survives a correction made there', async ({ page }) => {
    const { typo, lines } = await openData(page);
    await filterLongShots(page);
    await page.getByTestId('data-find-input').fill('tie-off');
    await expect.poll(() => activeCell(page)).toContain(' comment');
    await page.getByTestId(`data-cell-${typo}-azimuth`).click();
    const left = await activeCell(page);
    expect(left).toContain(' azimuth');
    await page.keyboard.press('Alt+s');
    await expect(page.getByTestId('back-to-data')).toBeVisible();

    await page.evaluate(async ({ line, shot }) => {
      const st = (window as unknown as Stores).__E2E_TEST__.projectStore.getState();
      await st.updateShot(line, st.project!.lines.find((l) => l.id === line)!.shots[shot]!.id, { length: 12 });
    }, { line: lines[TYPO_LINE]!, shot: TYPO_SHOT });

    await page.getByTestId('back-to-data').click();
    await expect(page.getByTestId(`data-row-edited-${typo}`)).toHaveText('was 320.0');
    await expect.poll(() => gridState(page)).toMatchObject({ activeInView: true, focused: true });
    expect(await activeCell(page)).toBe(left);
  });
});

test('Survey: the docked table keeps the active shot below its header too', async ({ page }) => {
  await openData(page);
  await page.getByTestId('mode-survey').click();
  await page.keyboard.press('Control+3');
  const grid = page.getByRole('grid');
  await grid.locator('[role="gridcell"]').first().click();
  const press = async (key: string, times = 1) => {
    for (let i = 0; i < times; i++) await page.keyboard.press(key);
    await expect.poll(async () => (await gridState(page)).activeInView, `${key} x${times}`).toBe(true);
  };
  await press('ArrowDown', 14);
  for (let i = 0; i < 8; i++) await press('ArrowUp');
});

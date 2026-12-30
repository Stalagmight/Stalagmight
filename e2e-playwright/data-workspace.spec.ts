/**
 * E2E: the Data workspace - one spreadsheet with every line's stations and
 * shots interleaved in survey order.
 *
 * Covers entering Data, the interleaved rows and their IDs, the line
 * headers in the gutter and the header corner, editing a shot length and a
 * station comment (and undoing both), a link chip jumping to the merge
 * partner, "Show on map" opening the map pane, "Open in Survey" with the
 * Back-to-Data chip, and "Open in Data" from Survey's docked table.
 *
 * Fully synthetic project: three lines, a merge (Main:2 = Branch B:0) and
 * a loop closure (Main:5 -> Sump:3).
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page, type Locator } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

type StationRef = { line_id: number; station_index: number };
type Stores = {
  __E2E_TEST__: {
    projectStore: {
      getState: () => {
        project: { lines: Array<{ id: number; shots: Array<{ id: number; length: number; azimuth_in: number }> }> } | null;
        stations: Array<{ station_ref: StationRef; comment?: string }>;
        mergeStations: (a: StationRef, b: StationRef) => Promise<unknown>;
        createLoopClosure: (a: StationRef, b: StationRef, strategy: string) => Promise<unknown>;
        undo: () => Promise<unknown>;
      };
    };
    uiStore: { getState: () => { appMode: string; selection: unknown; setSelection: (s: unknown) => void } };
    dataWorkspaceStore: { getState: () => { activeRowKey: string | null; mapPaneOpen: boolean; filters: { scope: { lineIds: number[] } | null } } };
  };
};

const shot = (az: number, length: number, d1: number, d2: number, extra: Partial<LineSeed['shots'][number]> = {}) => ({
  azimuth_in: az,
  azimuth_out: az,
  length,
  depth_in: d1,
  depth_out: d2,
  left: 0.5,
  right: 1,
  up: 1.5,
  down: 0.25,
  ...extra,
});

const SEEDS: LineSeed[] = [
  { name: 'Main', shots: [shot(45, 8, 0, 1), shot(70, 6.5, 1, 2), shot(110, 11, 2, 2), shot(180, 7, 2, 2), shot(250, 9, 2, 1)] },
  { name: 'Branch B', shots: [shot(10, 4.5, 2, 1), shot(355, 6, 1, 0, { kind: 'Jump' })] },
  { name: 'Sump', shots: [shot(90, 5, 1, 2), shot(95, 3, 2, 3), shot(100, 9, 3, 4)] },
];

async function lineIds(page: Page): Promise<number[]> {
  return page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.map((s) => s.id));
}

async function seed(page: Page): Promise<number[]> {
  await setupMockedPage(page);
  await createProject(page, 'Synthetic data workspace');
  await seedProjectWithLines(page, SEEDS);
  const [main, branch, sump] = await lineIds(page);
  await page.evaluate(
    async ({ main, branch, sump }) => {
      const st = (window as unknown as Stores).__E2E_TEST__.projectStore.getState();
      await st.mergeStations({ line_id: main!, station_index: 2 }, { line_id: branch!, station_index: 0 });
      await (window as unknown as Stores).__E2E_TEST__.projectStore
        .getState()
        .createLoopClosure({ line_id: main!, station_index: 5 }, { line_id: sump!, station_index: 3 }, 'batch');
    },
    { main, branch, sump },
  );
  return [main!, branch!, sump!];
}

async function enterData(page: Page): Promise<void> {
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
}

const activeRowKey = (page: Page) =>
  page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState().activeRowKey);
const appMode = (page: Page) => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.uiStore.getState().appMode);

async function pasteInto(cell: Locator, text: string) {
  await cell.click();
  await cell.evaluate((el, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', data);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

async function editCell(page: Page, testId: string, value: string): Promise<void> {
  await page.getByTestId(testId).dblclick();
  const editor = page.getByTestId('data-grid-cell-editor');
  await editor.fill(value);
  await editor.press('Enter');
}

test.describe('Data workspace', () => {
  test('table actions fit beside the map through resize, search and dock changes', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    const id = (name: string) => page.getByTestId(name);
    await id('data-map-toggle').click();
    await expect(id('data-map-pane-header')).toBeVisible();

    const checkToolbar = async (rows: number) => {
      await expect.poll(() => id('data-toolbar-row').evaluate((row) => {
        const add = row.querySelector<HTMLElement>('[data-testid="data-add-line"]')!;
        // A fixed-height button can still wrap its text out of bounds.
        const range = document.createRange();
        range.selectNodeContents(add);
        const box = add.getBoundingClientRect();
        const text = range.getBoundingClientRect();
        return {
          contained: row.scrollWidth <= row.clientWidth && text.top >= box.top && text.bottom <= box.bottom,
          rows: new Set([...row.children].map((el) => Math.round(el.getBoundingClientRect().top))).size,
        };
      })).toEqual({ contained: true, rows });
      await id('data-add-line').click({ trial: true });
      await id('data-map-toggle').click({ trial: true });
    };
    for (const width of [1920, 1440, 1280, 1024, 800]) {
      await page.setViewportSize({ width, height: width < 1280 ? 600 : 900 });
      await checkToolbar(width >= 1440 ? 1 : 2);
    }
    await expect.poll(() => id('data-workspace').evaluate((el) => el.clientWidth)).toBeGreaterThan(380);
    await expect(id(`data-line-header-${main}`).locator('[title="Main"]')).toBeVisible();
    await id('data-find-input').fill('Main');
    await id('data-find-options').click();
    await id('data-find-replace-toggle').click();
    await expect(id('data-find-locked')).toBeVisible();
    await checkToolbar(2);
    await id('data-replace-all').click({ trial: true });
    await id('data-find-clear').click();
    await id('data-find-options').click();
    await id('data-find-replace-toggle').click();
    await page.setViewportSize({ width: 1152, height: 720 });
    await expect(id('panel-close-sections')).toBeVisible();
    for (const name of ['lines', 'filter', 'columns', 'tint', 'view']) {
      await id(`data-${name}-button`).click();
      const menu = id(`data-${name}-menu`);
      await expect(menu).toBeVisible();
      // The pinned dock used to paint over the left side of these menus.
      await expect.poll(() => menu.evaluate((el) => {
        const { left, right, top } = el.getBoundingClientRect();
        return [left + 6, right - 6].every((x) => el.contains(document.elementFromPoint(x, top + 8)));
      })).toBe(true);
      await page.keyboard.press('Escape');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await id('data-map-pane-close').click();
    await id('panel-close-sections').click();
    await id('data-map-toggle').click();
    await checkToolbar(1);
    await id('data-add-line').click();
    await expect(id('line-name-input')).toBeVisible();
  });

  test('shows every line interleaved, with row names', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const [main, branch] = await seed(page);
    await enterData(page);
    const grid = page.getByTestId('data-workspace').getByRole('grid');
    await expect(grid).toHaveJSProperty('scrollLeft', 0);
    const ids = await page
      .locator('[data-testid^="data-row-st-"], [data-testid^="data-row-sh-"]')
      .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
    expect(ids.slice(0, 5)).toEqual([
      `data-row-st-${main}-0`,
      `data-row-sh-${main}-1`,
      `data-row-st-${main}-1`,
      `data-row-sh-${main}-2`,
      `data-row-st-${main}-2`,
    ]);
    expect(ids).toContain(`data-row-st-${branch}-0`);
    // A station is its name and Station ID, a shot its two stations; the line is named by its header.
    await expect(page.getByTestId(`data-row-name-st-${main}-1`)).toHaveText(/^1Station ID #\d+$/);
    await expect(page.getByTestId(`data-row-name-sh-${main}-2`)).toHaveText(/^1 → 2$/);
    // The junction (Main / 2) draws a ring on the rail; a Jump shot a dashed line.
    await expect(page.getByTestId(`data-row-st-${main}-2`).locator('.dw-rail-ring')).toHaveCount(1);
    await expect(page.getByTestId(`data-row-sh-${branch}-2`).locator('.dw-rail-line-dashed')).toHaveCount(2);
    await expect(page.getByTestId('data-status-counts')).toContainText('23 rows');
    // Station depth starts hidden; Links and Issues are no columns any more.
    for (const key of ['depth', 'links', 'issues']) {
      await expect(page.getByTestId(`data-grid-header-${key}`)).toHaveCount(0);
    }
    await expect(page.getByTestId('data-grid-header-length')).toBeVisible();
  });

  // Needs the grid's groupContentStart / headerCorner (SpreadsheetGrid).
  test('line headers start in the gutter; the header corner names a scrolled-away line', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    const header = page.getByTestId(`data-line-header-${main}`);
    await expect(header).toContainText('Main');
    await expect(header).not.toContainText(/^[^·]*#/);
    // The header's name starts in the gutter, left of the first column.
    const headerBox = await header.boundingBox();
    const firstColumn = await page.getByTestId('data-grid-header-length').boundingBox();
    expect(headerBox!.x).toBeLessThan(firstColumn!.x);
    // Its header on screen: nothing in the corner.
    await expect(page.getByTestId(`data-line-corner-${main}`)).toHaveCount(0);
    await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
      el.scrollTop = 33 * 4;
    });
    const corner = page.getByTestId(`data-line-corner-${main}`);
    await expect(corner).toBeVisible();
    await expect(corner).toHaveText('Main');
  });

  /** The menu's two removal entries, top first; `*` marks the one with Del. */
  const removals = (page: Page) =>
    page.getByTestId('data-grid-context-menu').evaluate((menu) =>
      [...menu.querySelectorAll('[data-testid="data-grid-context-delete-rows"],[data-testid="data-grid-context-clear"]')].map(
        (el) => `${el.querySelector('.sg-context-label > span')!.textContent}${el.querySelector('.sg-shortcut') ? '*' : ''}`,
      ),
    );
  const lengths = (page: Page, line: number) =>
    page.evaluate(
      (id) => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.find((l) => l.id === id)!.shots.map((s) => s.length),
      line,
    );

  test('Delete does what the menu says it does: a cell, a shot, a station, a line and a run', async ({ page }) => {
    const [main, branch] = await seed(page);
    await enterData(page);
    const id = (name: string) => page.getByTestId(name);
    const menuOn = async (testId: string) => {
      await id(testId).click({ button: 'right' });
      const entries = await removals(page);
      await page.keyboard.press('Escape');
      return entries;
    };
    const dialog = id('delete-shots-dialog');
    const before = await lengths(page, main!);

    // A cell clears; its shot can be deleted from the same menu.
    await id(`data-cell-sh-${main}-3-left`).click();
    expect(await menuOn(`data-cell-sh-${main}-3-left`)).toEqual(['Clear cell*', 'Delete shot 2 → 3...']);

    // The shot's row deletes it, after asking. Cancel has the focus.
    expect(await menuOn(`data-row-sh-${main}-3`)).toEqual(['Delete shot 2 → 3...*', 'Clear L, R, U, D']);
    await page.keyboard.press('Delete');
    await expect(dialog).toBeVisible();
    await expect(id('delete-shots-cancel')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).toBeHidden();

    // From the menu too, and the keyboard is back in the table after Cancel.
    await id(`data-row-sh-${main}-3`).click({ button: 'right' });
    await id('data-grid-context-delete-rows').click();
    await expect(dialog).toBeVisible();
    await id('delete-shots-cancel').click();
    await expect(dialog).toBeHidden();
    await page.keyboard.press('Delete');
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');

    // A station is refused with the reason, in the menu and on the key.
    expect(await menuOn(`data-row-st-${main}-3`)).toEqual(['Delete station', 'Clear cells in row']);
    await id(`data-row-st-${main}-3`).click({ button: 'right' });
    await expect(id('data-grid-context-delete-rows-reason')).toHaveText('A station goes when you delete a shot next to it');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
    await expect(page.getByText('A station goes when you delete a shot next to it').first()).toBeVisible();

    // A line's header asks about the line, by name.
    await id(`data-line-header-${branch}`).click({ button: 'right' });
    await expect(id('data-ctx-delete-line')).toBeVisible();
    await expect(id('data-grid-context-clear')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
    await expect(id('confirm-dialog-message')).toContainText('Branch B');
    await expect(id('confirm-dialog-cancel')).toBeFocused();
    await page.keyboard.press('Escape');

    // A run of rows is its shots; the stations between them are implied.
    await id(`data-row-sh-${main}-2`).click();
    await id(`data-row-sh-${main}-4`).click({ modifiers: ['Shift'] });
    expect(await menuOn(`data-row-sh-${main}-3`)).toEqual(['Delete 3 shots...*', 'Clear 12 cells']);
    await page.keyboard.press('Delete');
    await expect(id('delete-shots-lead')).toContainText('3 shots, stations');
    await page.keyboard.press('Escape');

    // Into the next line: refused, and nothing is cleared.
    await id(`data-row-sh-${main}-5`).click();
    await id(`data-row-sh-${branch}-1`).click({ modifiers: ['Shift'] });
    await page.keyboard.press('Delete');
    await expect(page.getByText('Delete from one line at a time').first()).toBeVisible();
    expect(await lengths(page, main!)).toEqual(before);
  });

  test('a row selected with Shift+Space is deleted, never emptied', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    const cell = page.getByTestId(`data-cell-sh-${main}-3-left`);
    await cell.click();
    await page.keyboard.press('Shift+Space');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Shift+ArrowDown');
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('delete-shots-lead')).toContainText('2 shots, stations');
    await page.keyboard.press('Escape');
    await expect(cell).toHaveText('0.5');
  });

  test('sorted: shots with others between them are refused, neighbours are not', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    await page.getByTestId('data-grid-header-length').click({ button: 'right' });
    await page.getByText('Sort ascending').click();
    // By length: Sump 3, Branch 4.5, Sump 5, Branch 6, Main 6.5 (1 → 2), Main 7 (3 → 4), Main 8 (0 → 1), ...
    await page.getByTestId(`data-row-sh-${main}-2`).click();
    await page.getByTestId(`data-row-sh-${main}-4`).click({ modifiers: ['Shift'] });
    await page.getByTestId(`data-row-sh-${main}-4`).click({ button: 'right' });
    await expect(page.getByTestId('data-grid-context-delete-rows-reason')).toHaveText('The line has other shots between these');
    await page.keyboard.press('Escape');
    // With 0 → 1 the run is still broken; alone, a shot is fine.
    await page.getByTestId(`data-row-sh-${main}-4`).click();
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('delete-shots-dialog')).toBeVisible();
  });

  test('read-only: the menu says why nothing can be removed, and so does the key', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    await page.evaluate(() => {
      const e2e = (window as unknown as { __E2E_TEST__: { projectStore: { setState: (s: object) => void } } }).__E2E_TEST__;
      e2e.projectStore.setState({ fileReadOnlyReason: 'requires zz-future' });
    });
    await page.getByTestId(`data-row-sh-${main}-3`).click({ button: 'right' });
    await expect(page.getByTestId('data-grid-context-delete-rows')).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByTestId('data-grid-context-delete-rows-reason')).not.toBeEmpty();
    await expect(page.getByTestId('data-grid-context-clear')).toHaveAttribute('aria-disabled', 'true');
    // Off, but still there to read: a click on it does nothing.
    await page.getByTestId('data-grid-context-delete-rows').click({ force: true });
    await expect(page.getByTestId('delete-shots-dialog')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('delete-shots-dialog')).toHaveCount(0);
    await expect(page.getByTestId('data-notice').getByText(/open read-only/)).toBeVisible();
  });

  test('after a delete the table stays on the next shot', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    await page.getByTestId(`data-row-sh-${main}-3`).click();
    const next = await page.evaluate(
      (line) => {
        const shots = (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines.find((l) => l.id === line)!.shots;
        return `sh:${line}:${shots[3]!.id}`;
      },
      main,
    );
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('delete-shots-drawing-shift')).toBeVisible();
    await page.keyboard.press('g');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('delete-shots-dialog')).toBeHidden();
    await expect.poll(() => activeRowKey(page)).toBe(next);
  });

  test('sorting lengths from a station focuses the first shot and respects sorted line boundaries', async ({ page }) => {
    const [main, , sump] = await seed(page);
    await enterData(page);
    await page.getByTestId(`data-cell-st-${main}-1-comment`).click();
    await page.getByTestId('data-grid-header-length').hover();
    await page.getByTestId('data-grid-sort-length').click();
    const firstId = await page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore
      .getState().project!.lines[2]!.shots[1]!.id);
    await expect.poll(() => activeRowKey(page)).toBe(`sh:${sump}:${firstId}`);
    await page.getByTestId('data-rowtype-shots').click();
    const first = page.getByTestId(`data-cell-sh-${sump}-2-length`);
    await pasteInto(first, '10\n11');
    await expect(page.getByTestId('data-paste-fit')).toHaveText(/Fit Sump \(1\)/);
    await page.keyboard.press('Escape');
    await expect(first).toHaveText('3.0');
  });

  test('a paste stays within one line, and one good paste undoes in one step', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
    });
    const [main] = await seed(page);
    await enterData(page);
    const cell = (shot: number) => page.getByTestId(`data-cell-sh-${main}-${shot}-length`);
    const readings = () => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore
      .getState().project!.lines.map(line => line.shots.map(s => [s.length, s.azimuth_in])));
    const before = await readings();
    const paste = (text: string) => pasteInto(cell(4), text);
    // Past the line's end it is staged (data-paste-overflow.spec.ts).
    await paste('1.1\n2.2\n3.3\n4.4');
    await expect(page.getByTestId('data-paste-bar')).toBeVisible();
    await page.keyboard.press('Escape');
    expect(await readings()).toEqual(before);
    await paste('11\n12');
    await expect(cell(4)).toHaveText('11.0');
    await expect(cell(5)).toHaveText('12.0');
    await cell(5).click();
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('data-grid-cell-editor')).toHaveAttribute('placeholder', '12.0');
    await page.keyboard.press('Control+z');
    await expect(page.getByTestId('data-grid-cell-editor')).toHaveCount(0);
    await expect(cell(5)).toHaveText('12.0');
    expect((await readings())[0]!.slice(-2)).toEqual([[11, 180], [12, 250]]);
    await page.keyboard.press('Control+z');
    await expect.poll(readings).toEqual(before);
    await expect(cell(5)).toHaveText('9.0');
  });

  test('edits a shot length and a station comment, and undoes both', async ({ page }) => {
    // The mock records cell edits as undo steps only on request.
    await page.addInitScript(() => {
      (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
    });
    const [main] = await seed(page);
    await enterData(page);
    const length = () =>
      page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project!.lines[0]!.shots[0]!.length);
    const comment = (idx: number) =>
      page.evaluate(
        ({ main, idx }) =>
          (window as unknown as Stores).__E2E_TEST__.projectStore
            .getState()
            .stations.find((s) => s.station_ref.line_id === main && s.station_ref.station_index === idx)?.comment ?? null,
        { main, idx },
      );

    await editCell(page, `data-cell-sh-${main}-1-length`, '12.5');
    await expect.poll(length).toBe(12.5);
    await expect(page.getByTestId(`data-cell-sh-${main}-1-length`)).toHaveText('12.5');

    await editCell(page, `data-cell-st-${main}-3-comment`, 'Big room');
    await expect.poll(() => comment(3)).toBe('Big room');

    await page.keyboard.press('Control+z');
    await expect.poll(() => comment(3)).toBeNull();
    await page.keyboard.press('Control+z');
    await expect.poll(length).toBe(8);
  });

  test('a merge chip jumps to the partner row', async ({ page }) => {
    const [main, branch] = await seed(page);
    await enterData(page);
    // Needs the grid's spanCells: the chips span the station's shot-only cells.
    const chip = page.getByTestId(`data-chip-merge-st-${main}-2-${branch}-0`);
    // One station on two lines: the chip names the other line only.
    await expect(chip).toHaveText('Shared withBranch B');
    await expect(chip.locator('.sh-lpill')).toHaveText('Branch B');
    await chip.click();
    await expect.poll(() => activeRowKey(page)).toBe(`st:${branch}:0`);
    await expect(page.getByTestId(`data-row-st-${branch}-0`)).toBeInViewport();
    // The branch start names its parent line; the closure carries its misclosure.
    await expect(page.getByTestId(`data-chip-branch-st-${branch}-0-${main}-2`)).toHaveText('Shared withMain');
    await expect(page.locator(`[data-testid^="data-chip-misclosure-st-${main}-5-"]`)).toContainText('%');
  });

  test('a shared comment stays on its station and Detach asks before discarding it', async ({ page }) => {
    const [main, branch] = await seed(page);
    await enterData(page);
    const id = (key: string) => page.getByTestId(key);
    const comment = `data-cell-st-${branch}-0-comment`;
    const selected = id(comment).locator('xpath=ancestor::*[@role="gridcell"][1]');
    await editCell(page, comment, 'Check knot');
    await id('shown-identity-prompt-detach').click();
    await expect(id('unmerge-stations-dialog')).toHaveCount(0);
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await id('shown-identity-keep-edit').click();
    await id('shown-identity-prompt-proceed').click();
    await expect(id(comment)).toHaveText('Check knot');
    await expect(id(`data-cell-st-${main}-2-comment`)).toHaveText('Check knot');

    await id(comment).dblclick();
    await id('data-grid-cell-editor').fill('Discard this');
    await id('data-grid-cell-editor').press('Tab');
    await id('shown-identity-prompt-detach').click();
    await expect(selected).toHaveAttribute('aria-selected', 'true');
    await id('shown-identity-discard-edit').click();
    await expect(id('unmerge-stations-dialog')).toBeVisible();
    await expect(id(comment)).toHaveText('Check knot');
  });

  test('sorted rows say their line, and a copied row name finds its row', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const [main, branch] = await seed(page);
    await enterData(page);
    const row = page.getByTestId(`data-row-sh-${branch}-2`);
    await expect(row).not.toContainText('Branch B');
    // Scrolled there first: a click that has to scroll the row into view opens
    // the menu and closes it again when that scroll's event arrives.
    await row.click();
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Copy row name' }).or(page.getByText('Copy row name')).first().click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe('Branch B: 1 → 2');
    await page.getByTestId('data-find-input').fill(copied);
    await expect.poll(() => activeRowKey(page)).toMatch(new RegExp(`^sh:${branch}:`));
    await page.getByTestId('data-find-input').fill('');

    await page.getByTestId('data-grid-header-length').click({ button: 'right' });
    await page.getByText('Sort ascending').click();
    await expect(row).toContainText('Branch B:');
    await expect(page.getByTestId(`data-row-sh-${main}-1`)).toContainText('Main:');
  });

  test('"Show on map" opens the map pane on the row', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    await page.getByTestId(`data-row-st-${main}-3`).hover();
    await page.getByTestId(`data-row-map-st-${main}-3`).click();
    await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.uiStore.getState().selection))
      .toEqual({ type: 'station', stationRef: { line_id: main, station_index: 3 } });
    await page.getByTestId('data-map-pane-close').click();
    await expect(page.getByTestId('data-map-pane-header')).toHaveCount(0);
  });

  test('"Open in Survey" leaves a Back to Data chip that returns to the row', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    await page.getByTestId(`data-cell-sh-${main}-3-length`).click();
    await page.keyboard.press('Alt+s');
    await expect.poll(() => appMode(page)).toBe('survey');
    const chip = page.getByTestId('back-to-data');
    // The row by name, with its line.
    await expect(chip).toContainText('Main: 2 → 3');
    await chip.click();
    await expect.poll(() => appMode(page)).toBe('data');
    await expect.poll(() => activeRowKey(page)).toMatch(new RegExp(`^sh:${main}:`));
    await expect(page.getByTestId('back-to-data-chip')).toHaveCount(0);
  });

  test('"Open in Data" from Survey\'s table opens Data filtered to the line', async ({ page }) => {
    const [, branch] = await seed(page);
    await page.evaluate((branch) => {
      (window as unknown as Stores).__E2E_TEST__.uiStore.getState().setSelection({ type: 'station', stationRef: { line_id: branch, station_index: 1 } });
    }, branch);
    await page.keyboard.press('Control+3');
    await page.getByTestId('data-table-open-in-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState().filters.scope?.lineIds))
      .toEqual([branch]);
    await expect.poll(() => activeRowKey(page)).toBe(`st:${branch}:1`);
    await expect(page.locator('[data-testid^="data-row-st-"]').first()).toHaveAttribute('data-testid', `data-row-st-${branch}-0`);
  });
});

test('Data gutter Delete confirms a zero-length shot and Cancel preserves its fields', async ({ page }) => {
  await setupMockedPage(page);
  await createProject(page, 'Zero and tie');
  await seedProjectWithLines(page, [{
    name: 'Main',
    shots: [shot(45, 0, 0, 0, { comment: 'Check zero' }), shot(45, 0.001, 0, 0)],
  }]);
  const [main] = await lineIds(page);
  await enterData(page);
  const row = page.getByTestId(`data-row-sh-${main}-1`);
  const dialog = page.getByTestId('delete-shots-dialog');
  await row.click();
  await page.keyboard.press('Delete');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId(`data-cell-sh-${main}-1-comment`)).toHaveText('Check zero');
  await row.click();
  await page.keyboard.press('Delete');
  await dialog.getByRole('button', { name: 'Delete Shot' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore
    .getState().project!.lines[0]!.shots.map((s) => s.length))).toEqual([expect.closeTo(0.001, 7)]);
  await expect(page.getByTestId(`data-line-counts-${main}`)).toContainText('1 shot · 0.001 m');
});

test('a shot of exactly 0 m needs no choice; a short tie keeps it and shows its length', async ({ page }) => {
  await setupMockedPage(page);
  await createProject(page, 'Zero and tie inside');
  await seedProjectWithLines(page, [{ name: 'Main', shots: [shot(45, 8, 0, 0), shot(45, 0, 0, 0), shot(60, 0.04, 0, 0), shot(45, 9, 0, 0)] }]);
  // The mock lays every shot out 10 m long: say what the backend says of a zero.
  await page.evaluate(() => {
    const win = window as unknown as Stores & { __MOCK_IPC_OVERRIDES__?: Record<string, unknown> };
    const line = win.__E2E_TEST__.projectStore.getState().project!.lines[0]!.id;
    const none = {
      moves: [], depth_changes: [], removed_merges: [], removed_closures: [], closures_across_one_shot: [],
      closure_to_merge: [], removed_datums: [], removed_comments: [],
    };
    (win.__MOCK_IPC_OVERRIDES__ ??= {}).preview_delete_shot = {
      shift: { ...none, removed_stations: [{ line_id: line, station_index: 2 }] },
      split: { ...none, removed_stations: [] },
      shift_blocked: false,
      shift_blocked_reasons: [],
    };
  });
  const [main] = await lineIds(page);
  await enterData(page);
  await page.getByTestId(`data-row-sh-${main}-2`).click();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('delete-shots-lead')).toContainText('has a length of exactly 0');
  await expect(page.getByTestId('delete-shots-dialog').getByRole('radio')).toHaveCount(0);
  await expect(page.getByTestId('delete-shots-cancel')).toBeFocused();
  await page.keyboard.press('Escape');
  await page.getByTestId(`data-row-sh-${main}-3`).click();
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('delete-shots-lead')).toContainText('0.04 m');
  await expect(page.getByTestId('delete-shots-dialog').getByRole('radio')).toHaveCount(2);
});

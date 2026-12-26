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
    dataWorkspaceStore: { getState: () => { activeRowKey: string | null; mapPaneOpen: boolean; filters: { lineIds: number[] | null } } };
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
    await id('data-find-replace-toggle').click();
    await expect(id('data-find-locked')).toBeVisible();
    await checkToolbar(2);
    await id('data-replace-all').click({ trial: true });
    await id('data-find-clear').click();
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

  test('gutter Delete offers shot removal and Enter defaults to Cancel', async ({ page }) => {
    const [main] = await seed(page);
    await enterData(page);
    const row = page.getByTestId(`data-row-sh-${main}-3`);
    await row.click({ button: 'right' });
    await expect(page.getByTestId('data-grid-context-delete-rows')).toContainText('Del');
    await expect(page.getByTestId('data-grid-context-clear')).not.toContainText('Del');
    await page.keyboard.press('Escape');
    await row.click();
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('delete-shot-choice-cancel')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('delete-shot-choice-dialog')).toBeHidden();
    await expect(row).toBeVisible();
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
    await expect(page.getByTestId('data-notice')).toContainText('One row falls outside Sump');
    await expect(first).toHaveText('3.0');
  });

  test('paste stays within one line and rejects a bad measurement before writing', async ({ page }) => {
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
    await paste('1.1\n2.2\n3.3\n4.4');
    await expect(page.getByTestId('data-notice').getByText(/2 rows fall outside Main/)).toBeVisible();
    expect(await readings()).toEqual(before);
    await paste('3.2\t80\n0\t90');
    await expect(page.getByTestId('data-notice').getByText(/Length must be greater than 0/)).toBeVisible();
    expect(await readings()).toEqual(before);
    await expect(cell(4)).toHaveText('7.0');
    await paste('11\n12');
    await expect(cell(4)).toHaveText('11.0');
    await expect(cell(5)).toHaveText('12.0');
    await cell(5).click();
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('data-notice').getByText(/Required readings cannot be cleared/)).toBeVisible();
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
      .poll(() => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.dataWorkspaceStore.getState().filters.lineIds))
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
  // The generic preview demonstrates a junction and a closure. This line has neither.
  await page.evaluate((lineId) => {
    const win = window as unknown as { __MOCK_IPC_OVERRIDES__?: Record<string, unknown> };
    const overrides = (win.__MOCK_IPC_OVERRIDES__ ??= {});
    overrides.preview_delete_shot = {
      removed_station: { line_id: lineId, station_index: 0 },
      removed_merges: [], removed_closures: [], closure_to_merge: [],
      shift_blocked: false, shift_blocked_reasons: [], split_closure_to_merge: [], split_max_move_m: 0,
    };
  }, main);
  await enterData(page);
  const row = page.getByTestId(`data-row-sh-${main}-1`);
  const dialog = page.getByTestId('confirm-dialog');
  await row.click();
  await page.keyboard.press('Delete');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId(`data-cell-sh-${main}-1-comment`)).toHaveText('Check zero');
  await row.click();
  await page.keyboard.press('Delete');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore
    .getState().project!.lines[0]!.shots.map((s) => s.length))).toEqual([expect.closeTo(0.001, 7)]);
  await expect(page.getByTestId(`data-line-counts-${main}`)).toContainText('1 shot · 0.001 m');
});

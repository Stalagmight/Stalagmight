import { test, expect, type Page, type Locator } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForNoDialogs,
  type LineSeed,
} from './helpers/app';

/**
 * Sections in the Data workspace (#923): the Lines picker finds and filters by
 * Section, and the Sections dock follows the table. Ten Sections of five lines
 * - "Traverse 46" to "48" in the tenth, 49 and 50 in none - so the dock is far
 * longer than its window and most of its rows are unmounted.
 */

type Section = { id: number; name: string };
type Store = {
  projectStore: {
    getState: () => {
      project: { created_at: string; lines: { id: number; name: string | null; cave_section_id?: number | null }[]; cave_sections: Section[] };
      createCaveSection: (name: string, color: string, lineIds: number[]) => Promise<unknown>;
      undo: () => Promise<unknown>;
    };
    setState: (state: unknown) => void;
  };
  uiStore: {
    getState: () => {
      multiSelection: { lineId?: number }[];
      setSectionCollapsed: (projectKey: string, group: number, collapsed: boolean) => void;
      setGeometryMode: (mode: string, source: string) => void;
    };
  };
};
type E2EWindow = Window & { __E2E_TEST__: Store };

const pad = (n: number) => String(n).padStart(2, '0');
const COLORS = ['#3b82f6', '#22aa66', '#e0862f', '#b45fd0', '#d64f6a', '#2ba7b8', '#7da32a', '#d0a020', '#6f6ff0', '#c96a3a'];

const lines = (count: number): LineSeed[] =>
  Array.from({ length: count }, (_, i) => ({
    name: `Traverse ${pad(i + 1)}`,
    direction: 'in',
    shots: Array.from({ length: 6 }, (_s, j) => ({
      azimuth_in: (i * 37 + j * 11) % 360,
      azimuth_out: (i * 37 + j * 11) % 360,
      length: 5 + j,
      depth_in: 5,
      depth_out: 5,
      comment: i === 36 && j === 3 ? 'Check tie-off' : null,
    })),
  }));

/** Seed the project and enter Data. Returns line and Section ids by number. */
async function setup(page: Page, names: string[] = []): Promise<{ line: (n: number) => number; section: (n: number) => number }> {
  await createProject(page, 'Section study');
  await seedProjectWithLines(page, lines(50));
  await waitForMapReady(page);
  await waitForNoDialogs(page);
  const ids = await page.evaluate(
    async ([colors, given]) => {
      const store = (window as unknown as E2EWindow).__E2E_TEST__.projectStore;
      const lineIds = store.getState().project.lines.map((l) => l.id);
      for (let k = 0; k < 10; k++) {
        const name = given[k] ?? `Section ${String(k + 1).padStart(2, '0')}`;
        await store.getState().createCaveSection(name, colors[k]!, lineIds.slice(k * 5, Math.min(k * 5 + 5, 48)));
      }
      return { lines: lineIds, sections: store.getState().project.cave_sections.map((s) => s.id) };
    },
    [COLORS, names] as const,
  );
  return { line: (n) => ids.lines[n - 1]!, section: (n) => ids.sections[n - 1]! };
}

const enterData = async (page: Page) => {
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace').getByRole('grid')).toBeVisible();
};
const grid = (page: Page) => page.getByTestId('data-workspace').getByRole('grid');
const undo = (page: Page) => page.evaluate(() => (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().undo());
const picked = (page: Page) =>
  page.evaluate(() => (window as unknown as E2EWindow).__E2E_TEST__.uiStore.getState().multiSelection.map((s) => s.lineId));
const sectionOf = (page: Page, lineId: number) =>
  page.evaluate(
    (id) => (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project.lines.find((l) => l.id === id)?.cave_section_id ?? null,
    lineId,
  );
/** Line headers the table shows, top to bottom (few enough to be mounted). */
const tableLines = (page: Page) =>
  page.locator('[data-testid^="data-line-header-"] .font-semibold').allTextContents();

/** The row is wholly inside the dock's list, not just mounted. */
async function expectInDockView(page: Page, row: Locator): Promise<void> {
  const list = page.getByTestId('sections-list');
  await expect
    .poll(async () => {
      const [r, l] = await Promise.all([row.boundingBox(), list.boundingBox()]);
      return r !== null && l !== null && r.y >= l.y - 1 && r.y + r.height <= l.y + l.height + 1;
    })
    .toBe(true);
}
const inTable = (page: Page, id: number) => page.getByTestId(`line-in-table-${id}`);

test.beforeEach(async ({ page }) => {
  await setupMockedPage(page);
});

test.describe('Lines picker - Sections', () => {
  test('Alt+L, a Section name, Enter: only its lines, named on the button and chip @smoke', async ({ page }) => {
    const { line, section } = await setup(page);
    await enterData(page);
    await grid(page).focus();
    await page.keyboard.press('Alt+l');
    await expect(page.getByTestId('data-lines-search')).toBeFocused();
    // Eleven groups, not fifty lines.
    await expect(page.locator('[data-testid^="data-lines-group-row-"]')).toHaveCount(11);
    await expect(page.locator('[data-testid^="data-lines-item-"]')).toHaveCount(0);
    await page.keyboard.type('03');
    await expect(page.getByTestId(`data-lines-group-row-${section(3)}`)).toHaveAttribute('aria-expanded', 'true');
    await expect(page.getByTestId(`data-lines-group-count-${section(1)}`)).toHaveText('1 match in 5 lines');
    await page.keyboard.press('Enter');

    await expect(page.getByTestId('data-lines-menu')).toHaveCount(0);
    await expect(page.getByTestId('data-lines-button')).toHaveAccessibleName(/Section 03/);
    await expect(page.getByTestId('data-chip-lines')).toContainText('Section 03 (5 lines)');
    await expect(page.getByTestId('data-status-filtered')).toHaveText('Showing 65 of 650');
    // The keyboard is in the table, on the Section's first line; the dock shows it.
    await expect(grid(page)).toBeFocused();
    await expect(inTable(page, line(11))).toBeVisible();
    await page.keyboard.press('Control+End');
    await expect(inTable(page, line(15))).toBeVisible();

    // Moving up never leaves the active row behind the table's header.
    for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowUp');
    await expect
      .poll(async () => {
        const cell = await grid(page).locator('[data-active="true"]').first().boundingBox();
        const header = await grid(page).getByRole('columnheader').first().boundingBox();
        return cell !== null && header !== null && cell.y >= header.y + header.height - 1;
      })
      .toBe(true);

    // From far down the table, another Section starts at its top.
    await page.keyboard.press('Alt+l');
    await page.keyboard.type('Section 07');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId(`data-line-header-${line(31)}`)).toBeInViewport();
    await expect.poll(() => grid(page).evaluate((el) => el.scrollTop)).toBe(0);

    await page.getByTestId('data-chip-lines-remove').click();
    await expect(page.getByTestId('data-chips')).toHaveCount(0);
    await expect(page.getByTestId('data-status-filtered')).toHaveCount(0);
  });

  test('Unassigned, several Sections, and one switched off', async ({ page }) => {
    const { section } = await setup(page);
    await enterData(page);
    await page.getByTestId('data-lines-button').click();
    await page.getByTestId('data-lines-group-row-unassigned').hover();
    await page.getByTestId('data-lines-group-only-unassigned').click();
    await expect(page.getByTestId('data-chip-lines')).toContainText('Unassigned (2 lines)');
    await expect.poll(() => tableLines(page)).toEqual(['Traverse 49', 'Traverse 50']);
    await page.getByTestId(`data-lines-group-${section(10)}`).check();
    await expect(page.getByTestId('data-chip-lines')).toContainText('Section 10, Unassigned (5 lines)');

    await page.getByTestId('data-lines-all').check();
    await page.getByTestId(`data-lines-group-${section(5)}`).uncheck();
    await expect(page.getByTestId('data-chip-lines')).toContainText('All but Section 05 (45 lines)');
    await page.getByTestId(`data-lines-expand-${section(4)}`).click();
    await expect(page.locator('[data-testid^="data-lines-item-"]')).toHaveCount(5);
    await page.getByTestId('data-lines-search').press('Escape');
    await expect(page.getByTestId('data-lines-button')).toBeFocused();
    await page.getByTestId('data-chips-clear-all').click();
    await expect(page.getByTestId('data-chips')).toHaveCount(0);
  });

  test('a line assigned away stays, marked, until hidden; undo brings it back into the filter', async ({ page }) => {
    const { line, section } = await setup(page);
    await enterData(page);
    await grid(page).focus();
    await page.keyboard.press('Alt+l');
    await page.keyboard.type('unassigned');
    await page.keyboard.press('Enter');
    await expect.poll(() => tableLines(page)).toEqual(['Traverse 49', 'Traverse 50']);

    await page.getByTestId(`data-line-section-${line(49)}`).click();
    await page.getByTestId('data-section-search').fill('Section 10');
    await page.keyboard.press('Enter');
    await expect.poll(() => sectionOf(page, line(49))).toBe(section(10));
    await expect(page.getByTestId('data-chip-lines')).toContainText('Unassigned (1 line)');
    await expect(page.getByTestId('data-chip-left')).toContainText('1 line moved out, still shown');
    await expect.poll(() => tableLines(page)).toEqual(['Traverse 49', 'Traverse 50']);
    await expect(page.locator('[data-testid^="data-row-revealed-"]').first()).toHaveAttribute('title', /has moved out/);

    await page.getByTestId('data-chip-left-hide').click();
    await expect.poll(() => tableLines(page)).toEqual(['Traverse 50']);
    await undo(page);
    await expect.poll(() => tableLines(page)).toEqual(['Traverse 49', 'Traverse 50']);
    await expect(page.getByTestId('data-chip-left')).toHaveCount(0);
  });

  test('the filter is Data\'s own: Survey, the map and hidden Sections do not change it', async ({ page }) => {
    const { line, section } = await setup(page);
    // Hidden on the map, still in the table and the picker.
    await page.getByTestId(`section-header-${section(1)}`).hover();
    await page.getByTestId(`section-toggle-visibility-${section(1)}`).click();
    await expect(page.getByTestId(`section-header-${section(1)}`)).toHaveAttribute('data-hidden-on-map', 'true');
    await enterData(page);
    await grid(page).focus();
    await page.keyboard.press('Alt+l');
    await page.keyboard.type('Section 01');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-chip-lines')).toContainText('Section 01 (5 lines)');
    await expect(inTable(page, line(1))).toBeVisible();

    await page.getByTestId('mode-survey').click();
    await expect(page.getByTestId(`line-row-${line(1)}`)).toBeVisible();
    await expect(inTable(page, line(1))).toHaveCount(0);
    await expect(page.getByTestId(`section-header-${section(1)}`)).toHaveAttribute('data-hidden-on-map', 'true');
    // Alt+L is Data's key.
    await page.getByTestId(`line-row-${line(2)}`).press('Alt+l');
    await expect(page.getByTestId('data-lines-menu')).toHaveCount(0);

    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-chip-lines')).toContainText('Section 01 (5 lines)');
    await expect(inTable(page, line(1))).toBeVisible();
  });

  test('a new line starts in the one Section shown', async ({ page }) => {
    await setup(page);
    await enterData(page);
    await grid(page).focus();
    await page.keyboard.press('Alt+l');
    await page.keyboard.type('Section 04');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-chip-lines')).toBeVisible();
    await page.getByTestId('data-add-line').click();
    await expect(page.getByTestId('import-line-section-select')).toHaveText(/Section 04/);
  });

  test('without Sections the picker is the flat list of lines', async ({ page }) => {
    await createProject(page, 'Flat');
    await seedProjectWithLines(page, lines(3));
    await waitForMapReady(page);
    await waitForNoDialogs(page);
    await enterData(page);
    await page.getByTestId('data-lines-button').click();
    await expect(page.locator('[data-testid^="data-lines-item-"]')).toHaveCount(3);
    await expect(page.locator('[data-testid^="data-lines-group-"]')).toHaveCount(0);
    await page.getByTestId('data-lines-search').fill('02');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-chip-lines')).toContainText('Lines: Traverse 02');
  });
});

test.describe('Sections dock follows the Data table', () => {
  test('a keyboard jump shows the active line and keeps a multi-selection, the map closed or open @smoke', async ({ page }) => {
    const { line } = await setup(page);
    await enterData(page);
    await page.getByTestId(`line-row-${line(1)}`).click();
    await page.getByTestId(`line-row-${line(3)}`).click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('sections-selected-count')).toHaveText('3 selected');

    for (const map of ['closed', 'open']) {
      if (map === 'open') await page.getByTestId('data-map-toggle').click();
      await grid(page).focus();
      await page.keyboard.press('Control+End');
      await expect(inTable(page, line(50))).toBeVisible();
      await expectInDockView(page, page.getByTestId(`line-row-${line(50)}`));
      expect(await picked(page)).toEqual([line(1), line(2), line(3)]);
      await expect(page.getByTestId('sections-selected-count')).toHaveText('3 selected');
      await page.keyboard.press('Control+Home');
      await expectInDockView(page, page.getByTestId(`line-row-${line(1)}`));
      await expect(inTable(page, line(1))).toBeVisible();
    }
  });

  test('a right-click on a row of another line moves the mark there too', async ({ page }) => {
    const { line } = await setup(page);
    await enterData(page);
    await expect(inTable(page, line(1))).toBeVisible();
    await page.getByTestId(`data-row-st-${line(2)}-1`).click({ button: 'right' });
    await expect(inTable(page, line(2))).toBeVisible();
  });

  test('a pointer resting on the table does not pull the dock off the active line', async ({ page }) => {
    const { line } = await setup(page);
    await enterData(page);
    const box = (await grid(page).boundingBox())!;
    await page.mouse.move(box.x + 300, box.y + 120);
    await grid(page).focus();
    await page.keyboard.press('Control+End');
    await expectInDockView(page, page.getByTestId(`line-row-${line(50)}`));
    // Longer than the hover scroll waits, then away: neither moves the dock.
    await page.waitForTimeout(400);
    await expectInDockView(page, page.getByTestId(`line-row-${line(50)}`));
    await page.mouse.move(700, 10);
    await page.waitForTimeout(300);
    await expectInDockView(page, page.getByTestId(`line-row-${line(50)}`));
  });

  test('a find match in a collapsed Section opens it, and the find box keeps the keyboard', async ({ page }) => {
    const { line, section } = await setup(page);
    await enterData(page);
    // Collapse Section 08, which holds the match and is far below the fold.
    const header = page.getByTestId(`section-header-${section(8)}`);
    await page.evaluate((id) => {
      const { projectStore, uiStore } = (window as unknown as E2EWindow).__E2E_TEST__;
      uiStore.getState().setSectionCollapsed(projectStore.getState().project.created_at, id, true);
    }, section(8));
    await expect(header).toHaveCount(0);

    await page.getByTestId('data-find-input').click();
    await page.keyboard.type('tie-off');
    await expect(page.getByTestId('data-find-count')).toContainText('1 of 1');
    await expect(header).toHaveAttribute('aria-expanded', 'true');
    await expect(inTable(page, line(37))).toBeVisible();
    await expectInDockView(page, page.getByTestId(`line-row-${line(37)}`));
    await expect(page.getByTestId('data-find-input')).toBeFocused();

    // Closed again by the user, it stays closed on the same line; its header has the mark.
    await page.getByTestId(`section-collapse-${section(8)}`).click();
    await grid(page).focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId(`section-header-${section(8)}-in-table`)).toBeVisible();
    await expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  test('the dock shows the active line when it comes back, from the SpeleoDB tab or closed', async ({ page }) => {
    const { line } = await setup(page);
    await enterData(page);
    await page.getByTestId('workspace-tab-speleodb').click();
    await expect(page.getByTestId('sections-list')).toBeHidden();
    await grid(page).focus();
    await page.keyboard.press('Control+End');
    await page.getByTestId('workspace-tab-sections').click();
    await expect(inTable(page, line(50))).toBeVisible();
    await expectInDockView(page, page.getByTestId(`line-row-${line(50)}`));

    // And when the dock itself was closed.
    await page.getByTestId('panel-close-sections').click();
    await expect(page.getByTestId('sections-list')).toBeHidden();
    await grid(page).focus();
    await page.keyboard.press('Control+Home');
    await page.getByTestId('panel-tab-sections').click();
    await expect(inTable(page, line(1))).toBeVisible();
    await expectInDockView(page, page.getByTestId(`line-row-${line(1)}`));
  });

  test('in the read-only closure view the filter works and the lines stay where they are', async ({ page }) => {
    const { line } = await setup(page);
    // The closure-adjusted view only sticks with an eligible loop closure.
    await page.evaluate((lineId) => {
      const { projectStore, uiStore } = (window as unknown as E2EWindow).__E2E_TEST__;
      const project = projectStore.getState().project;
      const end = (station_index: number) => ({ line_id: lineId, station_index });
      projectStore.setState({
        project: {
          ...project,
          loop_closures: [{
            id: 1, station_a: end(0), station_b: end(6), path_length: 45, misclosure_distance: 0.3, error_percentage: 1,
            horizontal_misclosure: 0.25, vertical_misclosure: 0.15, strategy: 'Batch', is_aligned: false,
          }],
        },
      });
      uiStore.getState().setGeometryMode('closureAdjusted', 'e2e');
    }, line(1));
    await enterData(page);
    await expect(page.getByTestId('data-workspace')).toHaveAttribute('data-editing-blocked', 'true');
    await grid(page).focus();
    await page.keyboard.press('Alt+l');
    await page.keyboard.type('Section 07');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-chip-lines')).toContainText('Section 07 (5 lines)');
    await expect(inTable(page, line(31))).toBeVisible();
    await expect(page.getByTestId(`data-line-section-${line(31)}`)).toBeDisabled();
  });
});

test.describe('Sections dock - names and ranges', () => {
  test('names come before counts at the default width, and stay apart', async ({ page }) => {
    const { section } = await setup(page, ['Upstream gallery north', 'Upstream gallery south']);
    for (const n of [1, 2]) {
      const name = page.getByTestId(`section-name-${section(n)}`);
      const [nameBox, stats] = await Promise.all([name.boundingBox(), page.getByTestId(`section-stats-${section(n)}`).boundingBox()]);
      expect(stats!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
      // Nothing of the name is cut off.
      expect(await name.evaluate((el) => [...el.children].every((c) => c.scrollWidth <= c.clientWidth || c.clientWidth === 0))).toBe(true);
    }
    await expect(page.getByTestId(`section-header-${section(2)}`)).toHaveAttribute('title', /^Upstream gallery south\n/);
  });

  test('Shift selects 1 to 3, the group moves without 4, and undo puts all three back', async ({ page }) => {
    const { line, section } = await setup(page);
    await enterData(page);
    await page.getByTestId(`line-row-${line(1)}`).click();
    await page.getByTestId(`line-row-${line(3)}`).click({ modifiers: ['Shift'] });
    expect(await picked(page)).toEqual([line(1), line(2), line(3)]);
    await expect(page.getByTestId('sections-selected-count')).toHaveAttribute('title', 'Traverse 01\nTraverse 02\nTraverse 03');

    await page.getByTestId(`line-row-${line(2)}`).click({ button: 'right' });
    await page.getByRole('button', { name: 'Move 3 Lines to Section' }).hover();
    await page.getByTestId('context-menu-submenu').getByRole('button', { name: 'Section 02' }).click();
    for (const n of [1, 2, 3]) await expect.poll(() => sectionOf(page, line(n))).toBe(section(2));
    expect(await sectionOf(page, line(4))).toBe(section(1));
    await expect(page.getByTestId('sections-selected-count')).toHaveText('3 selected');

    await undo(page);
    for (const n of [1, 2, 3, 4, 5]) await expect.poll(() => sectionOf(page, line(n))).toBe(section(1));
    expect(await sectionOf(page, line(6))).toBe(section(2));
    expect(await picked(page)).toEqual([line(1), line(2), line(3)]);
    await expect(page.getByTestId('sections-selected-count')).toHaveText('3 selected');
  });

  test('a range reaches lines that are not mounted, and takes in a collapsed Section', async ({ page }) => {
    const { line, section } = await setup(page);
    await page.getByTestId(`section-collapse-${section(2)}`).click();
    await page.getByTestId(`line-row-${line(1)}`).click();
    await page.keyboard.press('End');
    await page.getByTestId(`line-row-${line(50)}`).click({ modifiers: ['Shift'] });
    await expect(page.getByTestId('sections-selected-count')).toHaveText('50 selected');
    // Ctrl takes one out again; the list does not jump away from it.
    await page.getByTestId(`line-row-${line(49)}`).click({ modifiers: ['Control'] });
    await expect(page.getByTestId('sections-selected-count')).toHaveText('49 selected');
    await expectInDockView(page, page.getByTestId(`line-row-${line(49)}`));
    await page.keyboard.press('Home');
    await expect(page.getByTestId(`section-header-${section(2)}-selected`)).toHaveText('5 selected');
    await expect(page.getByTestId(`section-header-${section(2)}`)).toHaveAttribute('aria-expanded', 'false');
  });
});

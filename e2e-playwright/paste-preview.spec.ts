/**
 * E2E: a paste with a value its cell cannot take (#917).
 *
 * Data and Survey hold it in the table: nothing is written until every problem
 * is fixed, then all of it is, in one undo step. Add line's rows are a form, so
 * there the refused text stays in its cell and Create waits. A tie of 0.001 m
 * reads as 0.001 in all three.
 *
 * Real keys and the real clipboard, over the mocked IPC. The mock applies
 * `execute_batch` and undoes it (`__E2E_MOCK_UNDO_EDITS__`), so "stored" below
 * is what the project holds after the command, not what the grid shows.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

type Stored = Array<{ length: number; azimuth_in: number; depth_out: number; left: number | null }>;
type Stores = {
  __E2E_TEST__: {
    projectStore: {
getState: () => { project: { lines: Array<{ id: number; shots: Stored }> } };
      setState: (s: Record<string, unknown>) => void;
    };
  };
};

const shot = (azimuth: number, length: number, depthIn: number, depthOut: number) => ({
  azimuth_in: azimuth,
  azimuth_out: azimuth,
  length,
  depth_in: depthIn,
  depth_out: depthOut,
  left: 0.5,
  right: 1,
  up: 1.5,
  down: 0.25,
});
const SEEDS: LineSeed[] = [
  { name: 'Main', shots: [shot(10, 5.2, 0, 1), shot(20, 7.9, 1, 2), shot(30, 6, 2, 3), shot(40, 4, 3, 4), shot(50, 9, 4, 5)] },
  { name: 'Side', shots: [shot(90, 3, 5, 6)] },
];

async function seed(page: Page): Promise<number> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
  });
  await setupMockedPage(page);
  await createProject(page, 'Synthetic paste');
  await seedProjectWithLines(page, SEEDS);
  return page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project.lines[0]!.id);
}

/** Length, azimuth, depth out and left of the first line's shots, without the
 *  noise past float32 precision the project's arrays carry. */
const stored = (page: Page) =>
  page.evaluate(() => {
    const clean = (v: number | null) => (v === null ? null : Number(v.toFixed(4)));
    return (window as unknown as Stores).__E2E_TEST__.projectStore
      .getState()
      .project.lines[0]!.shots.map((s) => [clean(s.length), clean(s.azimuth_in), clean(s.depth_out), clean(s.left)]);
  });

async function pasteAt(page: Page, testId: string, text: string): Promise<void> {
  await page.evaluate((value) => navigator.clipboard.writeText(value), text);
  await page.getByTestId(testId).click();
  await page.keyboard.press('ControlOrMeta+v');
}

async function retype(page: Page, value: string): Promise<void> {
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type(value);
  await page.keyboard.press('Enter');
}

test.describe('A paste with a bad value: Data', () => {
  let line: number;
  const cell = (n: number, key: string) => `data-cell-sh-${line}-${n}-${key}`;
  test.beforeEach(async ({ page }) => {
    line = await seed(page);
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
  });

  test('is held whole, fixed in place with the keyboard, written once and undone once', async ({ page }) => {
    const before = await stored(page);
    // The issue's own values: a good pair, then a zero length beside a new azimuth.
    await pasteAt(page, cell(1, 'length'), '3.2\t80\n0\t90');
    const summary = page.getByTestId('data-grid-paste-summary');
    await expect(summary).toContainText('4 values, 1 to fix.');
    expect(await stored(page)).toEqual(before);

    // The first problem is open, with the pasted text and the rule beside it.
    const editor = page.getByTestId('data-grid-cell-editor');
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('0');
    await expect(page.getByTestId('data-grid-cell-problem')).toContainText('Length must be greater than 0.');
    await expect(page.getByTestId('data-grid-cell-problem')).toContainText('For a tie, type 0.001.');
    await expect(page.getByTestId('data-grid-paste-apply')).toBeDisabled();

    await retype(page, '0.001');
    await expect(page.getByTestId('data-grid-paste-apply')).toBeFocused();
    expect(await stored(page)).toEqual(before);
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('data-grid-paste-strip')).toHaveCount(0);
    const after = await stored(page);
    expect(after.slice(0, 2)).toEqual([[3.2, 80, 1, 0.5], [0.001, 90, 2, 0.5]]);
    expect(after.slice(2)).toEqual(before.slice(2));
    await expect(page.getByTestId(cell(2, 'length'))).toHaveText('0.001');

    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => stored(page)).toEqual(before);
    await expect(page.getByTestId(cell(2, 'length'))).toHaveText('7.9');
  });

  test('whole shots with a comment land on the shots, past the stations between them', async ({ page }) => {
    const before = await stored(page);
    await pasteAt(page, cell(1, 'length'), '3\t11\t0\t1\t1\t1\t1\t1\t\tsilty\n4\t12\t1\t2\t2\t1\t1\t1\tJ\tlow');
    await expect(page.getByTestId(cell(2, 'comment'))).toHaveText('low');
    await expect(page.getByTestId('data-grid-paste-strip')).toHaveCount(0);
    expect((await stored(page)).slice(0, 2)).toEqual([[3, 11, 1, 1], [4, 12, 2, 2]]);
    await page.keyboard.press('ControlOrMeta+z');
    await expect.poll(() => stored(page)).toEqual(before);
  });

  test('one correction is offered for the values written the same way', async ({ page }) => {
    await pasteAt(page, cell(1, 'length'), '4.4 m\t10\t1\t2\t-\n5.1 m\t20\t2\t3\t-\n5.8 m\t30\t3\t4\t-');
    await expect(page.getByTestId('data-grid-paste-summary')).toContainText('6 to fix.');
    await retype(page, '4.4');
    await expect(page.getByTestId('data-grid-paste-offer')).toContainText('2 more Len values are a number and "m".');
    await page.keyboard.press('F9');
    await expect(page.getByTestId('data-grid-paste-summary')).toContainText('3 to fix.');
    // The dashes: empty one, then the others.
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Enter');
    await page.getByTestId('data-grid-paste-offer-apply').click();
    await expect(page.getByTestId('data-grid-paste-summary')).toContainText('ready to paste.');
    await page.getByTestId('data-grid-paste-apply').click();
    await expect.poll(async () => (await stored(page)).slice(0, 3).map(([length, , , left]) => [length, left])).toEqual([[4.4, null], [5.1, null], [5.8, null]]);
  });

  test('F8 walks the problems, Esc leaves the table as it was', async ({ page }) => {
    const before = await stored(page);
    await pasteAt(page, cell(2, 'length'), '0\t20\n6\t400\nabc\t40');
    const editor = page.getByTestId('data-grid-cell-editor');
    await expect(editor).toHaveValue('0');
    await page.keyboard.press('F8');
    await expect(editor).toHaveValue('400');
    await expect(page.getByTestId('data-grid-cell-problem')).toContainText('Azimuth must be between 0 and 360.');
    await page.keyboard.press('F8');
    await expect(editor).toHaveValue('abc');
    await page.keyboard.press('Shift+F8');
    await expect(editor).toHaveValue('400');
    await page.keyboard.press('Escape'); // the editor
    await expect(page.getByTestId('data-grid-paste-strip')).toBeVisible();
    await page.keyboard.press('Escape'); // the paste
    await expect(page.getByTestId('data-grid-paste-strip')).toHaveCount(0);
    await expect(page.getByTestId(cell(2, 'length'))).toHaveText('7.9');
    expect(await stored(page)).toEqual(before);
    // The same place is selected, so the corrected sheet can be pasted at once.
    await page.evaluate(() => navigator.clipboard.writeText('8\t21'));
    await page.keyboard.press('ControlOrMeta+v');
    await expect.poll(async () => (await stored(page))[1]!.slice(0, 2)).toEqual([8, 21]);
  });

  test('a frozen shot is told apart from a bad value and keeps its readings', async ({ page }) => {
    await page.evaluate((id) => {
      (window as unknown as Stores).__E2E_TEST__.projectStore.setState({ frozenShots: [{ line_id: id, shot_index: 1 }] });
    }, line);
    await pasteAt(page, cell(1, 'length'), '3\t11\n4\t12');
    await expect(page.getByTestId('data-grid-cell-problem')).toContainText('Geometry locked');
    await expect(page.getByTestId('data-grid-cell-editor')).toHaveCount(0);
    await page.keyboard.press('Delete');
    await page.keyboard.press('F9'); // its azimuth too
    await page.getByTestId('data-grid-paste-apply').click();
    await expect.poll(async () => (await stored(page)).slice(0, 2).map((s) => s.slice(0, 2))).toEqual([[3, 11], [7.9, 20]]);
  });

  test('follows a sort and a filter, and waits while Data is away', async ({ page }) => {
    await pasteAt(page, cell(1, 'length'), '3\nx');
    await page.getByTestId('data-rowtype-stations').click();
    await expect(page.getByTestId(cell(2, 'length'))).toHaveText('x');
    await expect(page.getByTestId(`data-row-revealed-sh-${line}-2`)).toBeVisible();
    await page.getByTestId('mode-survey').click();
    await expect(page.getByTestId('toast').getByText('Your paste is still open in Data. It is not saved yet.')).toBeVisible();
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-grid-paste-summary')).toContainText('2 values, 1 to fix.');
    await expect(page.getByTestId(cell(1, 'length'))).toHaveText('3.0');
  });

  test('a read-only project refuses a paste and says why', async ({ page }) => {
    const before = await stored(page);
    await page.evaluate(() => {
      (window as unknown as Stores).__E2E_TEST__.projectStore.setState({ fileReadOnlyReason: 'synthetic' });
    });
    await expect(page.getByTestId('data-readonly-banner')).toBeVisible();
    await pasteAt(page, cell(1, 'length'), '3\n0');
    await expect(page.getByTestId('data-notice').getByText(/newer version/)).toBeVisible();
    await expect(page.getByTestId('data-grid-paste-strip')).toHaveCount(0);
    expect(await stored(page)).toEqual(before);
  });

  test('a typed zero stays with its rule; a click elsewhere does not drop it', async ({ page }) => {
    const before = await stored(page);
    await page.getByTestId(cell(1, 'length')).click();
    await page.keyboard.type('0');
    await page.keyboard.press('Enter');
    const problem = page.getByTestId('data-grid-cell-problem');
    await expect(problem).toContainText('Length must be greater than 0.');
    await expect(problem).toContainText('Esc keeps 5.2.');
    await page.getByTestId(cell(3, 'length')).click();
    await expect(page.getByTestId('data-grid-cell-editor')).toHaveValue('0');
    await expect(page.getByTestId('data-grid-cell-editor')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId(cell(1, 'length'))).toHaveText('5.2');
    expect(await stored(page)).toEqual(before);
  });
});

test.describe('A paste with a bad value: Survey', () => {
  test.beforeEach(async ({ page }) => {
    await seed(page);
    await page.keyboard.press('Control+3');
    await expect(page.getByTestId('grid-cell-0-length')).toBeVisible();
  });

  test('is held over the shots and the new rows it adds', async ({ page }) => {
    const before = await stored(page);
    await pasteAt(page, 'grid-cell-4-length', '9.5\t51\t4\t5\n0\t61\t5\t6');
    await expect(page.getByTestId('grid-paste-summary')).toContainText('1 new shot: 8 values, 1 to fix.');
    // In view, although the strip took its height from a short table.
    await expect(page.getByTestId('grid-cell-editor')).toBeInViewport({ ratio: 0.9 });
    await expect(page.getByTestId('grid-cell-problem')).toBeInViewport({ ratio: 0.9 });
    expect(await stored(page)).toEqual(before);
    await retype(page, '0.001');
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await stored(page)).length).toBe(6);
    expect((await stored(page)).slice(4).map((s) => s.slice(0, 2))).toEqual([[9.5, 51], [0.001, 61]]);
    await expect(page.getByTestId('grid-cell-5-length')).toHaveText('0.001');
    await page.getByTestId('grid-cell-5-length').click();
    await expect(page.getByTestId('detail-panel')).toContainText('0.001 m');
  });

  test('the other view or another line on screen keeps it, and coming back shows it', async ({ page }) => {
    await pasteAt(page, 'grid-cell-0-length', '0');
    await expect(page.getByTestId('grid-paste-strip')).toBeVisible();
    await page.keyboard.press('Escape');
    const waiting = page.getByTestId('toast').getByText(/Your paste is still open in the data table of/).first();
    await page.getByTestId('data-table-view-stations').click();
    await expect(waiting).toBeVisible();
    await page.getByTestId('data-table-view-shots').click();
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('0');

    const line = async (name: string) => {
      await page.getByTestId('data-table-line-pill').click();
      await page.getByTestId('data-table-line-menu-list').getByRole('button', { name }).click();
      await expect(page.getByTestId('data-table-line-pill')).toContainText(name);
    };
    await line('Side');
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('3.0');
    await expect(page.getByTestId('grid-paste-strip')).toHaveCount(0);
    await line('Main');
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('0');
    await page.getByTestId('grid-paste-cancel').click();
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('5.2');
  });

  test('the Undo button takes it back also when the project has nothing to undo', async ({ page }) => {
    const undo = page.getByTestId('toolbar-undo-button');
    await expect(undo).toBeDisabled();
    await pasteAt(page, 'grid-cell-0-length', '0');
    await retype(page, '4');
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('4.0');
    await undo.click();
    await expect(page.getByTestId('grid-cell-0-length')).toHaveText('0');
    await undo.click();
    await expect(page.getByTestId('grid-paste-strip')).toHaveCount(0);
    await expect(undo).toBeDisabled();
  });
});

test.describe('A paste with a bad value: Add line', () => {
  test('stays in its cells, named in the footer, until fixed', async ({ page }) => {
    await seed(page);
    await page.getByTestId('mode-data').click();
    await page.getByTestId('data-add-line').click();
    await page.getByTestId('line-start-field').click();
    await page.getByTestId('line-start-map').click();
    await pasteAt(page, 'new-line-cell-0-length', '10\t90\t5\t6\n0\t95\t6\t7\n0.001\t100\t7\t7');
    await expect(page.getByTestId('new-line-cell-1-length')).toHaveText('0');
    await expect(page.getByTestId('new-line-cell-2-length')).toHaveText('0.001');
    await expect(page.getByTestId('import-line-blocker')).toContainText('Row 2, Len: "0". Length must be greater than 0.');
    await expect(page.getByTestId('import-line-create')).toBeDisabled();

    await page.getByTestId('import-line-go-to-cell').click();
    await expect(page.getByTestId('new-line-cell-problem')).toContainText('For a tie, type 0.001.');
    await page.keyboard.type('4');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('import-line-create')).toBeEnabled();

    // In a column hidden since: the way there brings it back.
    await pasteAt(page, 'new-line-cell-2-kind', 'x');
    await page.getByTestId('new-line-columns-menu').click();
    await page.getByTestId('new-line-col-vis-kind').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('new-line-header-kind')).toHaveCount(0);
    await expect(page.getByTestId('import-line-blocker')).toContainText('Row 3, J/R: "x". Use J, R or leave it empty.');
    await page.getByTestId('import-line-go-to-cell').click();
    await expect(page.getByTestId('new-line-cell-2-kind')).toHaveText('x');
    await page.keyboard.press('Delete');
    await expect(page.getByTestId('import-line-create')).toBeEnabled();
  });
});

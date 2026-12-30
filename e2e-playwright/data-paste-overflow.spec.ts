/**
 * E2E: a paste in the Data workspace that runs past the end of its line.
 *
 * It is staged in the table, not written: 1 keeps the rows that fit, 2 appends
 * the rest as new shots, 3 writes them on the next lines, Enter applies, Escape
 * cancels. Every case checks the stored readings of ALL lines, not only the
 * cells on screen, and that one undo takes the whole paste back.
 *
 * Fully synthetic project: Main (5 shots), Branch B (2), Sump (3).
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Locator, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, type LineSeed } from './helpers/app';

interface Shot {
  id: number;
  length: number;
  azimuth_in: number;
  depth_in: number;
  depth_out: number;
}
interface Stores {
  __E2E_TEST__: {
    projectStore: {
      getState: () => { project: { lines: { id: number; shots: Shot[] }[] } };
      setState: (state: { fileReadOnlyReason: string | null }) => void;
    };
  };
  __MOCK_EXECUTE_BATCH_CALLS__?: unknown[][];
}

const shot = (length: number, i: number): LineSeed['shots'][number] => ({
  azimuth_in: 40 + 10 * i,
  azimuth_out: 40 + 10 * i,
  length,
  depth_in: 2 + i,
  depth_out: 3 + i,
  left: 0.5,
  right: 1,
  up: 1.5,
  down: 0.25,
});
const LENGTHS = { Main: [8, 6.5, 11, 7, 9], 'Branch B': [4.5, 6], Sump: [5, 3, 9.5] };

let main = 0;
let branch = 0;
let sump = 0;

// The survey's numbers are float32: read them back as they were typed.
const lengths = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as Stores).__E2E_TEST__.projectStore
      .getState()
      .project.lines.map((l) => l.shots.map((s) => Number(s.length.toPrecision(6)))),
  );
const batches = (page: Page) => page.evaluate(() => (window as unknown as Stores).__MOCK_EXECUTE_BATCH_CALLS__ ?? []);
const cell = (page: Page, line: number, position: number, col = 'length') => page.getByTestId(`data-cell-sh-${line}-${position}-${col}`);
const draft = (page: Page, step: number, col: string) => page.getByTestId(`data-draft-cell-shot-${step}-${col}`);
const bar = (page: Page) => page.getByTestId('data-paste-bar');
const detail = (page: Page) => page.getByTestId('data-paste-detail');
const editor = (page: Page) => page.getByTestId('data-grid-cell-editor');
const BEFORE = Object.values(LENGTHS);

async function paste(target: Locator, text: string): Promise<void> {
  await target.click();
  await target.evaluate((el, data) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', data);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, text);
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await setupMockedPage(page);
  await createProject(page, 'Paste past the line');
  await seedProjectWithLines(page, Object.entries(LENGTHS).map(([name, ls]) => ({ name, shots: ls.map(shot) })));
  const ids = await page.evaluate(() => (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project.lines.map((l) => l.id));
  [main, branch, sump] = ids as [number, number, number];
  await page.getByTestId('mode-data').click();
  await expect(page.getByTestId('data-workspace')).toBeVisible();
});

test('an exact fit is written at once; one row more is staged and writes nothing', async ({ page }) => {
  await paste(cell(page, main, 4), '7.1\n9.1');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7.1, 9.1], [4.5, 6], [5, 3, 9.5]]);
  await expect(bar(page)).toHaveCount(0);

  await paste(cell(page, main, 4), '1.1\n2.2\n3.3');
  await expect(page.getByTestId('data-paste-title')).toHaveText('Staged paste (3 rows)');
  await expect(page.getByTestId('data-paste-fit')).toHaveText(/Fit Main \(2\)/);
  await expect(page.getByTestId('data-paste-append')).toHaveText(/Append 1 shot/);
  await expect(page.getByTestId('data-paste-spill')).toHaveText(/Spill to Branch B \(1\)/);
  await expect(detail(page)).toContainText('1 row does not fit on');
  await expect(page.getByTestId('data-paste-announce')).toContainText('1 row does not fit on Main and is left out.');
  // Old and new side by side; a fence under Main's last station.
  await expect(cell(page, main, 4)).toHaveText('7.11.1');
  await expect(cell(page, main, 4).locator('del')).toHaveText('7.1');
  await expect(cell(page, branch, 1)).toHaveText('4.5');
  const fence = await page.getByTestId('data-grid-stage-fence').boundingBox();
  const last = await page.getByTestId(`data-row-st-${main}-5`).boundingBox();
  expect(Math.abs(fence!.y - (last!.y + last!.height))).toBeLessThan(4);

  // Cancel: the values, and the step before the paste, are as they were.
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  await expect(cell(page, main, 4)).toHaveText('7.1');
  expect(await batches(page)).toHaveLength(1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => lengths(page)).toEqual(BEFORE);
});

test('undo while it is staged takes the paste back, not the edit before it', async ({ page }) => {
  await paste(cell(page, main, 1), '8.8');
  await expect.poll(() => lengths(page).then((l) => l[0]![0])).toBe(8.8);
  await paste(cell(page, main, 5), '1\n2');
  await expect(bar(page)).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(bar(page)).toHaveCount(0);
  expect((await lengths(page))[0]![0]).toBe(8.8);
  await page.keyboard.press('Control+z');
  await expect.poll(() => lengths(page)).toEqual(BEFORE);
});

test('the Undo button takes it back too, also with no history yet', async ({ page }) => {
  await paste(cell(page, main, 5), '1\n2');
  await expect(bar(page)).toBeVisible();
  await page.getByTestId('toolbar-undo-button').click();
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByTestId('toolbar-undo-button')).toBeDisabled();
  expect(await lengths(page)).toEqual(BEFORE);
});

test('1 fits: Enter writes the rows of the line, one undo step', async ({ page }) => {
  await paste(cell(page, main, 4), '1.1\n2.2\n3.3\n4.4');
  await page.keyboard.press('Enter');
  await expect(bar(page)).toHaveCount(0);
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 1.1, 2.2], [4.5, 6], [5, 3, 9.5]]);
  expect(await batches(page)).toHaveLength(1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => lengths(page)).toEqual(BEFORE);
});

test('3 spills over two lines only after it is chosen, with a count per line', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2\n3.3\n4.4');
  await expect(page.getByTestId('data-paste-spill')).toHaveText(/Spill to 2 lines \(3\)/);
  await page.keyboard.press('3');
  await expect(page.getByTestId('data-paste-spill')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('data-paste-announce')).toHaveText('Overwrites 3 rows: Branch B (2), Sump (1).');
  await expect(cell(page, branch, 1).locator('del')).toHaveText('4.5');
  await expect(page.locator('.sg-staged-warning')).toHaveCount(3);
  expect(await lengths(page)).toEqual(BEFORE);
  await page.keyboard.press('Enter');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1], [2.2, 3.3], [4.4, 3, 9.5]]);
  await page.keyboard.press('Control+z');
  await expect.poll(() => lengths(page)).toEqual(BEFORE);
});

test('2 appends from the keyboard: Enter walks the missing readings, then writes shots and edits as one step', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2\n3.3');
  await page.keyboard.press('2');
  await expect(page.getByTestId('data-draft-shot-1')).toContainText('5 → 6');
  await expect(page.getByTestId('data-draft-shot-2')).toContainText('6 → 7');
  await expect(draft(page, 1, 'length')).toHaveText('2.2');
  await expect(draft(page, 1, 'azimuth')).toHaveText('req');
  await expect(detail(page)).toContainText('6 readings to fill in.');
  // The drafts stand between Main's last station and Branch B's header.
  const y = async (l: Locator) => (await l.boundingBox())!.y;
  expect(await y(page.getByTestId('data-draft-shot-1'))).toBeGreaterThan(await y(page.getByTestId(`data-row-st-${main}-5`)));
  expect(await y(page.getByTestId('data-draft-shot-2'))).toBeLessThan(await y(page.getByTestId(`data-line-header-${branch}`)));

  // Enter cannot write yet: it opens the first missing cell. A digit is a reading there.
  await page.keyboard.press('Enter');
  for (const value of ['270', '7', '8.5', '15', '8.5']) {
    await expect(editor(page)).toBeFocused();
    await editor(page).fill(value);
    await page.keyboard.press('Enter');
  }
  await expect(detail(page)).toContainText('1 reading to fill in.');
  expect(await lengths(page)).toEqual(BEFORE);
  await editor(page).fill('9');
  await page.keyboard.press('Enter');
  await expect(editor(page)).toHaveCount(0);
  await expect(page.getByTestId('data-paste-apply')).toHaveText(/Apply/);
  expect(await batches(page)).toHaveLength(0);
  await page.keyboard.press('Enter');

  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1, 2.2, 3.3], [4.5, 6], [5, 3, 9.5]]);
  const added = await page.evaluate(() =>
    (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project.lines[0]!.shots.slice(-2).map((s) => [s.azimuth_in, s.depth_in, s.depth_out]),
  );
  expect(added).toEqual([[270, 7, 8.5], [15, 8.5, 9]]);
  expect(await batches(page)).toHaveLength(1);
  // The cursor is on the last new shot, the keyboard in the table.
  await expect(bar(page)).toHaveCount(0);
  await expect(cell(page, main, 7)).toBeInViewport();
  await expect(page.locator('[data-active-cell="true"]').getByTestId(`data-cell-sh-${main}-7-length`)).toBeVisible();
  await expect(page.locator('[role="grid"]')).toBeFocused();

  // Undone, the table stays there: the cursor is on the shot before them.
  await page.keyboard.press('Control+z');
  await expect.poll(() => lengths(page)).toEqual(BEFORE);
  await expect(page.locator('[data-active-cell="true"]').getByTestId(`data-cell-sh-${main}-5-length`)).toBeVisible();
  await expect(page.locator('[role="grid"]')).toBeFocused();
});

test('the next cell is open before another key can arrive: no typed digit is lost', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2\n3.3');
  await page.keyboard.press('2');
  // Within one task: Enter, then what the very next key press would find.
  const press = (selector: string) =>
    page.evaluate(async (sel) => {
      document.querySelector(sel)!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
      const editor = document.activeElement;
      const label = editor instanceof HTMLTextAreaElement ? editor.getAttribute('aria-label') : 'no editor';
      return [label, document.querySelector('[data-active-cell="true"] [data-testid]')?.getAttribute('data-testid')];
    }, selector);
  expect((await press('[data-testid="data-workspace"] [role="grid"]'))[1]).toBe('data-draft-cell-shot-1-azimuth');
  await editor(page).fill('270');
  const next = await press('[data-testid="data-grid-cell-editor"]');
  expect(next[0]).toContain('Depth In');
  expect(next[1]).toBe('data-draft-cell-shot-1-depth_in');
  await expect(draft(page, 1, 'azimuth')).toHaveText('270.0');
});

test('whole shots with a comment append at once, past the station rows', async ({ page }) => {
  const row = (l: number) => [l, 120, 7, 8, 0.4, 0.6, 1, 2, 'J', 'silt'].join('\t');
  await paste(cell(page, main, 5), [1.1, 2.2, 3.3].map(row).join('\n'));
  await page.keyboard.press('2');
  await expect(draft(page, 2, 'comment')).toHaveText('silt');
  await expect(page.getByTestId('data-paste-apply')).toHaveText(/Apply/);
  await page.keyboard.press('Enter');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1, 2.2, 3.3], [4.5, 6], [5, 3, 9.5]]);
  await expect(page.getByTestId(`data-kind-sh-${main}-7`)).toHaveText('J');
});

test('with the mouse: choose, double-click a missing cell, paste a block into the new shots, apply', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2\n3.3');
  await page.getByTestId('data-paste-append').click();
  await draft(page, 1, 'azimuth').dblclick();
  await editor(page).fill('400');
  await page.keyboard.press('Enter');
  await expect(editor(page)).toBeVisible(); // out of range: still open on it
  await page.keyboard.press('Escape');
  await expect(bar(page)).toBeVisible(); // Escape closed the editor, not the stage
  await paste(draft(page, 1, 'azimuth'), '10\t7\t8\n20\t8\t9');
  await expect(detail(page)).not.toContainText('to fill in');
  await expect(draft(page, 2, 'depth_out')).toHaveText('9.0');
  // One row too many for the new shots: refused, the readings stay.
  await paste(draft(page, 2, 'azimuth'), '1\n2');
  await expect(page.getByTestId('data-notices')).toContainText(/do not fit in the new shots/);
  await expect(draft(page, 2, 'azimuth')).toHaveText('20.0');
  await page.getByTestId('data-paste-apply').click();
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1, 2.2, 3.3], [4.5, 6], [5, 3, 9.5]]);
});

test('Shots only: the next row is the next line, and it is still staged', async ({ page }) => {
  await page.getByTestId('data-rowtype-shots').click();
  await paste(cell(page, main, 4), '1.1\n2.2\n3.3\n4.4');
  await expect(page.getByTestId('data-paste-spill')).toHaveText(/Spill to Branch B \(2\)/);
  expect(await lengths(page)).toEqual(BEFORE);
  await page.keyboard.press('2');
  await expect(draft(page, 2, 'length')).toHaveText('4.4');
  await page.keyboard.press('Escape');
  await expect(draft(page, 1, 'length')).toHaveCount(0);
  expect(await batches(page)).toHaveLength(0);
});

test('a collapsed line is passed over, and the bar says so', async ({ page }) => {
  await page.getByTestId(`data-line-toggle-${branch}`).click();
  await paste(cell(page, main, 5), '1.1\n2.2');
  await expect(page.getByTestId('data-paste-spill')).toHaveText(/Spill to Sump \(1\)/);
  await page.keyboard.press('3');
  await expect(page.getByTestId('data-paste-announce')).toHaveText('Overwrites 1 row of Sump. Passes over hidden rows: Branch B.');
  await page.keyboard.press('Enter');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1], [4.5, 6], [2.2, 3, 9.5]]);
});

test('sorted by length: append is off and says why, other lines need the 3', async ({ page }) => {
  await page.getByTestId('data-grid-header-length').hover();
  await page.getByTestId('data-grid-sort-length').click();
  // 3 (Sump), 4.5 (Branch B), 5 (Sump): the second value leaves Sump, the third comes back.
  await paste(cell(page, sump, 2), '10\n11\n12');
  await expect(page.getByTestId('data-paste-fit')).toHaveText(/Fit Sump \(1\)/);
  await expect(page.getByTestId('data-paste-append')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('2');
  await expect(page.getByTestId('data-notices')).toContainText('Go back to survey order to append shots.');
  await expect(page.getByTestId('data-paste-fit')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('3');
  await expect(page.getByTestId('data-paste-announce')).toHaveText('Overwrites 2 rows: Branch B (1), Sump (1).');
  expect(await lengths(page)).toEqual(BEFORE);
  await page.keyboard.press('Enter');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 9], [11, 6], [12, 10, 9.5]]);
});

test('a bad value blocks only the choices that use it, and can be corrected in place', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n7,9?');
  await expect(page.getByTestId('data-paste-apply')).toHaveText(/Apply/); // the row that fits is fine
  await page.keyboard.press('3');
  await expect(page.locator('.sg-staged-error')).toHaveText('7,9?');
  await expect(detail(page)).toContainText('Enter a valid value.');
  await page.keyboard.press('Enter');
  await expect(editor(page)).toHaveValue('7,9?');
  await editor(page).fill('7.9');
  await page.keyboard.press('Enter');
  await expect(cell(page, branch, 1).locator('ins')).toHaveText('7.9');
  await page.keyboard.press('Enter');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1], [7.9, 6], [5, 3, 9.5]]);
});

test('a paste on another cell replaces the staged one: move up and paste again', async ({ page }) => {
  await paste(cell(page, main, 4), '1.1\n2.2\n3.3');
  await page.keyboard.press('2');
  await expect(bar(page)).toBeVisible();
  await paste(cell(page, main, 3), '1.1\n2.2\n3.3');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 1.1, 2.2, 3.3], [4.5, 6], [5, 3, 9.5]]);
  await expect(bar(page)).toHaveCount(0);
  // Below the new shots too, where the rows shift back as they go.
  await paste(cell(page, main, 5), '1\n2');
  await page.keyboard.press('2');
  await paste(cell(page, branch, 1), '6.1\n6.2');
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 1.1, 2.2, 3.3], [6.1, 6.2], [5, 3, 9.5]]);
});

test('the keys work with the keyboard left on the toolbar, but an open menu keeps its own', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2');
  await page.getByTestId('data-map-toggle').click();
  await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
  await page.keyboard.press('3');
  await expect(page.getByTestId('data-paste-spill')).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('data-columns-button').click();
  await expect(page.getByTestId('data-columns-menu')).toBeVisible();
  await page.keyboard.press('1');
  await expect(page.getByTestId('data-paste-spill')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('data-columns-menu')).toBeHidden();
  await expect(bar(page)).toBeVisible();

  // Typing in the find box is typing.
  await page.getByTestId('data-find-input').fill('');
  await page.getByTestId('data-find-input').press('2');
  await expect(page.getByTestId('data-find-input')).toHaveValue('2');
  await expect(page.getByTestId('data-paste-spill')).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('data-map-toggle').click();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  expect(await lengths(page)).toEqual(BEFORE);
});

test('hidden readings a new shot needs are shown while it is filled in', async ({ page }) => {
  await page.getByTestId('data-columns-button').click();
  await page.getByTestId('data-columns-menu').getByText('Depth out', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('data-grid-header-depth_out')).toHaveCount(0);
  await paste(cell(page, main, 5), '1.1\n2.2');
  await page.keyboard.press('2');
  await expect(page.getByTestId('data-grid-header-depth_out')).toHaveClass(/dw-header-revealed/);
  await expect(draft(page, 1, 'depth_out')).toHaveText('req');
  // Hiding a column the paste writes in would hide what it writes.
  await page.getByTestId('data-columns-button').click();
  await page.getByTestId('data-columns-menu').getByText('Length (m)', { exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('data-grid-header-length')).toHaveClass(/dw-header-revealed/);
  await cell(page, main, 5).click();
  await page.keyboard.press('Escape');
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByTestId('data-grid-header-depth_out')).toHaveCount(0);
  await expect(page.getByTestId('data-grid-header-length')).toHaveCount(0);
});

test('nothing else writes while it is staged; other rows drop it, a look at Survey does not', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2');
  for (const key of ['Delete', 'Control+x', 'Control+d', '7', 'x']) await page.keyboard.press(key);
  await cell(page, main, 1).dblclick();
  await expect(editor(page)).toHaveCount(0);
  await page.getByTestId(`data-kind-sh-${main}-1`).click();
  await cell(page, main, 1).click({ button: 'right' });
  await expect(page.getByTestId('data-grid-context-paste')).toHaveCount(0);
  await page.getByTestId('data-find-input').fill('8.0');
  await page.getByTestId('data-find-options').click();
  await page.getByTestId('data-find-replace-toggle').click();
  await page.getByTestId('data-replace-input').fill('5');
  await page.getByTestId('data-replace-all').click();
  await expect(page.getByTestId('data-notices')).toContainText(/Apply or cancel the staged paste first/);
  expect(await lengths(page)).toEqual(BEFORE);
  expect(await batches(page)).toHaveLength(0);

  await page.getByTestId('mode-survey').click();
  await expect(page.getByTestId('toast-stack')).toContainText(/Nothing is pasted yet/);
  await page.getByTestId('mode-data').click();
  await expect(bar(page)).toBeVisible();

  await page.getByTestId('data-rowtype-shots').click();
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByTestId('data-notices')).toContainText(/The table changed/);
  expect(await lengths(page)).toEqual(BEFORE);
});

test('a read-only table stages nothing, and becoming read-only drops it', async ({ page }) => {
  const setReadOnly = (reason: string | null) =>
    page.evaluate((r) => (window as unknown as Stores).__E2E_TEST__.projectStore.setState({ fileReadOnlyReason: r }), reason);
  await paste(cell(page, main, 5), '1.1\n2.2');
  await expect(bar(page)).toBeVisible();
  await setReadOnly('made with a newer Stalagmight');
  await expect(page.getByTestId('data-readonly-banner')).toBeVisible();
  await expect(bar(page)).toHaveCount(0);
  await expect(page.getByTestId('data-notices')).toContainText(/The table is read-only now/);
  await paste(cell(page, main, 5), '1.1\n2.2');
  await expect(page.getByTestId('data-notices')).toContainText(/newer version of Stalagmight/);
  await expect(bar(page)).toHaveCount(0);
  await setReadOnly(null);
  expect(await lengths(page)).toEqual(BEFORE);
  expect(await batches(page)).toHaveLength(0);
});

test('Apply includes the correction still open in the editor', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2');
  await cell(page, main, 5).dblclick();
  await editor(page).fill('4.4');
  await page.getByTestId('data-paste-apply').click();
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 4.4], [4.5, 6], [5, 3, 9.5]]);
});

test('Cancel discards an open correction without editing the live row', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2');
  await cell(page, main, 5).dblclick();
  await editor(page).fill('4.4');
  await page.getByTestId('data-paste-cancel').click();
  await expect(editor(page)).toHaveCount(0);
  await cell(page, main, 4).click();
  expect(await lengths(page)).toEqual(BEFORE);
  expect(await batches(page)).toEqual([]);
});

test('Apply waits for a valid correction and changing mode keeps it', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2');
  await cell(page, main, 5).dblclick();
  await editor(page).fill('-1');
  await page.getByTestId('data-paste-apply').click();
  await expect(editor(page)).toHaveValue('-1');
  expect(await batches(page)).toEqual([]);
  await editor(page).fill('4.4');
  await page.getByTestId('data-paste-spill').click();
  await expect(editor(page)).toHaveCount(0);
  await page.getByTestId('data-paste-apply').click();
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 4.4], [2.2, 6], [5, 3, 9.5]]);
});

test('a bad block in proposed shots leaves the original stage ready for another paste', async ({ page }) => {
  await paste(cell(page, main, 5), '1.1\n2.2\n3.3');
  await page.getByTestId('data-paste-append').click();
  await paste(draft(page, 1, 'azimuth'), '10\t7\t8\n400\t8\t9');
  await expect(page.getByTestId('data-notices')).toContainText('Nothing pasted');
  await expect(draft(page, 1, 'azimuth')).toHaveText('req');
  await expect(draft(page, 2, 'azimuth')).toHaveText('req');
  await paste(draft(page, 1, 'azimuth'), '10\t7\t8\n20\t8\t9');
  await page.getByTestId('data-paste-apply').click();
  await expect.poll(() => lengths(page)).toEqual([[8, 6.5, 11, 7, 1.1, 2.2, 3.3], [4.5, 6], [5, 3, 9.5]]);
  expect(await batches(page)).toHaveLength(1);
});

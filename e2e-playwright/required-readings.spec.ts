/**
 * E2E: a required reading of a saved shot is never hidden (#918).
 *
 * The bug: edit one shot, press Delete on the next one's length. The cell went
 * blank while the project kept the value (totals still counted it), and Ctrl+Z
 * reverted the FIRST edit and left the second cell blank.
 *
 * Now Delete opens the cell's editor to replace the reading. The blank exists
 * only while the editor is open, it is red with the old value as a hint, and
 * Escape, Enter, an arrow, Ctrl+Z and the toolbar's Undo all resolve it before
 * anything else is undone. A clear of a whole row takes the optional fields in
 * one step and says which readings stay.
 *
 * Every step compares the drawn cell with the stored shot, in the Data
 * workspace and in Survey's docked table, which share the grid.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Locator, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, seedProjectWithLines, waitForMapReady, type LineSeed } from './helpers/app';

const shot = (length: number, extra: Partial<LineSeed['shots'][number]> = {}) => ({
  azimuth_in: 90, azimuth_out: 90, length, depth_in: 1, depth_out: 2, left: 0.5, right: 1, up: 1.5, down: 0.25, ...extra,
});
const LINES: LineSeed[] = [
  { name: 'Main', shots: [shot(8), shot(7.8), shot(7.9, { comment: 'Silty floor', kind: 'Jump' }), shot(10.3)] },
];
/** Shots 2 and 3 of the line: the earlier edit, and the reading Delete is pressed on. */
const EARLIER = 1;
const TARGET = 2;

interface StoredShot {
  length: number;
  azimuth_in: number;
  depth_in: number;
  depth_out: number;
  left: number | null;
  right: number | null;
  up: number | null;
  down: number | null;
  comment: string | null;
  kind: string;
}
type Stores = {
  __MOCK_SET_READ_ONLY_REASON__: (reason: string | null) => void;
  __E2E_TEST__: {
    projectStore: { getState: () => { project: { lines: Array<{ id: number; shots: Array<StoredShot & { id: number }> }> } } };
  };
};

// The store's shots are views over float32 arrays: compare what was typed.
const stored = (page: Page, index: number): Promise<StoredShot> =>
  page.evaluate((i) => {
    const s = (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project.lines[0]!.shots[i]!;
    const { length, azimuth_in, depth_in, depth_out, left, right, up, down, kind } = s;
    const num = (v: number) => Number(v.toFixed(4));
    const opt = (v: number | null | undefined) => (v == null ? null : num(v));
    return {
      length: num(length), azimuth_in, depth_in, depth_out,
      left: opt(left), right: opt(right), up: opt(up), down: opt(down), comment: s.comment || null, kind,
    };
  }, index);
const lengths = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as Stores).__E2E_TEST__.projectStore.getState().project.lines[0]!.shots.map((s) => Number(s.length.toFixed(4))),
  );

const keptToast = (page: Page) => page.locator('[data-toast-key="cells-kept"]');

interface Table {
  /** The grid cell of a shot (by its index in the line). */
  cell: (index: number, key: string) => Locator;
  gutter: (index: number) => Locator;
  editor: Locator;
  note: Locator;
  clearEntry: Locator;
}

async function openTable(page: Page, where: 'Data' | 'Survey', { readOnly = false } = {}): Promise<Table> {
  await page.addInitScript(() => {
    (window as unknown as Record<string, unknown>).__E2E_MOCK_UNDO_EDITS__ = true;
  });
  await setupMockedPage(page);
  if (readOnly) {
    await page.evaluate(() =>
      (window as unknown as Stores).__MOCK_SET_READ_ONLY_REASON__('made with a newer Stalagmight; it requires zz-future'),
    );
  }
  await createProject(page, 'Synthetic required readings');
  await seedProjectWithLines(page, LINES);
  await waitForMapReady(page);
  const prefix = where === 'Data' ? 'data-grid' : 'grid';
  let row = (index: number) => index;
  if (where === 'Data') {
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    row = (index) => 2 * index + 2; // header, station, shot, station, shot, ...
  } else {
    await page.keyboard.press('Control+3');
    await expect(page.getByTestId('grid-row-4')).toHaveClass(/sg-row-draft/);
  }
  return {
    cell: (index, key) => page.getByTestId(`${prefix}-cell-${row(index)}-${key}`),
    gutter: (index) => page.getByTestId(`${prefix}-gutter-${row(index)}`),
    editor: page.getByTestId(`${prefix}-cell-editor`),
    note: page.getByTestId(`${prefix}-cell-editor-note`),
    clearEntry: page.getByTestId(`${prefix}-context-clear`),
  };
}

/** The unrelated earlier edit of the bug report: 7.8 -> 8.4. */
async function earlierEdit(page: Page, table: Table): Promise<void> {
  await table.cell(EARLIER, 'length').click();
  await page.keyboard.type('8.4');
  await page.keyboard.press('Enter');
  await expect(table.cell(EARLIER, 'length')).toHaveText('8.4');
  await expect.poll(() => lengths(page)).toEqual([8, 8.4, 7.9, 10.3]);
}

async function deleteLength(page: Page, table: Table, key = 'Delete'): Promise<void> {
  await table.cell(TARGET, 'length').click();
  await page.keyboard.press(key);
  await expect(table.editor).toBeFocused();
  await expect(table.editor).toHaveValue('');
}

for (const where of ['Data', 'Survey'] as const) {
  test.describe(`Required readings in ${where}`, () => {
    test('Delete opens a red editor with the reading as a hint; Ctrl+Z resolves it before the earlier edit', async ({ page }) => {
      const table = await openTable(page, where);
      await earlierEdit(page, table);
      await deleteLength(page, table);

      await expect(table.editor).toHaveAttribute('placeholder', '7.9');
      await expect(table.note).toHaveText('Length is required. Type a new value, or Enter / Esc keeps 7.9 m.');
      const red = await table.editor.evaluate((el) => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--cc-error)';
        el.parentElement!.append(probe);
        const error = getComputedStyle(probe).color;
        probe.remove();
        return { border: getComputedStyle(el).borderTopColor, error };
      });
      expect(red.border).toBe(red.error);

      await page.keyboard.press('Control+z');
      await expect(table.editor).toHaveCount(0);
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      await expect(table.cell(EARLIER, 'length')).toHaveText('8.4');
      expect(await lengths(page)).toEqual([8, 8.4, 7.9, 10.3]);

      // Now nothing is open, so Undo means the earlier edit; redo brings it back.
      await page.keyboard.press('Control+z');
      await expect(table.cell(EARLIER, 'length')).toHaveText('7.8');
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);
      await page.keyboard.press('Control+y');
      await expect(table.cell(EARLIER, 'length')).toHaveText('8.4');
      expect(await lengths(page)).toEqual([8, 8.4, 7.9, 10.3]);
    });

    test('Undo cancels a replacement even when there is no previous edit', async ({ page }) => {
      const table = await openTable(page, where);
      const undo = page.getByTestId('toolbar-undo-button');
      await expect(undo).toBeDisabled();
      await deleteLength(page, table);
      await page.keyboard.type('7.4');
      await undo.click();
      await expect(table.editor).toHaveCount(0);
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      await expect(undo).toBeDisabled();
      expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);
    });

    test("the toolbar's Undo closes an open or refused editor first", async ({ page }) => {
      const table = await openTable(page, where);
      await earlierEdit(page, table);
      const undo = page.getByTestId('toolbar-undo-button');

      for (const draft of ['', '0', '7.4']) {
        await deleteLength(page, table, 'Backspace');
        if (draft) await page.keyboard.type(draft);
        if (draft === '0') {
          await page.keyboard.press('Enter');
          await expect(table.editor).toHaveClass(/sg-editor-issue/);
          await expect(table.note).toHaveText('Length must be greater than 0. Esc keeps 7.9 m. For a tie, type 0.001.');
        }
        await undo.click();
        await expect(table.editor).toHaveCount(0);
        await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
        await expect(table.cell(EARLIER, 'length')).toHaveText('8.4');
        expect(await lengths(page)).toEqual([8, 8.4, 7.9, 10.3]);
      }

      await undo.click();
      await expect(table.cell(EARLIER, 'length')).toHaveText('7.8');
      expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);
    });

    test('Escape, Enter, an arrow and a click elsewhere keep the reading; a typed value replaces it in one step', async ({ page }) => {
      const table = await openTable(page, where);
      for (const key of ['Escape', 'Enter', 'ArrowRight']) {
        await deleteLength(page, table);
        await page.keyboard.press(key);
        await expect(table.editor).toHaveCount(0);
        await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      }
      await expect(table.cell(TARGET, where === 'Data' ? 'azimuth' : '_azimuth_avg')).toHaveAttribute('data-active-cell', 'true');
      await deleteLength(page, table);
      await table.cell(0, 'comment').click();
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);

      await deleteLength(page, table);
      await page.keyboard.type('7.4');
      await expect(table.editor).not.toHaveClass(/sg-editor-issue/);
      await expect(table.note).toHaveText('was 7.9 m · Enter replaces it · Esc keeps 7.9 m');
      await page.keyboard.press('Enter');
      await expect(table.cell(TARGET, 'length')).toHaveText('7.4');
      await expect.poll(() => lengths(page)).toEqual([8, 7.8, 7.4, 10.3]);
      await page.keyboard.press('Control+z');
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);
    });

    test('Clear row takes the optional fields in one step, keeps the readings and the shot kind, and undoes whole', async ({ page }) => {
      const table = await openTable(page, where);
      await earlierEdit(page, table);
      const before = await stored(page, TARGET);
      expect(before).toMatchObject({ length: 7.9, left: 0.5, comment: 'Silty floor', kind: 'Jump' });
      const cleared = { ...before, left: null, right: null, up: null, down: null, comment: null };

      await table.gutter(TARGET).click({ button: 'right' });
      await expect(table.clearEntry).toContainText('Clear L, R, U, D, Comment');
      await expect(table.clearEntry).toContainText('Keeps Length, Azimuth, Depth in, Depth out, J/R');
      await table.clearEntry.click();

      const drawn = async (values: StoredShot) => {
        await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
        await expect(table.cell(TARGET, 'left')).toHaveText(values.left === null ? '' : '0.5');
        await expect(table.cell(TARGET, 'comment')).toHaveText(values.comment ?? '');
        await expect(table.cell(TARGET, 'kind')).toHaveText('J');
        await expect.poll(() => stored(page, TARGET)).toEqual(values);
        await expect(table.cell(EARLIER, 'length')).toHaveText('8.4');
      };
      await drawn(cleared);
      await expect(keptToast(page)).toContainText(
        'Cleared 5 cells. Kept required Length, Azimuth, Depth in, Depth out.',
      );
      await page.keyboard.press('Control+z');
      await drawn(before);
      await page.keyboard.press('Control+y');
      await drawn(cleared);
    });

    test('cutting or dragging a reading copies it: the source is not blanked', async ({ page, context }) => {
      await context.grantPermissions(['clipboard-read', 'clipboard-write']);
      const table = await openTable(page, where);
      await table.cell(TARGET, 'length').click();
      await page.keyboard.press('Control+x');
      await table.cell(0, 'length').click();
      await page.keyboard.press('Control+v');
      await expect(table.cell(0, 'length')).toHaveText('7.9');
      await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
      await expect(keptToast(page)).toContainText('Copied, not moved: required Length.');
      expect(await lengths(page)).toEqual([7.9, 7.8, 7.9, 10.3]);

      // The same by the selection's edge: shot 4's length dropped on shot 3's.
      await table.cell(3, 'length').click();
      const from = (await table.cell(3, 'length').boundingBox())!;
      const to = (await table.cell(TARGET, 'length').boundingBox())!;
      await page.mouse.move(from.x + from.width / 2, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + 8, { steps: 6 });
      await page.mouse.up();
      await expect(table.cell(TARGET, 'length')).toHaveText('10.3');
      await expect(table.cell(3, 'length')).toHaveText('10.3');
      expect(await lengths(page)).toEqual([7.9, 7.8, 10.3, 10.3]);
    });
  });
}

test('totals, a mode change and coming back show the same reading throughout', async ({ page }) => {
  const table = await openTable(page, 'Data');
  const total = page.locator('[data-testid^="data-line-header-"]').first();
  await expect(total).toContainText('34.0 m');
  await earlierEdit(page, table);
  await expect(total).toContainText('34.6 m');
  await deleteLength(page, table);
  await expect(total).toContainText('34.6 m');

  // Leaving with the editor open and empty: no blank is left to come back to.
  await page.getByTestId('mode-plan').click();
  await expect(page.getByTestId('data-workspace')).toHaveCount(0);
  await page.getByTestId('mode-data').click();
  await expect(table.editor).toHaveCount(0);
  await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
  await expect(total).toContainText('34.6 m');
  expect(await lengths(page)).toEqual([8, 8.4, 7.9, 10.3]);
});

test('the note stays inside the visible table, beside the cell it is about', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 640 });
  const table = await openTable(page, 'Data');
  await page.getByTestId('data-map-toggle').click();
  await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
  for (const [index, key] of [[0, 'length'], [3, 'depth_out']] as const) {
    await table.cell(index, 'length').scrollIntoViewIfNeeded();
    await table.cell(index, 'length').click();
    if (key !== 'length') for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Delete');
    const note = (await table.note.boundingBox())!;
    const editor = (await table.editor.boundingBox())!;
    const grid = (await page.getByTestId('data-workspace').getByRole('grid').boundingBox())!;
    expect(note.x).toBeGreaterThanOrEqual(grid.x);
    expect(note.x + note.width).toBeLessThanOrEqual(grid.x + grid.width);
    expect(note.y + note.height).toBeLessThanOrEqual(grid.y + grid.height);
    expect(note.y >= editor.y + editor.height || note.y + note.height <= editor.y).toBe(true); // never over the editor
    await page.keyboard.press('Escape');
  }
});

test('a read-only project opens no editor, clears nothing and says why', async ({ page }) => {
  const table = await openTable(page, 'Data', { readOnly: true });
  await table.cell(TARGET, 'length').click();
  await page.keyboard.press('Delete');
  await expect(table.editor).toHaveCount(0);
  await expect(table.cell(TARGET, 'length')).toHaveText('7.9');
  await expect(page.locator('[data-toast-key="edit-disabled"]')).toContainText('it is open read-only');
  await table.gutter(TARGET).click({ button: 'right' });
  await expect(table.clearEntry).toBeDisabled();
  await expect(keptToast(page)).toHaveCount(0);
  expect(await lengths(page)).toEqual([8, 7.8, 7.9, 10.3]);
});

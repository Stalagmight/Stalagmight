import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForNoDialogs,
  type LineSeed,
} from './helpers/app';
import { expectSpoken, prosePillKinds } from './helpers/proseText';

/**
 * Deleting a run of shots: the Delete Shots dialog. In the middle of a line it
 * draws both results and asks which; at an end of the line there is only one.
 * Opened from the store here, so the shots are exact; the tables' own ways in
 * are covered by data-workspace.spec.ts.
 */

const lineSeeds: LineSeed[] = [
  {
    name: 'Main Line',
    direction: 'in',
    shots: [
      { azimuth_in: 45, azimuth_out: 45, length: 10, depth_in: 0, depth_out: -2 },
      { azimuth_in: 90, azimuth_out: 90, length: 12, depth_in: -2, depth_out: -4 },
      { azimuth_in: 135, azimuth_out: 135, length: 8, depth_in: -4, depth_out: -6 },
      { azimuth_in: 180, azimuth_out: 180, length: 15, depth_in: -6, depth_out: -8 },
      { azimuth_in: 90, azimuth_out: 90, length: 5, depth_in: -8, depth_out: -8 },
    ],
  },
];

/** Open the dialog on shots `first..=last` (0-based) of the line. */
async function openRange(page: Page, first: number, last: number): Promise<{ lineId: number; shotIds: number[] }> {
  const line = await page.evaluate(
    ([a, b]) => {
      const e2e = (window as any).__E2E_TEST__;
      const l = e2e.projectStore.getState().project.lines[0];
      e2e.uiStore.getState().openDialog('bulk-delete', { lineId: l.id, startShotId: l.shots[a!].id, endShotId: l.shots[b!].id });
      return { lineId: l.id as number, shotIds: l.shots.map((s: { id: number }) => s.id) as number[] };
    },
    [first, last],
  );
  await expect(page.getByTestId('delete-shots-dialog')).toBeVisible({ timeout: 5000 });
  await expect(page.getByTestId('delete-shots-loading')).toHaveCount(0);
  return line;
}

/** Record the arguments of every call of `command` from now on. */
async function record(page: Page, command: string): Promise<() => Promise<Array<Record<string, unknown>>>> {
  await page.evaluate((cmd) => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
    w.__RECORDED__ = [];
    w.__TAURI_INTERNALS__.invoke = (name: string, args?: Record<string, unknown>) => {
      if (name === cmd) w.__RECORDED__.push(args);
      return invoke(name, args);
    };
  }, command);
  return () => page.evaluate(() => (window as any).__RECORDED__);
}

test.describe('Delete Shots dialog', () => {
  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Bulk Delete Test');
    await seedProjectWithLines(page, lineSeeds);
    await waitForMapReady(page);
    await waitForNoDialogs(page);
  });

  test('a run in the middle of the line shows both results, with nothing picked', async ({ page }) => {
    await openRange(page, 1, 2);
    const lead = page.getByTestId('delete-shots-lead');
    // The stations and the line are prose pills; the sentence reads as plain text wrote it.
    await expectSpoken(
      lead,
      '2 shots, stations 1 to 3 of Main Line (20.0 m), are in the middle of the line. Choose what happens to the stations after them.',
      { exact: true },
    );
    expect(await prosePillKinds(lead)).toEqual(['station', 'station', 'line']);
    await expect(page.getByTestId('delete-shots-drawing-split')).toBeVisible();
    await expect(page.getByTestId('delete-shots-drawing-shift')).toBeVisible();
    await expect(page.getByTestId('delete-shots-rows-split')).toContainText('Main Line A (10.0 m), Main Line B (20.0 m), without station 2');
    await expect(page.getByTestId('delete-shots-rows-shift')).toContainText('Move 20.0 m west');
    await expect(page.getByTestId('delete-shots-choice-split')).not.toBeChecked();
    await expect(page.getByTestId('delete-shots-choice-shift')).not.toBeChecked();
    await expect(page.getByTestId('delete-shots-confirm')).toBeDisabled();
    await expect(page.getByTestId('delete-shots-cancel')).toBeFocused();
  });

  test('S, a new name and Enter split around the run', async ({ page }) => {
    const calls = await record(page, 'delete_shot_range_split');
    const { lineId, shotIds } = await openRange(page, 1, 2);
    await page.keyboard.press('s');
    await page.getByTestId('split-name-b').fill('Deep end');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('delete-shots-dialog')).toBeHidden({ timeout: 5000 });
    expect(await calls()).toEqual([
      expect.objectContaining({ lineId, startShotId: shotIds[1], endShotId: shotIds[2], nameA: 'Main Line A', nameB: 'Deep end' }),
    ]);
  });

  test('G and Enter close the gap', async ({ page }) => {
    const calls = await record(page, 'delete_shot_range_shift');
    const { lineId, shotIds } = await openRange(page, 1, 2);
    await page.keyboard.press('g');
    await expect(page.getByTestId('delete-shots-confirm')).toHaveText('Delete and Close Gap');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('delete-shots-dialog')).toBeHidden({ timeout: 5000 });
    expect(await calls()).toEqual([{ lineId, startShotId: shotIds[1], endShotId: shotIds[2] }]);
  });

  test('shows an error when the delete IPC fails', async ({ page }) => {
    await page.evaluate(() => {
      const overrides = (window as any).__MOCK_IPC_OVERRIDES__ ?? {};
      overrides.delete_shot_range_shift = { __throw: 'Not allowed for this range.' };
      (window as any).__MOCK_IPC_OVERRIDES__ = overrides;
    });
    await openRange(page, 1, 2);
    await page.getByTestId('delete-shots-card-shift').click();
    await page.getByTestId('delete-shots-confirm').click();
    await expect(page.getByTestId('delete-shots-error')).toContainText('Not allowed for this range');
    await expect(page.getByTestId('delete-shots-dialog')).toBeVisible();
  });

  test('says which loop closures closing the gap would remove, before confirming', async ({ page }) => {
    await page.evaluate(() => {
      const lineId = (window as any).__E2E_TEST__.projectStore.getState().project.lines[0].id;
      const none = {
        moves: [], depth_changes: [], removed_merges: [], removed_closures: [], closures_across_one_shot: [],
        closure_to_merge: [], removed_datums: [], removed_comments: [],
      };
      const slot = (station_index: number) => ({ line_id: lineId, station_index });
      const overrides = (window as any).__MOCK_IPC_OVERRIDES__ ?? {};
      overrides.preview_delete_shot_range = {
        line_id: lineId, start_pos: 1, end_pos: 2, kind: 'interior',
        shift: {
          ...none,
          removed_stations: [slot(2), slot(3)],
          closures_across_one_shot: [{ closure_id: 7, station_a: slot(1), station_b: slot(4) }],
        },
        split: { ...none, removed_stations: [slot(2)] },
        shift_blocked: false, shift_blocked_reasons: [], blocking_datums: [],
      };
      (window as any).__MOCK_IPC_OVERRIDES__ = overrides;
    });
    await openRange(page, 1, 2);
    // Named by the stations it was created with, not the renumbered ones; only
    // closing the gap removes it.
    const row = (way: string) => page.getByTestId(`delete-shots-rows-${way}`);
    await expect(row('shift')).toContainText('Loop closure Main Line / 1 to Main Line / 4Removed: it would span a single shot');
    await expect(row('split')).toContainText('Loop closure Main Line / 1 to Main Line / 4Stays');
  });

  test('a run at the start of the line has one way out, and no names to give', async ({ page }) => {
    await openRange(page, 0, 1);
    await expectSpoken(page.getByTestId('delete-shots-lead'), 'are at the start of the line.');
    await expect(page.getByTestId('delete-shots-dialog').getByRole('radio')).toHaveCount(0);
    await expect(page.getByTestId('split-name-a')).toHaveCount(0);
    await expect(page.getByTestId('delete-shots-confirm')).toHaveText('Delete Shots');
    await expect(page.getByTestId('delete-shots-confirm')).toBeEnabled();
  });
});

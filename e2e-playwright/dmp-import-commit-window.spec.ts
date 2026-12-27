import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  createLineViaStore,
  openDmpSelectionDialog,
  proceedToDmpSectionConfig,
} from './helpers/app';

/**
 * The DMP wizard's suggestion screen around the import that ends it, with real
 * mouse and keyboard: `inert`, focus and hit testing do not exist in jsdom. The
 * payloads themselves are covered by DmpNewImportDialog.commitWindow.test.tsx.
 */

type GateWindow = {
  __GATES__: Record<string, { calls: number; release: () => void } | undefined>;
  __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> };
};

/** Hold every reply to `cmd` until `release`. With `refuseFirst`, the first one is a refusal. */
async function gate(page: Page, cmd: string, refuseFirst?: string): Promise<void> {
  await page.evaluate(([command, refusal]) => {
    const w = window as unknown as GateWindow;
    w.__GATES__ ??= {};
    let open!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    const state = { calls: 0, release: open };
    w.__GATES__[command!] = state;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (called, args) => {
      if (called !== command) return invoke(called, args);
      state.calls += 1;
      const nth = state.calls;
      await opened;
      if (refusal && nth === 1) return { success: false, error: refusal, warnings: [], line_ids: [] };
      return invoke(called, args);
    };
  }, [cmd, refuseFirst] as const);
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as unknown as GateWindow).__GATES__[c]?.calls ?? 0, cmd);
const release = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as unknown as GateWindow).__GATES__[c]?.release(), cmd);

const suggestion = (importLineIndex: number, existingStationIndex: number, overrides = {}) => ({
  existingStationIndex,
  importStationIndex: 0,
  score: 0.95 - importLineIndex / 10,
  matchedShots: 0,
  existingMatchedShots: 0,
  preferredMergeOffset: 0,
  direction: 'forward',
  isPartial: false,
  confidence: 'high',
  existingLineName: 'Anchor Line',
  importLineIndex,
  importLineName: importLineIndex === 0 ? 'Main Passage' : 'Side Tunnel',
  targetType: 'existing',
  existingLineId: 1,
  targetImportIndex: null,
  ...overrides,
});

async function openWizard(page: Page, suggestions: unknown[], lines: number[]): Promise<void> {
  await setupMockedPage(page);
  await createProject(page, 'Commit Window');
  await createLineViaStore(page, {
    name: 'Anchor Line',
    shots: [
      { azimuth_in: 45, azimuth_out: 45, length: 10, depth_in: -1, depth_out: -2 },
      { azimuth_in: 50, azimuth_out: 50, length: 10, depth_in: -2, depth_out: -3 },
    ],
  });
  await page.evaluate((list) => {
    (window as unknown as { __MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__: (s: unknown[]) => void })
      .__MOCK_SET_IMPORT_PLACEMENT_SUGGESTIONS__(list);
  }, suggestions);
  await openDmpSelectionDialog(page);
  const dialog = page.getByTestId('dmp-selection-dialog');
  await expect(dialog.getByTestId('line-row-0')).toBeVisible();
  await dialog.getByTestId('select-none-button').click();
  for (const line of lines) await page.getByTestId(`line-checkbox-${line}`).click();
  await proceedToDmpSectionConfig(page);
  await expect(page.getByTestId('wizard-suggestion')).toBeVisible();
}

test.describe('DMP wizard: the import that ends the suggestions', () => {
  test('leaves nothing to type into until the dialog closes, and imports once', async ({ page }) => {
    await openWizard(page, [suggestion(0, 0)], [0]);
    await gate(page, 'import_lines');
    await gate(page, 'suggest_orphan_placements');
    await page.getByTestId('wizard-suggestion-section-settings-header').click();
    await page.getByTestId('line-name-input').fill('Kept name');

    const confirm = page.getByTestId('confirm-button');
    await confirm.click();
    await expect.poll(() => calls(page, 'import_lines')).toBe(1);

    const wizard = page.getByTestId('dmp-new-import-dialog');
    const nothingToEdit = async () => {
      await expect(page.getByTestId('wizard-early-importing')).toBeVisible();
      await expect(wizard.locator('input, textarea, [role="combobox"], [role="grid"]')).toHaveCount(0);
      await expect(confirm).toBeDisabled();
      await expect(page.getByTestId('skip-button')).toBeDisabled();
    };
    await nothingToEdit();

    // The import has landed; the host is still looking for lines to connect.
    await release(page, 'import_lines');
    await expect.poll(() => calls(page, 'suggest_orphan_placements')).toBe(1);
    await nothingToEdit();
    await confirm.click({ force: true });
    await page.keyboard.press('Enter');

    await release(page, 'suggest_orphan_placements');
    await expect(wizard).toBeHidden();
    expect(await calls(page, 'import_lines')).toBe(1);
    const names = await page.evaluate(() =>
      (window as unknown as {
        __E2E_TEST__: { projectStore: { getState: () => { project: { lines: Array<{ name: string }> } } } };
      }).__E2E_TEST__.projectStore.getState().project.lines.map((line) => line.name));
    expect(names).toEqual(['Anchor Line', 'Kept name']);
  });

  test('comes back with the reason in view and the edits in place when refused', async ({ page }) => {
    await openWizard(page, [suggestion(0, 0)], [0]);
    await gate(page, 'import_lines', 'A shot is too long');
    await page.getByTestId('wizard-suggestion-section-settings-header').click();
    await page.getByTestId('line-name-input').fill('First try');
    // Down at the shot table, where a mistyped shot is made: the reason sits
    // above it, and a screen that came back scrolled down would hide it.
    await page.getByTestId('wizard-shot-table-section').scrollIntoViewIfNeeded();
    await page.getByTestId('confirm-button').click();
    await expect(page.getByTestId('wizard-early-importing')).toBeVisible();
    await release(page, 'import_lines');

    await expect(page.getByTestId('wizard-error')).toHaveText('A shot is too long');
    await expect(page.getByTestId('wizard-error')).toBeInViewport();
    await expect(page.getByTestId('wizard-progress')).toContainText('0 of 1');
    await page.getByTestId('wizard-suggestion-section-settings-header').click();
    await expect(page.getByTestId('line-name-input')).toHaveValue('First try');
    await page.getByTestId('confirm-button').click();
    await expect(page.getByTestId('dmp-new-import-dialog')).toBeHidden();
    expect(await calls(page, 'import_lines')).toBe(2);
  });

  test('takes no click or key on an answered suggestion while the next is picked', async ({ page }) => {
    // Station 0 is nobody's suggested join, so merging there needs new distances.
    await openWizard(page, [
      suggestion(0, 0, { matchedShots: 1, existingMatchedShots: 1, preferredMergeOffset: 1 }),
      suggestion(0, 2, { score: 0.5, confidence: 'low' }),
      suggestion(1, 2),
    ], [0, 1]);
    await page.getByTestId('merge-station-select').click();
    await page.getByTestId('merge-station-select-option-0').click();
    const joinedTo = page.getByTestId('wizard-connection-to');
    const answered = await joinedTo.innerText();
    await gate(page, 'get_station_distances_from');
    await page.getByTestId('confirm-button').click();
    await expect.poll(() => calls(page, 'get_station_distances_from')).toBeGreaterThan(0);

    await expect(joinedTo).toBeVisible();
    await page.getByTestId('alternative-0').click({ force: true });
    expect(await joinedTo.innerText()).toBe(answered);
    await page.getByTestId('merge-station-select').focus();
    await page.keyboard.press('ArrowDown');
    await expect(page.getByTestId('merge-station-select-listbox')).toHaveCount(0);

    await release(page, 'get_station_distances_from');
    await expect(page.getByTestId('wizard-connection-from')).toContainText('Side Tunnel');
    await expect(page.getByTestId('wizard-body-scroll')).not.toHaveAttribute('inert');
  });
});

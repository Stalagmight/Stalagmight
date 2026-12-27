import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage } from './helpers/app';

/**
 * #840 S9: whichever editing action hears that the write lock is gone raises the
 * same prompt. The backend says it once (`EDIT_REVERIFY_DIVERGED`) and refuses
 * every later edit as plain read-only, so a surface that takes the prompt's place
 * loses it for good. Synthetic projects, mocked IPC.
 */

const PATH = '/projects/synthetic-lost-lock.stalx';
const REFUSAL = {
  success: false,
  error: 'EDIT_REVERIFY_DIVERGED: the SpeleoDB write lock is no longer held - reconcile before editing.',
  warnings: [],
  line_ids: [],
};

/** An edit session on a remote project; every edit in `lost` hears of the loss. */
async function editRemote(page: Page, lost: string[]): Promise<void> {
  await setupMockedPage(page);
  await page.evaluate(async ({ path, lost, refusal }) => {
    const w = window as unknown as {
      __MOCK_SET_PROJECT_IS_REMOTE__: (remote: boolean) => void;
      __MOCK_IPC_OVERRIDES__: Record<string, unknown>;
      __E2E_TEST__: {
        speleoStore: { getState: () => { refreshSession: () => Promise<unknown> } };
        projectStore: { getState: () => { loadProject: (path: string) => Promise<unknown> } };
      };
    };
    w.__MOCK_SET_PROJECT_IS_REMOTE__(true);
    let editing = true;
    const overrides: Record<string, unknown> = {
      speleodb_session: { logged_in: true, user_email: 'me@example.com', endpoint: 'https://example.com' },
      speleodb_get_revisions: [],
      speleodb_project_access_at: { release_context: { project_id: 'remote', endpoint: 'https://example.com' } },
    };
    Object.defineProperty(overrides, 'speleodb_start_editing', { get: () => {
      editing = true;
      return { kind: 'editing' };
    } });
    for (const command of lost) {
      Object.defineProperty(overrides, command, { get: () => {
        editing = false;
        return refusal;
      } });
    }
    Object.defineProperty(overrides, 'speleodb_link_status', { get: () => ({
      is_remote: true, edit_enabled: editing,
      permission: 'READ_AND_WRITE', lock_holder: editing ? 'me@example.com' : 'other@example.com',
      has_unpushed_edits: true, unwound: false, remote_state: 'up_to_date',
      access_denied: false, server_error: null, exclude_geojson: false, undo_mode: 'full',
      project_id: 'remote',
    }) });
    w.__MOCK_IPC_OVERRIDES__ = overrides;
    await w.__E2E_TEST__.speleoStore.getState().refreshSession();
    await w.__E2E_TEST__.projectStore.getState().loadProject(path);
  }, { path: PATH, lost, refusal: REFUSAL });
}

/** Call a project store action, as the control that owns it does. */
async function act(page: Page, action: string, args: unknown[]): Promise<void> {
  await page.evaluate(async ({ action, args }) => {
    const w = window as unknown as {
      __E2E_TEST__: { projectStore: { getState: () => Record<string, (...a: unknown[]) => Promise<unknown>> } };
    };
    await w.__E2E_TEST__.projectStore.getState()[action]!(...args);
  }, { action, args });
}

const activeDialog = (page: Page) => page.evaluate(() => (window as unknown as {
  __E2E_TEST__: { uiStore: { getState: () => { activeDialog: string | null } } };
}).__E2E_TEST__.uiStore.getState().activeDialog);

for (const [command, action, args] of [
  ['undo', 'undo', []],
  ['redo', 'redo', []],
  ['set_project_name_for_path', 'setProjectNameForPath', [PATH, 'New name']],
  ['import_lines', 'importLines', [[], null, null, 'Auto']],
] as const) {
  test(`${command} that finds the write lock gone opens the prompt`, async ({ page }) => {
    await editRemote(page, [command]);
    await act(page, action, [...args]);
    await expect(page.getByTestId('speleodb-divergence-dialog')).toBeVisible();
    await expect(page.getByTestId('speleodb-divergence-description')).toContainText('your last change was not made');
    await expect(page.getByText('EDIT_REVERIFY_DIVERGED')).toHaveCount(0);
  });
}

/** Open the New Line form with a typed line, and place it on the map. */
async function placeTypedLine(page: Page): Promise<void> {
  await page.evaluate(() => {
    const ui = (window as unknown as {
      __E2E_TEST__: { uiStore: { getState: () => { openDialog: (d: string, data?: unknown) => void } } };
    }).__E2E_TEST__.uiStore.getState();
    ui.openDialog('import', {
      savedFormState: {
        name: 'Typed passage', people: { surveyors: [], explorers: [] }, date: '', color: '#ff8800', nextKey: 2,
        drafts: [{ key: 1, anchor: 'end', data: { length: 12, azimuth_in: 90, azimuth_out: 90, depth_in: 5, depth_out: 6 } }],
        start: { kind: 'map' },
      },
    });
  });
  await page.getByTestId('import-line-create').click();
  await page.evaluate(() => {
    const ui = (window as unknown as {
      __E2E_TEST__: { uiStore: { getState: () => { placementMode: { onComplete: (r: unknown) => void } | null } } };
    }).__E2E_TEST__.uiStore.getState();
    ui.placementMode!.onComplete({ position: { x: 0, y: 0, z: 0 }, snappedToStation: null });
  });
}

test('a typed line survives the prompt, and is there to create after resuming', async ({ page }) => {
  await editRemote(page, ['create_line']);
  await placeTypedLine(page);
  await expect(page.getByTestId('speleodb-divergence-dialog')).toBeVisible();

  await page.getByTestId('speleodb-divergence-keep-local').click();
  await expect(page.getByTestId('import-line-create')).toBeEnabled();
  await expect(page.locator('input[value="Typed passage"]')).toBeVisible();
  expect(await activeDialog(page)).toBe('import');
});

test('a typed line survives cancelling the prompt, saying why it was not created', async ({ page }) => {
  await editRemote(page, ['create_line']);
  await placeTypedLine(page);
  await page.getByTestId('speleodb-divergence-cancel').click();
  await expect(page.locator('input[value="Typed passage"]')).toBeVisible();
  await expect(page.getByTestId('import-line-create')).toBeDisabled();
  await expect(page.getByTestId('import-line-blocker')).toContainText('no longer yours on SpeleoDB');
});

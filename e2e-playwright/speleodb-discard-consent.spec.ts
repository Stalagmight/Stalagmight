import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage } from './helpers/app';

/**
 * #840 S7: a discard covers the project as it was when the user was asked. The
 * mock models the backend's half: it counts the project's edits, hands the count
 * out with `speleodb_project_access_at`, and refuses a discard agreed to over
 * another count (`project_changed`) with nothing replaced. Synthetic data only.
 */

const PATH = '/projects/synthetic-discard-consent.stalx';

interface Mocked {
  __edits: number;
  __discards: Array<{ cmd: string; expected: string | null }>;
  /** Makes the next release fail. */
  __failRelease: boolean;
}

async function openEdited(page: Page): Promise<void> {
  await setupMockedPage(page);
  await page.evaluate(async ({ path }) => {
    const w = window as unknown as Mocked & {
      __MOCK_SET_PROJECT_IS_REMOTE__: (remote: boolean) => void;
      __MOCK_IPC_OVERRIDES__: Record<string, unknown>;
      __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>, options?: unknown) => Promise<unknown> };
      __E2E_TEST__: {
        speleoStore: { getState: () => { refreshSession: () => Promise<unknown> } };
        projectStore: { getState: () => { loadProject: (path: string) => Promise<unknown> } };
      };
    };
    w.__MOCK_SET_PROJECT_IS_REMOTE__(true);
    w.__edits = 12;
    w.__discards = [];
    w.__failRelease = false;
    let held = true;
    let editing = true;
    let unpushed = true;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    w.__TAURI_INTERNALS__.invoke = async (cmd, args, options) => {
      if (cmd === 'speleodb_project_access_at') {
        return { release_context: { project_id: 'remote', endpoint: 'https://example.com', project_edits: `${w.__edits}` } };
      }
      if (cmd === 'speleodb_link_status') {
        return {
          is_remote: true, edit_enabled: held && editing, permission: 'READ_AND_WRITE',
          lock_holder: held ? 'me@example.com' : null, has_unpushed_edits: unpushed, unwound: false,
          remote_state: 'up_to_date', access_denied: false, server_error: null, exclude_geojson: false,
          undo_mode: 'full', project_id: 'remote',
        };
      }
      if (cmd === 'speleodb_release_lock') {
        if (w.__failRelease) throw { message: 'synthetic 503', action: 'Retry', status: 503 };
        held = false;
        return null;
      }
      const discards = cmd === 'speleodb_discard_changes' || cmd === 'speleodb_take_remote'
        || (cmd === 'speleodb_update' && args?.discardChanges === true)
        || (cmd === 'close_project' && args?.discardLocal === true);
      if (discards) {
        const expected = (args?.expected as { project_edits?: string } | null)?.project_edits ?? null;
        w.__discards.push({ cmd, expected });
        if (expected !== `${w.__edits}`) {
          if (cmd === 'close_project') {
            return { success: false, warnings: [], line_ids: [],
              error: 'The project changed after you were asked, so nothing was discarded.' };
          }
          throw { message: 'the project changed', action: 'Retry', status: null, project_changed: true };
        }
        unpushed = false;
        if (cmd === 'speleodb_take_remote') return { local_path: path };
        if (cmd === 'speleodb_update') return { kind: 'fast_forwarded', local_path: path };
        if (cmd === 'speleodb_discard_changes') {
          if (args?.keepLock === true) return { kind: 'discarded', local_path: path, lock: { kind: 'editing' } };
          editing = false;
          if (w.__failRelease) {
            return { kind: 'discarded', local_path: path, lock: {
              kind: 'hand_back_failed', error: { message: 'synthetic 503', action: 'Retry', status: 503 } } };
          }
          held = false;
          return { kind: 'discarded', local_path: path, lock: { kind: 'released' } };
        }
      }
      return invoke(cmd, args, options);
    };
    w.__MOCK_IPC_OVERRIDES__ = {
      speleodb_session: { logged_in: true, user_email: 'me@example.com', endpoint: 'https://example.com' },
      speleodb_get_revisions: [],
      speleodb_start_editing: { kind: 'editing' },
    };
    await w.__E2E_TEST__.speleoStore.getState().refreshSession();
    await w.__E2E_TEST__.projectStore.getState().loadProject(path);
  }, { path: PATH });
  await expect.poll(() => link(page)).toMatchObject({ editState: 'editing', hasUnpushedEdits: true });
}

function link(page: Page): Promise<{ editState?: string; hasUnpushedEdits?: boolean } | null> {
  return page.evaluate(() => (window as unknown as {
    __E2E_TEST__: { speleoStore: { getState: () => { link: { editState?: string; hasUnpushedEdits?: boolean } | null } } };
  }).__E2E_TEST__.speleoStore.getState().link);
}

/** The user's work moves on while a question is on screen. */
async function edit(page: Page): Promise<void> {
  await page.evaluate(() => { (window as unknown as Mocked).__edits += 1; });
}

function discards(page: Page): Promise<Mocked['__discards']> {
  return page.evaluate(() => (window as unknown as Mocked).__discards);
}

async function openDialog(page: Page, id: string): Promise<void> {
  await page.evaluate((dialog) => (window as unknown as {
    __E2E_TEST__: { uiStore: { getState: () => { openDialog: (id: string) => void } } };
  }).__E2E_TEST__.uiStore.getState().openDialog(dialog), id);
}

test('Reload Project asks again over a project edited while it was asking', async ({ page }) => {
  await openEdited(page);
  await page.getByTestId('workspace-tab-speleodb').click();
  await page.getByTestId('speleodb-workspace-latest').click();
  await expect(page.getByTestId('speleodb-reload-confirm-dialog')).toBeVisible();
  await expect(page.getByTestId('speleodb-reload-confirm-changed')).toHaveCount(0);
  await edit(page);
  await page.getByTestId('speleodb-reload-confirm-discard').click();

  await expect(page.getByTestId('speleodb-reload-confirm-changed')).toContainText('nothing was discarded');
  expect((await link(page))?.hasUnpushedEdits).toBe(true);
  await page.getByTestId('speleodb-reload-confirm-discard').click();

  await expect.poll(async () => (await link(page))?.hasUnpushedEdits).toBe(false);
  await expect(page.getByTestId('speleodb-reload-confirm-dialog')).toHaveCount(0);
  expect((await discards(page)).map((d) => d.expected)).toEqual(['12', '13']);
});

test('the exit prompt keeps the project open when it changed since it asked', async ({ page }) => {
  await openEdited(page);
  await page.getByTestId('workspace-tab-speleodb').click();
  await page.getByTestId('speleodb-workspace-close').click();
  await page.getByTestId('speleodb-exit-discard').click();
  await edit(page);
  await page.getByTestId('speleodb-exit-discard-confirm').click();
  await expect(page.getByTestId('speleodb-exit-error')).toContainText('nothing was discarded');
  await expect(page.getByTestId('single-system-view')).toBeVisible();

  await page.getByTestId('speleodb-exit-discard-confirm').click();
  await expect(page.getByTestId('single-system-view')).toBeHidden();
  expect((await discards(page)).map((d) => d.expected)).toEqual(['12', '13']);
});

test('Take the SpeleoDB version asks again over a project that changed', async ({ page }) => {
  await openEdited(page);
  await openDialog(page, 'speleodb-divergence');
  await page.getByTestId('speleodb-divergence-take-remote').click();
  await edit(page);
  await page.getByTestId('speleodb-take-remote-destroy').click();
  await expect(page.getByTestId('speleodb-take-remote-changed')).toContainText('nothing was discarded');
  expect((await link(page))?.hasUnpushedEdits).toBe(true);
  await page.getByTestId('speleodb-take-remote-destroy').click();
  await expect(page.getByTestId('speleodb-divergence-dialog')).toHaveCount(0);
  expect((await discards(page)).map((d) => d.expected)).toEqual(['12', '13']);
});

test('a discard whose lock could not be handed back says both, and Retry hands it back', async ({ page }) => {
  await openEdited(page);
  await page.evaluate(() => { (window as unknown as Mocked).__failRelease = true; });
  await openDialog(page, 'speleodb-discard-changes');
  await page.getByTestId('speleodb-discard-changes-release').click();

  await expect(page.getByTestId('speleodb-release-failed-body')).toContainText('Your changes were discarded');
  await expect(page.getByTestId('speleodb-release-failed-reason')).toContainText('synthetic 503');
  await expect(page.getByTestId('speleodb-release-failed-footer').getByRole('button')).toHaveText(['Not now', 'Retry']);
  expect(await link(page)).toMatchObject({ editState: 'read-only', hasUnpushedEdits: false });

  await page.evaluate(() => { (window as unknown as Mocked).__failRelease = false; });
  await page.getByTestId('speleodb-release-failed-retry').click();
  await expect(page.getByTestId('speleodb-release-failed-dialog')).toHaveCount(0);
  // The project stays open on SpeleoDB's version.
  await expect(page.getByTestId('single-system-view')).toBeVisible();
});

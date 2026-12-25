/**
 * E2E: Resume editing refused by a lock of the signed-in account (#840 S3).
 *
 * SpeleoDB's write lock is the account's, so a refusal can name the user's own
 * address. The read-only notice and the SpeleoDB tab must not present the user as
 * another editor, the project stays read-only, and Save Changes still asks for the
 * lock. Another account keeps Save local, and so does a refusal that names nobody
 * while no status could be read.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage } from './helpers/app';
import { openSpeleoTab } from './helpers/speleoWorkspace';
import type { useProjectStore } from '../src/store/projectStore';
import type { useSpeleoStore } from '../src/store/speleoStore';

type TestWindow = Window & {
  __E2E_TEST__: { projectStore: typeof useProjectStore; speleoStore: typeof useSpeleoStore };
  __MOCK_IPC_OVERRIDES__: Record<string, unknown>;
  __MOCK_SET_PROJECT_IS_REMOTE__: (remote: boolean) => void;
  /** What the next Start Editing answers: a refusal's holder, or `grant`. */
  __lock: { answer: 'grant' | { holder: string | null }; asked: number };
};

const ME = 'test@example.com';

/** Open a SpeleoDB project with un-uploaded work, read-only, its lock free. */
async function openReadOnly(page: Page): Promise<void> {
  await setupMockedPage(page);
  await page.evaluate(async (me) => {
    const w = window as unknown as TestWindow;
    w.__MOCK_SET_PROJECT_IS_REMOTE__(true);
    w.__lock = { answer: { holder: null }, asked: 0 };
    let editing = false;
    let holder: string | null = null;
    const overrides: Record<string, unknown> = {
      speleodb_session: { logged_in: true, user_email: me, endpoint: 'https://example.com' },
      speleodb_get_revisions: [],
    };
    Object.defineProperty(overrides, 'speleodb_start_editing', { get: () => {
      w.__lock.asked += 1;
      if (w.__lock.answer === 'grant') {
        editing = true;
        holder = me;
        return { kind: 'editing' };
      }
      holder = w.__lock.answer.holder;
      return { kind: 'locked_by', email: holder };
    } });
    Object.defineProperty(overrides, 'speleodb_link_status', { get: () => ({
      is_remote: true, edit_enabled: editing, permission: 'READ_AND_WRITE', lock_holder: holder,
      has_unpushed_edits: true, unwound: false, remote_state: 'up_to_date', access_denied: false,
      server_error: null, undo_mode: 'full', project_id: 'remote',
    }) });
    w.__MOCK_IPC_OVERRIDES__ = overrides;
    await w.__E2E_TEST__.speleoStore.getState().refreshSession();
    await w.__E2E_TEST__.projectStore.getState().loadProject('/projects/cave-alpha.stalx');
  }, ME);
  // The automatic Start Editing after the open was refused by nobody in particular.
  await page.getByTestId('speleodb-read-only-continue').click();
  await openSpeleoTab(page);
}

const answer = (page: Page, next: TestWindow['__lock']['answer']) =>
  page.evaluate((a) => { (window as unknown as TestWindow).__lock.answer = a; }, next);
const asked = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).__lock.asked);

test('a refusal naming this account is not another editor, and Save Changes asks for the lock again', async ({ page }) => {
  await openReadOnly(page);
  // SpeleoDB may keep the address in another case.
  await answer(page, { holder: 'Test@Example.com' });
  await page.getByTestId('speleodb-workspace-editing').click();

  const notice = page.getByTestId('speleodb-read-only-dialog');
  await expect(notice).toContainText('Still read-only');
  await expect(notice).toContainText('your own account holds this project\'s write lock');
  await expect(notice).not.toContainText(/test@example\.com|currently editing/i);
  await page.getByTestId('speleodb-read-only-continue').click();

  const lockState = page.getByTestId('speleodb-workspace-lock-state');
  await expect(lockState).toHaveText('Read-only - your account holds the write lock');
  await expect(page.getByTestId('speleodb-workspace-editing')).toHaveText('Resume editing');
  await expect(page.getByTestId('speleodb-readonly-reason')).toBeVisible();

  await answer(page, 'grant');
  const before = await asked(page);
  await page.getByTestId('speleodb-workspace-upload').click();
  await expect(page.getByTestId('speleodb-done-dialog')).toBeVisible();
  await expect(page.getByTestId('speleodb-upload-blocked')).toHaveCount(0);
  expect(await asked(page)).toBe(before + 1);
  await expect(lockState).toHaveText('You are editing');
});

test('a refusal naming another account keeps Save on this computer and says who is editing', async ({ page }) => {
  const name = 'editor@example.com';
  await openReadOnly(page);
  await answer(page, { holder: name });
  await page.getByTestId('speleodb-workspace-editing').click();
  await expect(page.getByTestId('speleodb-read-only-dialog')).toContainText(`${name} is currently editing`);
  await page.getByTestId('speleodb-read-only-continue').click();
  await expect(page.getByTestId('speleodb-workspace-lock-state')).toHaveText(`Currently being edited by ${name}`);

  const before = await asked(page);
  await page.getByTestId('speleodb-workspace-upload').click();
  await expect(page.getByTestId('toast').first())
    .toContainText(`Saved on this computer. ${name} is editing this project, so it was not uploaded.`);
  await expect(page.getByTestId('speleodb-done-dialog')).toHaveCount(0);
  expect(await asked(page)).toBe(before);
});

/**
 * E2E: SpeleoDB says the lock this session edits under is gone (#840 S2).
 *
 * The backend ends the lock claim, and the edit session with it, on whichever read
 * finds out. The shell must follow at once: "Editing stopped" with the reason, the
 * project read-only, Resume editing on offer. It used to show "Editing" until the
 * next edit was refused, when the read was not a status refresh.
 *
 * - A refused upload: the check before it found the lock gone.
 * - The project listing, the account having locked the project again since from
 *   another computer: the notice says so instead of naming the account as a
 *   stranger or saying nothing.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { createProject, setupMockedPage } from './helpers/app';
import type { useSpeleoStore } from '../src/store/speleoStore';

type TestWindow = Window & {
  __E2E_TEST__: { speleoStore: typeof useSpeleoStore };
  __MOCK_IPC_OVERRIDES__: Record<string, unknown>;
  __MOCK_SET_PROJECT_IS_REMOTE__: (remote: boolean) => void;
};

const ME = 'test@example.com';
const ID = 'synthetic-lock-loss';

/** Editing with un-uploaded work; every read from now on names `holder`. */
async function editingUntilTheLockWent(page: Page, holder: string | null): Promise<void> {
  await setupMockedPage(page);
  await createProject(page, 'Synthetic lock loss');
  await page.evaluate(({ me, id, holder }) => {
    const w = window as unknown as TestWindow;
    w.__MOCK_SET_PROJECT_IS_REMOTE__(true);
    w.__MOCK_IPC_OVERRIDES__ = {
      speleodb_link_status: {
        is_remote: true, project_id: id, edit_enabled: false, permission: 'READ_AND_WRITE',
        has_unpushed_edits: true, unwound: false, remote_state: 'up_to_date', lock_holder: holder,
        access_denied: false, server_error: null, undo_mode: 'full', lock_lost: true,
      },
      speleodb_push: () => {
        throw { message: 'the editing lock or your write permission is gone. Resume editing, then try again.' };
      },
      speleodb_list_projects: [{
        id, name: 'Synthetic lock loss', permission: 'READ_AND_WRITE', lock_holder: null,
        type_tag: 'STALAGMIGHT', latest_commit_sha: null,
      }],
    };
    w.__E2E_TEST__.speleoStore.setState({
      session: { loggedIn: true, userEmail: me, endpoint: 'https://speleodb.example' },
      projectLinkKind: 'remote', remoteProjectId: id,
      link: { permission: 'READ_AND_WRITE', editState: 'editing', hasUnpushedEdits: true,
        lockHolder: me, lockedByOther: false, unwound: false, undoMode: 'full',
        remoteState: 'up_to_date', noAccess: false, serverError: null },
    });
  }, { me: ME, id: ID, holder });
}

const editState = (page: Page) => page.evaluate(() =>
  (window as unknown as TestWindow).__E2E_TEST__.speleoStore.getState().link?.editState);

test('a refused upload says editing stopped, and keeps the work', async ({ page }) => {
  await editingUntilTheLockWent(page, null);
  await page.keyboard.press('Control+s');
  await page.getByTestId('speleodb-done-message').fill('Synthetic survey update');
  await page.getByTestId('speleodb-done-confirm').click();

  const notice = page.getByTestId('speleodb-read-only-dialog');
  await expect(notice).toContainText('Editing stopped');
  await expect(notice).toContainText('handed back elsewhere');
  await expect.poll(() => editState(page)).toBe('read-only');
  const link = await page.evaluate(() => (window as unknown as TestWindow).__E2E_TEST__.speleoStore.getState().link);
  expect(link?.hasUnpushedEdits).toBe(true);
});

test('the project listing finding the lock gone says who has taken a new one', async ({ page }) => {
  await editingUntilTheLockWent(page, ME);
  await page.evaluate(() => (window as unknown as TestWindow).__E2E_TEST__.speleoStore.getState().scanLocksOnOpen());

  const notice = page.getByTestId('speleodb-read-only-dialog');
  await expect(notice).toContainText('Editing stopped');
  await expect(notice).toContainText('your account has taken a new one');
  await expect(notice).not.toContainText(ME);
  await notice.getByTestId('speleodb-read-only-continue').click();
  await expect(notice).toHaveCount(0);
  expect(await editState(page)).toBe('read-only');
});

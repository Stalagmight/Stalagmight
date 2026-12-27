/**
 * E2E: a change of SpeleoDB account inherits nothing from the previous one
 * (#840 S6).
 *
 * The permission, the lock and the project list on screen were all answered to
 * the account that was signed in. The next account's own answers are held back
 * here, so what the SpeleoDB tab shows before them is exactly what it inherited:
 *
 * - after Disconnect and Connect as somebody else, the first account's write
 *   access no longer offers "Resume editing";
 * - signing in over a live edit session no longer leaves "You are editing";
 * - then the new account's own answer is what is shown.
 *
 * Parallel-safe: all state is per-page (mocked IPC + `window.__E2E_TEST__` stores).
 */
import { test, expect, type Page } from './fixtures/coverage';
import { createProject, setupMockedPage } from './helpers/app';
import { openSpeleoTab } from './helpers/speleoWorkspace';
import type { useSpeleoStore } from '../src/store/speleoStore';

type TestWindow = Window & {
  __E2E_TEST__: { speleoStore: typeof useSpeleoStore };
  __MOCK_IPC_OVERRIDES__: Record<string, unknown>;
  __MOCK_SET_PROJECT_IS_REMOTE__: (remote: boolean) => void;
  __answer: () => void;
};

const ID = 'synthetic-account-change';
const SERVER = 'https://speleodb.example';
const FIRST = 'first@example.com';
const SECOND = 'second@example.com';
const STATUS = {
  is_remote: true, project_id: ID, edit_enabled: false, permission: 'READ_ONLY', has_unpushed_edits: false,
  unwound: false, remote_state: 'up_to_date', lock_holder: null, access_denied: false, server_error: null, undo_mode: 'full',
};

/** first@ is editing the open project; second@'s status and listing wait for `answerSecond`. */
async function firstIsEditing(page: Page): Promise<void> {
  await setupMockedPage(page);
  await createProject(page, 'Synthetic shared cave');
  await page.evaluate(({ id, server, first, second, status }) => {
    const w = window as unknown as TestWindow;
    w.__MOCK_SET_PROJECT_IS_REMOTE__(true);
    const session = { logged_in: true, user_email: first, endpoint: server };
    w.__MOCK_IPC_OVERRIDES__ = {
      speleodb_session: session,
      speleodb_link_status: { ...status, edit_enabled: true, permission: 'READ_AND_WRITE', lock_holder: first },
      speleodb_list_projects: [],
    };
    Object.defineProperty(w.__MOCK_IPC_OVERRIDES__, 'speleodb_login', {
      enumerable: true,
      get: () => {
        const answered = new Promise<void>((resolve) => { w.__answer = resolve; });
        w.__MOCK_IPC_OVERRIDES__.speleodb_session = { ...session, user_email: second };
        w.__MOCK_IPC_OVERRIDES__.speleodb_link_status = answered.then(() => status);
        w.__MOCK_IPC_OVERRIDES__.speleodb_list_projects = answered.then(() => []);
        return { user_email: second, endpoint: server };
      },
    });
    w.__E2E_TEST__.speleoStore.setState({
      session: { loggedIn: true, userEmail: first, endpoint: server },
      projectLinkKind: 'remote', remoteProjectId: id,
      link: { permission: 'READ_AND_WRITE', editState: 'editing', hasUnpushedEdits: false,
        lockHolder: first, lockedByOther: false, unwound: false, undoMode: 'full',
        remoteState: 'up_to_date', noAccess: false, serverError: null },
    });
  }, { id: ID, server: SERVER, first: FIRST, second: SECOND, status: STATUS });
  await openSpeleoTab(page);
  await expect(page.getByTestId('speleodb-workspace-lock-state')).toHaveText('You are editing');
}

async function openSpeleoSettings(page: Page): Promise<void> {
  await page.evaluate(() => {
    const stores = (window as unknown as { __E2E_TEST__: { uiStore: { getState: () => { openDialog: (id: string, data: unknown) => void } } } }).__E2E_TEST__;
    stores.uiStore.getState().openDialog('settings', { initialCategory: 'speleodb' });
  });
  await expect(page.getByTestId('settings-panel-speleodb')).toBeVisible();
}

async function connectAsSecond(page: Page): Promise<void> {
  await page.getByTestId('speleodb-settings-email').fill(SECOND);
  await page.getByTestId('speleodb-settings-password').fill('[password]');
  await page.getByTestId('speleodb-settings-try-login').click();
  await expect(page.getByTestId('settings-panel-speleodb')).toHaveCount(0);
}

async function expectNothingInheritedThenSecondsOwn(page: Page): Promise<void> {
  const header = page.getByTestId('speleodb-workspace-project-header');
  await expect(page.getByTestId('speleodb-workspace-lock-state')).toHaveText('Checking your access…');
  await expect(header).toContainText('Connecting to SpeleoDB');
  await expect(header).not.toContainText(FIRST);
  await expect(page.getByTestId('speleodb-workspace-editing')).toHaveText('Resume editing');
  await expect(page.getByTestId('speleodb-workspace-editing')).toBeDisabled();
  await expect(page.getByTestId('speleodb-readonly-resume')).toHaveCount(0);

  await page.evaluate(() => (window as unknown as TestWindow).__answer());
  await expect(page.getByTestId('speleodb-workspace-lock-state'))
    .toHaveText('Read-only - your SpeleoDB access does not allow editing');
  await expect(header).toContainText('Connected');
  await expect(page.getByTestId('speleodb-workspace-editing')).toBeDisabled();
  // Not second@'s lock to lose: nothing says editing stopped.
  await expect(page.getByTestId('speleodb-read-only-dialog')).toHaveCount(0);
}

test('after Disconnect, connecting as another account does not offer the first one\'s write access', async ({ page }) => {
  await firstIsEditing(page);
  await openSpeleoSettings(page);
  await page.getByTestId('speleodb-settings-logout').click();
  await expect(page.getByTestId('speleodb-account-login-form')).toBeVisible();
  await connectAsSecond(page);
  await expectNothingInheritedThenSecondsOwn(page);
});

test('signing in over a live edit session does not keep "You are editing"', async ({ page }) => {
  await firstIsEditing(page);
  await openSpeleoSettings(page);
  await page.evaluate(() => (window as unknown as TestWindow).__E2E_TEST__.speleoStore.getState().setPendingAuth({
    kind: 'login', email: '', password: '', token: '', useToken: false,
  }));
  await connectAsSecond(page);
  await expectNothingInheritedThenSecondsOwn(page);
});
